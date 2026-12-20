import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import type { GenerationSnapshotDTO, StartGenerationDTO } from '@shared/types.js';
import { ErrorCode } from '@shared/errors.js';
import { AppError } from '../errors.js';
import { parseBody, parseParams, UUID_RE } from '../validation.js';
import { isTerminal, type GenerationEvent, type GenerationManager } from './manager.js';
import type { SseConnectionLimiter } from './sseLimiter.js';
import type { ConversationStore } from '../storage/conversations.js';
import { assemblePrompt, type PromptAttachment } from '../storage/prompt.js';
import type { AttachmentStore, AttachmentLimits, AttachmentMeta } from '../attachments/store.js';
import type { ProviderRegistry } from '../providers/registry.js';
import { uuid } from '../util.js';

const idParam = z.strictObject({ id: z.string().regex(UUID_RE) });

const providerIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);

const startSchema = z.strictObject({
  conversationId: z.string().regex(UUID_RE),
  providerId: providerIdSchema,
  model: z.string().min(1).max(200),
  content: z
    .string()
    .min(1)
    .max(128 * 1024),
  // Phase 11: pending attachment ids (verified owned + pending under the
  // conversation lock; ≤ 10 matches the format's attribute limit).
  attachmentIds: z.array(z.string().regex(UUID_RE)).max(10).optional(),
});

