import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readdir, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { ErrorCode } from '@shared/errors.js';
import { AppError } from '../errors.js';
import type { AttachmentDTO, AttachmentMetaDTO } from '@shared/types.js';
import { DataPaths } from '../storage/paths.js';
import { atomicWrite, renameWithRetry, tempNameFor } from '../storage/fsutil.js';
import { attachmentLockKey, withLock } from '../storage/locks.js';
import { sniffAttachment, type SniffedType } from './sniff.js';

/**
 * Attachment storage (contracts §1, §7; Phase 11).
 *
 * `data/<user-uuid>/attachments/<attachment-uuid>/blob` + `meta.json`.
 * `meta.json` is written LAST: a directory without it is an incomplete
 * upload and is removed at startup. The server mints every id; the uploaded
 * filename is display metadata only and never appears in any path (INV-28).
 * Ownership is enforced by path scoping: every read, link, or delete goes
 * through `data/<owner>/attachments/...`, so another user's id simply does
 * not exist (404, INV-15).
 */

export interface AttachmentLimits {
  maxFileSize: number;
  maxPerMessage: number;
  userQuotaBytes: number;
  inlineTextBytes: number;
  pendingTtlMs: number;
}

export interface AttachmentMeta {
  id: string;
  ownerId: string;
  conversationId: string | null;
  messageId: string | null;
  filename: string;
  mediaType: string;
  kind: 'image' | 'text';
  size: number;
  sha256: string;
  createdAt: string;
}

/** Display-safe filename (INV-28): never a path component, so only
 *  control characters are stripped for storage hygiene. */
function sanitizeFilename(name: string): string {
  // eslint-disable-next-line no-control-regex -- stripping control chars is the point
  const cleaned = name.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return cleaned.length > 0 ? cleaned.slice(0, 255) : 'attachment';
}

