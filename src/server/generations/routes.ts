import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import type { GenerationSnapshotDTO } from '@shared/types.js';
import { ErrorCode } from '@shared/errors.js';
import { AppError } from '../errors.js';
import { parseBody, parseParams, UUID_RE } from '../validation.js';
import { isTerminal, type GenerationEvent, type GenerationManager } from './manager.js';

const idParam = z.strictObject({ id: z.string().regex(UUID_RE) });

const startSchema = z.strictObject({
  model: z.string().min(1).max(200),
  messages: z
    .array(
      z.strictObject({
        role: z.enum(['system', 'user', 'assistant']),
        content: z
          .string()
          .min(1)
          .max(128 * 1024),
      }),
    )
    .min(1)
    .max(200),
});

function sse(res: Response, id: number, event: string, data: unknown): void {
  res.write(`id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

export function generationsRouter(manager: GenerationManager): Router {
  const router = Router();

  router.post('/', (req, res, next) => {
    try {
      const body = parseBody(startSchema, req);
      void manager
        .create(body.model, body.messages)
        .then(({ id, assistantMessageId }) => {
          res.status(202).json({ generationId: id, assistantMessageId });
        })
        .catch(next);
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id', (req, res, next) => {
    try {
      const { id } = parseParams(idParam, req);
      const snap = manager.snapshot(id);
      if (!snap) throw new AppError(ErrorCode.GENERATION_NOT_FOUND, 'Generation not found');
      res.json(snap satisfies GenerationSnapshotDTO);
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/cancel', (req, res, next) => {
    try {
      const { id } = parseParams(idParam, req);
      const snap = manager.cancel(id);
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

    // Attach and read the snapshot synchronously in the same macrotask: no
    // event can be emitted in between, so the client sees the snapshot and
    // then every subsequent event — nothing is missed before "live" starts.
    const buffered: GenerationEvent[] = [];
    let live = false;
    let heartbeat: ReturnType<typeof setInterval> | null = null;
    // Late-bound: assigned once the generation is known to exist.
    let endStream: () => void = () => {};
    const unsub = manager.attach(id, (e) => {
      if (!live) {
        buffered.push(e);
        return;
      }
      sse(res, e.seq, e.event, e.data);
      if (e.event === 'done') endStream();
    });
    const snap = manager.snapshot(id);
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

    sse(res, 0, 'snapshot', snap);
    live = true;
    for (const e of buffered.splice(0)) {
      sse(res, e.seq, e.event, e.data);
      if (e.event === 'done') {
        endStream();
        return;
      }
    }
    if (isTerminal(snap.state)) {
      sse(res, 1, 'done', {
        state: snap.state,
        ...(snap.error !== undefined ? { error: snap.error } : {}),
      });
      endStream();
      return;
    }

    // Heartbeat comment at least every 15 s (contracts §5).
    heartbeat = setInterval(() => res.write(': ping\n\n'), 15_000);
    heartbeat.unref?.();
    req.on('close', () => {
      if (heartbeat) clearInterval(heartbeat);
      // INV-06: a disconnect never cancels the generation — only this observer goes away.
      unsub();
    });
  });

  return router;
}