function sse(res: Response, id: number, event: string, data: unknown): void {
  res.write(`id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

export interface GenerationRouteDeps {
  manager: GenerationManager;
  store: ConversationStore;
  /** Phase 5: (providerId, modelId) validation and provider resolution. */
  registry: ProviderRegistry;
  /** Resolves the acting user id (session in Phase 4+). */
  userId: (req: Request) => string;
  reservedOutputTokens: number;
  /** Phase 6: when present, a disabled owner's generation is cancelled and
   * their observers are closed on the next heartbeat. */
  users?: { readUser: (userId: string) => Promise<{ status: 'active' | 'disabled' } | null> };
  /** Phase 9: hidden-model policy; may reject the pair for this user. */
  authorizeModel?: (userId: string, providerId: string, modelId: string) => Promise<void>;
  /** Phase 11: attachment store + effective limits. */
  attachments?: {
    store: AttachmentStore;
    limits: () => AttachmentLimits;
  };
  /** Phase 12: concurrent SSE connection caps (per user + global). */
  sseLimiter?: SseConnectionLimiter;
  logger?: { warn: (msg: string, fields?: Record<string, unknown>) => void };
}

export function generationsRouter(deps: GenerationRouteDeps): Router {
  const router = Router();

  router.post('/', async (req, res, next) => {
    try {
      const body = parseBody(startSchema, req);
      const userId = deps.userId(req);
      const { conversationId, providerId, model, content } = body;
      const attachmentIds = body.attachmentIds ?? [];

      // Everything below runs under the conversation lock: parse →
      // generation-in-progress → provider/model validation → prompt budget →
      // durable user message → start (registration is synchronous, so INV-13
      // holds).
      const result = await deps.store.withConversationLock(userId, conversationId, async () => {
        const r = await deps.store.get(userId, conversationId);
        if (r.kind === 'missing') throw new AppError(ErrorCode.NOT_FOUND, 'Conversation not found');
        if (r.kind === 'malformed') {
          throw new AppError(
            ErrorCode.CONVERSATION_MALFORMED,
            'This conversation file is corrupted',
          );
        }
        if (deps.manager.hasActiveGeneration(conversationId)) {
          throw new AppError(
            ErrorCode.GENERATION_IN_PROGRESS,
            'A generation is already in progress for this conversation',
          );
        }
        // INV-18: the (providerId, modelId) pair is validated against the
        // server-side model cache; the browser's pair is untrusted.
        const provider = await deps.registry.validatePair(providerId, model);
        // Hidden models (Phase 9): rejected for non-admins before any
        // provider request is made.
        if (deps.authorizeModel) {
          await deps.authorizeModel(deps.userId(req), providerId, model);
        }
        // Phase 11: every id must be owned by this user and still pending;
        // per-message limit + duplicates rejected here. Nothing is
        // persisted yet.
        const attachmentDeps = deps.attachments;
        if (attachmentIds.length > 0 && attachmentDeps === undefined) {
          throw new AppError(ErrorCode.VALIDATION, 'Attachments are not available');
        }
        const newAttachmentMetas =
          attachmentIds.length > 0 && attachmentDeps !== undefined
            ? await attachmentDeps.store.verifyPendingForSend(
                userId,
                attachmentIds,
                attachmentDeps.limits(),
              )
            : [];
        const vision = deps.registry.visionFor(providerId);
        // Vision gate (contracts §7): images to a non-vision model fail
        // BEFORE anything is persisted.
        if (newAttachmentMetas.some((m) => m.kind === 'image') && !vision) {
          throw new AppError(
            ErrorCode.MODEL_CAPABILITY_UNSUPPORTED,
            'This model cannot accept image attachments',
          );
        }
        // Preload every attachment the prompt may reference (history ids
        // from the doc + the new ids). All IO happens here, under the
        // conversation lock; assemblePrompt stays pure.
        const attachments = new Map<string, PromptAttachment>();
        if (attachmentDeps !== undefined) {
          const historyIds = new Set<string>();
          for (const b of r.doc.blocks) {
            if (b.type === 'user' && b.attachments !== undefined) {
              for (const id of b.attachments) historyIds.add(id);
            }
          }
          const limits = attachmentDeps.limits();
          const load = async (id: string, isNew: boolean): Promise<void> => {
            const meta: AttachmentMeta | null = await attachmentDeps.store.readMeta(userId, id);
            if (meta === null) {
              attachments.set(id, { id, filename: '', kind: 'text', missing: true });
              return;
            }
            if (meta.kind === 'text') {
              const full = await attachmentDeps.store.readTextAttachment(userId, meta);
              const byteLen = Buffer.byteLength(full, 'utf8');
              const truncated = byteLen > limits.inlineTextBytes;
              const shown = truncated
                ? Buffer.from(full, 'utf8').subarray(0, limits.inlineTextBytes).toString('utf8')
                : full;
              attachments.set(id, {
                id,
                filename: meta.filename,
                kind: 'text',
                text: shown,
                ext: meta.filename.includes('.')
                  ? meta.filename.slice(meta.filename.lastIndexOf('.') + 1).toLowerCase()
                  : 'txt',
                truncated,
              });
              return;
            }
            // Image: read (and base64) only when the model has vision and
            // the message can carry it; history images without vision are
            // skipped with a warning (documented decision).
            const readImage = vision && (isNew || historyIds.has(id));
            attachments.set(id, {
              id,
              filename: meta.filename,
              kind: 'image',
              ...(readImage
                ? { imageDataUrl: await attachmentDeps.store.readImageAsDataUrl(userId, meta) }
                : {}),
            });
          };
          await Promise.all([
            ...[...historyIds].map((id) => load(id, false)),
            ...newAttachmentMetas.map((m) => load(m.id, true)),
          ]);
        }
        const prompt = assemblePrompt(r.doc, content, {
          contextTokens: deps.registry.contextTokensFor(providerId),
          reservedOutputTokens: deps.reservedOutputTokens,
          ...(attachmentDeps !== undefined
            ? {
                vision,
                attachments,
                newUserAttachmentIds: attachmentIds,
                onAttachmentSkipped: (id, reason) => {
                  deps.logger?.warn('attachment_prompt_skip', {
                    attachmentId: id,
                    reason,
                    conversationId,
                  });
                },
              }
            : {}),
        });
        const userMessageId = uuid();
        const assistantMessageId = uuid();
        const generationId = uuid();
        // INV-08: durable before 202. The ids become the canonical
        // `attachments` attribute (formatVersion 1 is unchanged).
        await deps.store.appendUserMessage(userId, conversationId, {
          id: userMessageId,
          content,
          ...(attachmentIds.length > 0 ? { attachments: attachmentIds } : {}),
        });
        // Linked after the durable write (contracts §7): a crash in
        // between is healed by the startup reconciliation.
        if (attachmentDeps !== undefined && newAttachmentMetas.length > 0) {
          await attachmentDeps.store.linkAll(
            userId,
            newAttachmentMetas,
            conversationId,
            userMessageId,
          );
        }
        deps.manager.start({
          ownerId: userId,
          conversationId,
          generationId,
          assistantMessageId,
          userMessageId,
          model,
          providerId,
          provider,
          messages: prompt.messages,
          onTerminal: async (t) => {
            // INV-07: exactly-once canonical write with the matching status.
            const written = await deps.store.appendAssistantMessage(userId, conversationId, {
              id: assistantMessageId,
              status:
                t.state === 'completed'
                  ? 'complete'
                  : t.state === 'cancelled'
                    ? 'cancelled'
                    : t.state === 'timed_out'
                      ? 'timed_out'
                      : 'failed',
              provider: providerId,
              model,
              content: t.content,
              reasoning: t.reasoning.length > 0 ? t.reasoning : undefined,
            });
            if (!written) {
              // Conversation deleted mid-generation: discard and log, never
              // resurrect.
              deps.logger?.warn('assistant_write_discarded', { conversationId, generationId });
            }
          },
        });
        return { generationId, userMessageId, assistantMessageId };
      });

      const dto: StartGenerationDTO = {
        generationId: result.generationId,
        userMessageId: result.userMessageId,
        assistantMessageId: result.assistantMessageId,
      };
      res.status(202).json(dto);
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id', (req, res, next) => {
    try {
      const { id } = parseParams(idParam, req);
      const snap = deps.manager.snapshotFor(deps.userId(req), id);
      if (!snap) throw new AppError(ErrorCode.GENERATION_NOT_FOUND, 'Generation not found');
      res.json(snap satisfies GenerationSnapshotDTO);
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/cancel', (req, res, next) => {
    try {
      const { id } = parseParams(idParam, req);
      const snap = deps.manager.cancelFor(deps.userId(req), id);
      if (!snap) throw new AppError(ErrorCode.GENERATION_NOT_FOUND, 'Generation not found');
      res.json(snap satisfies GenerationSnapshotDTO);
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id/stream', async (req: Request, res: Response) => {
    const parsed = idParam.safeParse(req.params ?? {});
    if (!parsed.success) {
      res
        .status(404)
        .json({ error: { code: ErrorCode.GENERATION_NOT_FOUND, message: 'Generation not found' } });
      return;
    }
    const id = parsed.data.id;
    // Ownership (INV-15): another user's generation is a 404.
    const ownerId = deps.userId(req);
    if (!deps.manager.snapshotFor(ownerId, id)) {
      res
        .status(404)
        .json({ error: { code: ErrorCode.GENERATION_NOT_FOUND, message: 'Generation not found' } });
      return;
    }
    // Phase 12: connection caps. Acquire synchronously so the cap is exact
    // even under reconnect storms; released exactly once on every close path.
    let released = false;
    const releaseOnce = (): void => {
      if (released) return;
      released = true;
      deps.sseLimiter?.release(ownerId);
    };
    if (deps.sseLimiter) {
      try {
        deps.sseLimiter.acquire(ownerId);
      } catch (err) {
        const status = err instanceof AppError ? err.status : 500;
        const body =
          err instanceof AppError
            ? err.toBody()
            : { error: { code: 'INTERNAL', message: 'Stream rejected' } };
        res.status(status).json(body);
        return;
      }
    }

    // Last-Event-ID reconnect (INV-20): inside the replay window → replay the
    // missing events; outside/unknown → one resync with the full snapshot.
    // Never a silent gap.
    const lastRaw = req.headers['last-event-id'];
    const lastEventId =
      typeof lastRaw === 'string' && /^\d+$/.test(lastRaw.trim()) ? Number(lastRaw.trim()) : null;

    // Attach and read the snapshot synchronously in the same macrotask: no
    // event can be emitted in between, so replay + live cover everything.
    const buffered: GenerationEvent[] = [];
    let live = false;
    let heartbeat: ReturnType<typeof setInterval> | null = null;
    // Late-bound: assigned once the generation is known to exist.
    let endStream: () => void = () => {};
    const unsub = deps.manager.attachFor(ownerId, id, (e) => {
      if (!live) {
        buffered.push(e);
        return;
      }
      sse(res, e.seq, e.event, e.data);
      if (e.event === 'done') endStream();
    });
    const snap = deps.manager.snapshotFor(ownerId, id);
    if (!snap || !unsub) {
      unsub?.();
      releaseOnce();
      res
        .status(404)
        .json({ error: { code: ErrorCode.GENERATION_NOT_FOUND, message: 'Generation not found' } });
      return;
    }
    endStream = () => {
      if (heartbeat) clearInterval(heartbeat);
      unsub();
      releaseOnce();
      res.end();
    };

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'X-Accel-Buffering': 'no',
      Connection: 'keep-alive',
    });

    let replayedDone = false;
    if (lastEventId === null) {
      // Fresh connection: the current snapshot, then live.
      sse(res, 0, 'snapshot', snap);
    } else {
      const replay = deps.manager.replayFor(ownerId, id, lastEventId);
      if (!replay) {
        // Evicted between the checks: nothing to serve.
        endStream();
        return;
      }
      if (replay.resync) {
        // Too far behind or unknown id: one resync carrying the full
        // snapshot; the client replaces its state by assistantMessageId.
        sse(res, snap.state === 'streaming' ? lastEventId : 0, 'resync', snap);
      } else {
        for (const e of replay.events) {
          sse(res, e.seq, e.event, e.data);
          if (e.event === 'done') replayedDone = true;
        }
      }
    }

    live = true;
    for (const e of buffered.splice(0)) {
      sse(res, e.seq, e.event, e.data);
      if (e.event === 'done') {
        endStream();
        return;
      }
    }
    if (isTerminal(snap.state)) {
      // Terminal generation: the replay may already have delivered done
      // (replayedDone) — never send it twice. A fresh connection always
      // gets one. The REAL done is emitted only after the canonical persist
      // settles (manager.finish), so wait for it: a synthesized done here
      // would tell the client the reply is final while the assistant row
      // is still being written, and the client's one reload would paint a
      // conversation without the terminal message (observed as a flaky
      // missing failure chip). Bounded fallback keeps a defective persist
      // from hanging the stream forever.
      if (!replayedDone) {
        const doneEvt = await Promise.race([
          deps.manager.doneOnce(ownerId, id),
          new Promise<null>((resolve) => {
            const t = setTimeout(() => resolve(null), 5_000);
            t.unref?.();
          }),
        ]);
        // The observer may have disconnected during the wait; never write
        // to an ended response (an async throw here would be unhandled).
        if (res.writableEnded || res.destroyed) return;
        if (doneEvt) {
          sse(res, doneEvt.seq, 'done', doneEvt.data);
        } else {
          // Persist never settled: synthesize one with the current
          // monotonic id so a client's Last-Event-ID never goes backward.
          const seq = deps.manager.seqFor(ownerId, id) ?? 1;
          sse(res, seq, 'done', {
            state: snap.state,
            ...(snap.error !== undefined ? { error: snap.error } : {}),
          });
        }
      }
      endStream();
      return;
    }

    // Heartbeat comment at least every 15 s (contracts §5). A disabled
    // owner also gets their generation cancelled and this observer closed.
    heartbeat = setInterval(() => {
      res.write(': ping\n\n');
      if (deps.users) {
        void deps.users
          .readUser(ownerId)
          .then((u) => {
            if (!u || u.status !== 'active') {
              deps.manager.cancelFor(ownerId, id);
              endStream();
            }
          })
          .catch(() => {});
      }
    }, 15_000);
    heartbeat.unref?.();
    req.on('close', () => {
      if (heartbeat) clearInterval(heartbeat);
      // INV-06: a disconnect never cancels the generation — only this
      // observer goes away. Phase 12: the stream slot is released.
      unsub();
      releaseOnce();
    });
  });

  return router;
}