const UUID_DIR_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class AttachmentStore {
  readonly paths: DataPaths;

  constructor(rootDir: string) {
    this.paths = new DataPaths(rootDir);
  }

  private blobPath(userId: string, id: string): string {
    return join(this.paths.attachmentDir(userId, id), 'blob');
  }

  private metaPath(userId: string, id: string): string {
    return join(this.paths.attachmentDir(userId, id), 'meta.json');
  }

  /* ---------- reads ---------- */

  /** Reads meta; null when the attachment does not exist for this owner. */
  async readMeta(userId: string, attachmentId: string): Promise<AttachmentMeta | null> {
    if (!UUID_DIR_RE.test(attachmentId)) return null;
    try {
      const raw = await readFile(this.metaPath(userId, attachmentId), 'utf8');
      const meta = JSON.parse(raw) as AttachmentMeta;
      if (meta.id !== attachmentId || meta.ownerId !== userId) return null;
      return meta;
    } catch {
      return null;
    }
  }

  async openBlob(
    userId: string,
    attachmentId: string,
  ): Promise<ReturnType<typeof createReadStream> | null> {
    if (!UUID_DIR_RE.test(attachmentId)) return null;
    try {
      await stat(this.blobPath(userId, attachmentId));
    } catch {
      return null;
    }
    return createReadStream(this.blobPath(userId, attachmentId));
  }

  /** Hydrates message attachment ids into DTOs; missing → placeholder
   *  DTO, never an error (contracts §7: a dangling reference is not
   *  malformed). */
  async hydrate(userId: string, ids: string[]): Promise<AttachmentDTO[]> {
    const metas = await Promise.all(ids.map((id) => this.readMeta(userId, id)));
    return ids.map((id, i) => {
      const meta: AttachmentMeta | null = metas[i] ?? null;
      if (meta === null) {
        return {
          id,
          filename: 'Missing attachment',
          mediaType: 'application/octet-stream',
          kind: 'text' as const,
          size: 0,
          missing: true,
        };
      }
      return {
        id,
        filename: meta.filename,
        mediaType: meta.mediaType,
        kind: meta.kind,
        size: meta.size,
        missing: false,
      };
    });
  }

  /* ---------- upload ---------- */

  private async usedBytes(userId: string): Promise<number> {
    const dir = this.paths.attachmentsDir(userId);
    let entries: Array<{ name: string; isDirectory: () => boolean }>;
    try {
      entries = (await readdir(dir, { withFileTypes: true })) as unknown as Array<{
        name: string;
        isDirectory: () => boolean;
      }>;
    } catch {
      return 0;
    }
    let total = 0;
    for (const e of entries) {
      if (!e.isDirectory() || !UUID_DIR_RE.test(e.name)) continue;
      try {
        const meta = JSON.parse(
          await readFile(join(dir, e.name, 'meta.json'), 'utf8'),
        ) as AttachmentMeta;
        total += typeof meta.size === 'number' ? meta.size : 0;
      } catch {
        // Incomplete uploads don't count against the quota; they are
        // removed at startup anyway.
      }
    }
    return total;
  }

  /**
   * Streams an upload into its final location. The size limit is enforced
   * while streaming — the stream is aborted on the first chunk that crosses
   * the limit and no temp file survives. Sniffing happens on the buffered
   * bytes before anything is renamed into place; `meta.json` is written
   * last. The per-user quota check and the write run under the user's
   * quota lock so concurrent uploads cannot both fit through.
   */
  async createFromStream(
    userId: string,
    filename: string,
    stream: AsyncIterable<Buffer>,
    hints: { clientMediaType?: string },
    limits: AttachmentLimits,
  ): Promise<AttachmentMetaDTO> {
    return withLock(`att-quota:${userId}`, async () => {
      const id = randomUUID();
      const dir = this.paths.attachmentDir(userId, id);
      await mkdir(dir, { recursive: true });
      const tmpPath = join(dir, tempNameFor('blob'));
      const hash = createHash('sha256');
      const chunks: Buffer[] = [];
      let size = 0;
      let failed: AppError | null = null;
      const fh = await open(tmpPath, 'w');
      try {
        try {
          for await (const chunk of stream) {
            size += chunk.length;
            // Mid-stream abort: the first byte over the limit stops the
            // write; the temp file is removed with the directory.
            if (size > limits.maxFileSize) {
              failed = new AppError(
                ErrorCode.PAYLOAD_TOO_LARGE,
                'This file is larger than the size limit',
              );
              break;
            }
            hash.update(chunk);
            chunks.push(chunk);
            await fh.writeFile(chunk);
          }
        } catch (err) {
          failed =
            err instanceof AppError
              ? err
              : new AppError(ErrorCode.INTERNAL, 'The upload could not be read');
        }
        if (failed === null && size === 0) {
          failed = new AppError(ErrorCode.UNSUPPORTED_MEDIA_TYPE, 'Empty files are not supported');
        }
        if (failed !== null) {
          await fh.close();
          await rm(dir, { recursive: true, force: true });
          throw failed;
        }
        await fh.sync();
      } finally {
        await fh.close().catch(() => {});
      }

      // Quota: the upload already sits in a temp file that does not count;
      // charge it against the user's linked+pending total now.
      const used = await this.usedBytes(userId);
      if (used + size > limits.userQuotaBytes) {
        await rm(dir, { recursive: true, force: true });
        throw new AppError(ErrorCode.QUOTA_EXCEEDED, 'This upload would exceed your storage quota');
      }

      // Sniff the buffered bytes (INV-27). Rejected → nothing survives.
      let sniffed: SniffedType;
      try {
        sniffed = sniffAttachment(Buffer.concat(chunks), {
          filename,
          clientMediaType: hints.clientMediaType,
        });
      } catch (err) {
        await rm(dir, { recursive: true, force: true });
        throw err;
      }

      const now = new Date().toISOString();
      const meta: AttachmentMeta = {
        id,
        ownerId: userId,
        conversationId: null,
        messageId: null,
        filename: sanitizeFilename(filename),
        mediaType: sniffed.mediaType,
        kind: sniffed.kind,
        size,
        sha256: hash.digest('hex'),
        createdAt: now,
      };

      await renameWithRetry(tmpPath, this.blobPath(userId, id));
      // meta.json LAST: a directory without it is an incomplete upload.
      await atomicWrite(this.metaPath(userId, id), JSON.stringify(meta, null, 2));
      return this.toDTO(meta);
    });
  }

  toDTO(meta: AttachmentMeta): AttachmentMetaDTO {
    return {
      id: meta.id,
      filename: meta.filename,
      mediaType: meta.mediaType,
      kind: meta.kind,
      size: meta.size,
      conversationId: meta.conversationId,
      messageId: meta.messageId,
      createdAt: meta.createdAt,
    };
  }

  /* ---------- lifecycle ---------- */

  /**
   * Links attachments to the message that now references them (under the
   * conversation lock). Every id must be owned by the user and still
   * pending. Returns the metas in the order given; throws on the first
   * violation — the caller has not persisted anything yet at that point.
   */
  async verifyPendingForSend(
    userId: string,
    ids: string[],
    limits: AttachmentLimits,
  ): Promise<AttachmentMeta[]> {
    if (ids.length > limits.maxPerMessage) {
      throw new AppError(
        ErrorCode.ATTACHMENT_LIMIT,
        `At most ${limits.maxPerMessage} attachments per message`,
      );
    }
    const seen = new Set<string>();
    const metas: AttachmentMeta[] = [];
    for (const id of ids) {
      if (seen.has(id)) {
        throw new AppError(ErrorCode.ATTACHMENT_LIMIT, 'Duplicate attachment');
      }
      seen.add(id);
      const meta = await this.readMeta(userId, id);
      // Not owned (or unknown) → indistinguishable from missing: 404.
      if (meta === null) {
        throw new AppError(ErrorCode.NOT_FOUND, 'Attachment not found');
      }
      if (meta.conversationId !== null || meta.messageId !== null) {
        throw new AppError(
          ErrorCode.ATTACHMENT_LIMIT,
          'This attachment is already part of a message',
        );
      }
      metas.push(meta);
    }
    return metas;
  }

  /** Marks the given (already-verified) attachments linked. Runs after the
   *  user message is durable; a crash in between is healed at startup. */
  async linkAll(
    userId: string,
    metas: AttachmentMeta[],
    conversationId: string,
    messageId: string,
  ): Promise<void> {
    await Promise.all(
      metas.map((meta) =>
        withLock(attachmentLockKey(userId, meta.id), async () => {
          const current = await this.readMeta(userId, meta.id);
          if (current === null || current.conversationId !== null) return;
          const next: AttachmentMeta = {
            ...current,
            conversationId,
            messageId,
          };
          await atomicWrite(this.metaPath(userId, meta.id), JSON.stringify(next, null, 2));
        }),
      ),
    );
  }

  /** DELETE: only while pending. Linked attachments belong to the
   *  conversation (deleted with it). */
  async deletePending(userId: string, attachmentId: string): Promise<boolean> {
    return withLock(attachmentLockKey(userId, attachmentId), async () => {
      const meta = await this.readMeta(userId, attachmentId);
      if (meta === null) return false;
      if (meta.conversationId !== null || meta.messageId !== null) {
        throw new AppError(
          ErrorCode.ATTACHMENT_LIMIT,
          'This attachment is part of a conversation and cannot be deleted',
        );
      }
      await rm(this.paths.attachmentDir(userId, attachmentId), {
        recursive: true,
        force: true,
      });
      return true;
    });
  }

  /** Removes every attachment linked to a conversation. Called after the
   *  conversation's Markdown is gone (contracts §7: Markdown first; an
   *  orphan is safe and GC-able, a dangling reference is not). */
  async removeConversationAttachments(userId: string, conversationId: string): Promise<number> {
    const dir = this.paths.attachmentsDir(userId);
    let entries: Array<{ name: string; isDirectory: () => boolean }>;
    try {
      entries = (await readdir(dir, { withFileTypes: true })) as unknown as Array<{
        name: string;
        isDirectory: () => boolean;
      }>;
    } catch {
      return 0;
    }
    let removed = 0;
    for (const e of entries) {
      if (!e.isDirectory() || !UUID_DIR_RE.test(e.name)) continue;
      try {
        const meta = JSON.parse(
          await readFile(join(dir, e.name, 'meta.json'), 'utf8'),
        ) as AttachmentMeta;
        if (meta.conversationId === conversationId) {
          await rm(join(dir, e.name), { recursive: true, force: true });
          removed++;
        }
      } catch {
        // Incomplete upload: leave it for startup cleanup.
      }
    }
    return removed;
  }

  /* ---------- startup maintenance ---------- */

  /**
   * Startup pass (contracts §7): (1) incomplete uploads (no meta.json) are
   * removed; (2) pending attachments past the TTL are garbage-collected;
   * (3) links are reconciled from the canonical Markdown — a crash between
   * the user-message write and the link update is healed here.
   */
  async startupMaintenance(opts: {
    limits: AttachmentLimits;
    now?: () => number;
    /** Lists a user's conversation ids (index-derived, malformed skipped). */
    listConversations: (userId: string) => Promise<Array<{ id: string; malformed: boolean }>>;
    /** Reads a conversation doc; null when missing/malformed. */
    readConversation: (
      userId: string,
      conversationId: string,
    ) => Promise<Array<{ type: string; id: string; attachments?: string[] }> | null>;
    onReconciled?: (userId: string, attachmentId: string) => void;
  }): Promise<{ incompleteRemoved: number; pendingGc: number; reconciled: number }> {
    const now = opts.now ?? Date.now;
    let incompleteRemoved = 0;
    let pendingGc = 0;
    let reconciled = 0;
    const root = this.paths.root;
    let users: Array<{ name: string; isDirectory: () => boolean }>;
    try {
      users = (await readdir(root, { withFileTypes: true })) as unknown as Array<{
        name: string;
        isDirectory: () => boolean;
      }>;
    } catch {
      return { incompleteRemoved, pendingGc, reconciled };
    }
    for (const u of users) {
      if (!u.isDirectory() || !UUID_DIR_RE.test(u.name)) continue;
      const userId = u.name;
      const dir = this.paths.attachmentsDir(userId);
      let entries: Array<{ name: string; isDirectory: () => boolean }>;
      try {
        entries = (await readdir(dir, { withFileTypes: true })) as unknown as Array<{
          name: string;
          isDirectory: () => boolean;
        }>;
      } catch {
        continue;
      }
      // (1) + (2): per attachment dir.
      const pendingDirs: string[] = [];
      for (const e of entries) {
        if (!e.isDirectory() || !UUID_DIR_RE.test(e.name)) continue;
        let meta: AttachmentMeta | null = null;
        try {
          meta = JSON.parse(await readFile(join(dir, e.name, 'meta.json'), 'utf8'));
        } catch {
          meta = null;
        }
        if (meta === null) {
          await rm(join(dir, e.name), { recursive: true, force: true });
          incompleteRemoved++;
          continue;
        }
        if (meta.conversationId === null) pendingDirs.push(e.name);
      }
      for (const id of pendingDirs) {
        const meta = await this.readMeta(userId, id);
        if (meta === null) continue;
        const age = now() - Date.parse(meta.createdAt);
        if (Number.isFinite(age) && age > opts.limits.pendingTtlMs) {
          await rm(this.paths.attachmentDir(userId, id), {
            recursive: true,
            force: true,
          });
          pendingGc++;
        }
      }
      // (3) reconciliation from canonical Markdown.
      const conversations = await opts.listConversations(userId);
      for (const c of conversations) {
        if (c.malformed) continue;
        const blocks = await opts.readConversation(userId, c.id);
        if (blocks === null) continue;
        for (const b of blocks) {
          if (b.type !== 'user' || b.attachments === undefined) continue;
          for (const id of b.attachments) {
            const meta = await this.readMeta(userId, id);
            if (meta === null || meta.conversationId !== null) continue;
            const next: AttachmentMeta = {
              ...meta,
              conversationId: c.id,
              messageId: b.id,
            };
            await atomicWrite(this.metaPath(userId, id), JSON.stringify(next, null, 2));
            reconciled++;
            opts.onReconciled?.(userId, id);
          }
        }
      }
    }
    return { incompleteRemoved, pendingGc, reconciled };
  }

  /** Reads and decodes a text attachment (prompt inlining). */
  async readTextAttachment(userId: string, meta: AttachmentMeta): Promise<string> {
    const bytes = await readFile(this.blobPath(userId, meta.id));
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  }

  /** Reads an image attachment as a data URL (prompt image parts). */
  async readImageAsDataUrl(userId: string, meta: AttachmentMeta): Promise<string> {
    const bytes = await readFile(this.blobPath(userId, meta.id));
    return `data:${meta.mediaType};base64,${bytes.toString('base64')}`;
  }
}
