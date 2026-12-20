import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import type { GenerationSnapshotDTO, StartGenerationDTO } from '@shared/types.js';
import { ErrorCode } from '@shared/errors.js';
import { AppError } from '../errors.js';
import { parseBody, parseParams, UUID_RE } from '../validation.js';
import { isTerminal, type GenerationEvent, type GenerationManager } from './manager.js';
import type { ConversationStore } from '../storage/conversations.js';
import { assemblePrompt } from '../storage/prompt.js';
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
  logger?: { warn: (msg: string, fields?: Record<string, unknown>) => void };
}

export function generationsRouter(deps: GenerationRouteDeps): Router {
  const router = Router();

  router.post('/', async (req, res, next) => {
    try {
      const body = parseBody(startSchema, req);
      const userId = deps.userId(req);
      const { conversationId, providerId, model, content } = body;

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
        const prompt = assemblePrompt(r.doc, content, {
          contextTokens: deps.registry.contextTokensFor(providerId),
          reservedOutputTokens: deps.reservedOutputTokens,
        });
        const userMessageId = uuid();
        const assistantMessageId = uuid();
        const generationId = uuid();
        // INV-08: durable before 202.
        await deps.store.appendUserMessage(userId, conversationId, {
          id: userMessageId,
          content,
        });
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

  router.get('/:id/stream', (req: Request, res: Response) => {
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
      res
        .status(404)
        .json({ error: { code: ErrorCode.GENERATION_NOT_FOUND, message: 'Generation not found' } });
      return;
    }
    endStream = () => {
      if (heartbeat) clearInterval(heartbeat);
      unsub();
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
      // gets one.
      if (!replayedDone) {
        const doneEvt = deps.manager.doneEventFor(ownerId, id);
        if (doneEvt) {
          sse(res, doneEvt.seq, 'done', doneEvt.data);
        } else {
          // The done event is settling behind the terminal state (the
          // canonical write settles first): synthesize one with the
          // current monotonic id so a client's Last-Event-ID never goes
          // backward.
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
      // INV-06: a disconnect never cancels the generation — only this observer goes away.
      unsub();
    });
  });

  return router;
}
