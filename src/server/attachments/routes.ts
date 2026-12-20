import { Router, type Request } from 'express';
import busboy from 'busboy';
import type { AttachmentMetaDTO } from '@shared/types.js';
import { ErrorCode } from '@shared/errors.js';
import { AppError } from '../errors.js';
import { UUID_RE } from '../validation.js';
import type { AttachmentStore, AttachmentLimits } from './store.js';

/**
 * Attachment API (contracts §7; Phase 11).
 *
 * - POST /api/attachments — multipart, single file, CSRF-protected. The
 *   upload has its own body limit (the file size cap), separate from the
 *   JSON body limit. Returns the metadata DTO.
 * - GET /api/attachments/:id — metadata DTO.
 * - GET /api/attachments/:id/content — the bytes with the sniffed
 *   Content-Type, `nosniff`, sandboxing CSP, and `Cache-Control: private`;
 *   inline only for the four raster types, `attachment` otherwise so
 *   bytes are never served as HTML (INV-27).
 * - DELETE /api/attachments/:id — pending only.
 *
 * Ownership is enforced by path scoping in the store (cross-user → 404).
 */

const INLINE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

export interface AttachmentRouterDeps {
  store: AttachmentStore;
  /** Effective limits (env defaults, settings-file overrides). */
  limits: () => AttachmentLimits;
  userId: (req: Request) => string;
}

export function attachmentsRouter(deps: AttachmentRouterDeps): Router {
  const router = Router();

  router.post('/', (req, res, next) => {
    const limits = deps.limits();
    let parser: busboy.Busboy;
    try {
      parser = busboy({
        headers: req.headers,
        limits: {
          // A hard stop one byte past the cap; the STORE enforces the real
          // limit mid-stream (first byte over the cap aborts), so a file
          // exactly at the cap is accepted and anything larger is rejected
          // instead of silently truncated by busboy.
          fileSize: limits.maxFileSize + 1,
          files: 1,
          fields: 0,
        },
      });
    } catch {
      next(new AppError(ErrorCode.VALIDATION, 'Expected a multipart upload'));
      return;
    }

    let settled = false;
    let sawFile = false;
    const fail = (err: unknown) => {
      if (settled) {
        req.unpipe(parser);
        return;
      }
      settled = true;
      req.unpipe(parser);
      parser.removeAllListeners();
      next(err);
    };

    parser.on('error', () => {
      fail(new AppError(ErrorCode.VALIDATION, 'Malformed multipart upload'));
    });
    parser.on('filesLimit', () => {
      fail(new AppError(ErrorCode.ATTACHMENT_LIMIT, 'Only one file per upload'));
    });
    // With fields: 0 a stray field never surfaces as 'field' — busboy
    // discards it and emits 'fieldsLimit'. Both are rejected (INV-02).
    parser.on('fieldsLimit', () => {
      fail(new AppError(ErrorCode.VALIDATION, 'Unexpected form field in the upload'));
    });
    parser.on('field', () => {
      fail(new AppError(ErrorCode.VALIDATION, 'Unexpected form field in the upload'));
    });

    parser.on('file', (_name, fileStream, info) => {
      sawFile = true;
      const filename = info.filename ?? '';
      // Destroyed-with-error streams can emit after the store's consumer
      // has finished; a no-op listener keeps that from crashing the process.
      fileStream.on('error', () => {});
      if (filename.length === 0) {
        fileStream.resume();
        fail(new AppError(ErrorCode.VALIDATION, 'The upload has no filename'));
        return;
      }
      // busboy stops one byte past the cap and emits 'limit'; destroying
      // with the size error aborts the store's stream so no oversized temp
      // file survives (mid-stream abort — the store also enforces the cap
      // itself, on the first byte over).
      fileStream.on('limit', () => {
        fileStream.destroy(
          new AppError(ErrorCode.PAYLOAD_TOO_LARGE, 'This file is larger than the size limit'),
        );
      });
      void (async () => {
        try {
          const meta: AttachmentMetaDTO = await deps.store.createFromStream(
            deps.userId(req),
            filename,
            fileStream as unknown as AsyncIterable<Buffer>,
            { clientMediaType: info.mimeType },
            limits,
          );
          if (settled) return;
          settled = true;
          res.status(201).json(meta);
        } catch (err) {
          fail(err);
        }
      })();
    });

    parser.on('finish', () => {
      // Parsing done: with no file part this is a bad request; with one,
      // the store's promise settles the response (the upload may still be
      // streaming to disk when finish fires — never a verdict).
      if (!settled && !sawFile) {
        fail(new AppError(ErrorCode.VALIDATION, 'No file in the upload'));
      }
    });

    req.pipe(parser);
  });

  const idOnly = (raw: unknown): string => {
    const id = typeof raw === 'string' ? raw : '';
    if (!UUID_RE.test(id)) {
      throw new AppError(ErrorCode.NOT_FOUND, 'Attachment not found');
    }
    return id;
  };

  router.get('/:id', async (req, res, next) => {
    try {
      const id = idOnly(req.params.id);
      const meta = await deps.store.readMeta(deps.userId(req), id);
      if (meta === null) throw new AppError(ErrorCode.NOT_FOUND, 'Attachment not found');
      res.json(deps.store.toDTO(meta));
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id/content', async (req, res, next) => {
    try {
      const id = idOnly(req.params.id);
      const userId = deps.userId(req);
      const meta = await deps.store.readMeta(userId, id);
      if (meta === null) throw new AppError(ErrorCode.NOT_FOUND, 'Attachment not found');
      const stream = await deps.store.openBlob(userId, id);
      if (stream === null) throw new AppError(ErrorCode.NOT_FOUND, 'Attachment not found');

      // INV-27: sniffed type, nosniff, sandboxed, never executable, and
      // never cached beyond the private scope.
      res.setHeader('Content-Type', meta.mediaType);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
      res.setHeader('Cache-Control', 'private');
      const inline = INLINE_TYPES.has(meta.mediaType);
      // RFC 5987 encoding; the stored filename is display metadata only
      // (INV-28) and never a path component.
      const safe = meta.filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
      res.setHeader(
        'Content-Disposition',
        `${inline ? 'inline' : 'attachment'}; filename="${safe}"; filename*=UTF-8''${encodeURIComponent(meta.filename)}`,
      );
      res.setHeader('Content-Length', String(meta.size));
      stream.on('error', () => {
        if (!res.headersSent) {
          next(new AppError(ErrorCode.INTERNAL, 'The attachment could not be read'));
          return;
        }
        res.end();
      });
      stream.pipe(res);
    } catch (err) {
      next(err);
    }
  });

  router.delete('/:id', async (req, res, next) => {
    try {
      const id = idOnly(req.params.id);
      const removed = await deps.store.deletePending(deps.userId(req), id);
      if (!removed) throw new AppError(ErrorCode.NOT_FOUND, 'Attachment not found');
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });

  return router;
}
