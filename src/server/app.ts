import express, { type ErrorRequestHandler, type Request, type Response } from 'express';
import type { RequestHandler } from 'express';
import { ErrorCode } from '@shared/errors.js';
import type { Config } from './config.js';
import { AppError } from './errors.js';
import type { Logger } from './logger.js';
import { healthRouter } from './routes/health.js';
import { modelsRouter } from './routes/models.js';
import { conversationsRouter } from './routes/conversations.js';
import type { ChatProvider } from './providers/types.js';
import { generationsRouter } from './generations/routes.js';
import type { GenerationRouteDeps } from './generations/routes.js';
import type { ConversationStore } from './storage/conversations.js';

export interface CreateAppOptions {
  config: Config;
  logger?: Logger;
  jsonLimit?: string;
  provider?: ChatProvider | null;
  generations?: GenerationRouteDeps | null;
  store?: ConversationStore | null;
  /** Resolves the acting user id (config in Phase 3, session in Phase 4). */
  userId?: () => string;
}

/**
 * Canonical error responder (INV-01): every failure — handled or unhandled —
 * leaves the server as { error: { code, message, details? } } with no
 * internals exposed.
 */
function errorBody(code: ErrorCode, message: string, details?: Record<string, unknown>) {
  return details ? { error: { code, message, details } } : { error: { code, message } };
}

export function createApp(options: CreateAppOptions) {
  const { config, logger, provider, generations, store } = options;
  const app = express();

  app.disable('x-powered-by');
  app.use(express.json({ limit: options.jsonLimit ?? '1mb' }) as RequestHandler);

  app.use('/api', healthRouter(config));
  app.use('/api/models', modelsRouter(provider ?? null));
  const userId = options.userId ?? (() => '00000000-0000-0000-0000-000000000000');
  if (store) {
    app.use('/api/conversations', conversationsRouter(store, userId));
  }
  if (generations) {
    app.use('/api/generations', generationsRouter(generations));
  }

  // Unknown route → canonical 404 (never a stack-bearing Express default).
  app.use((_req: Request, res: Response) => {
    res.status(404).json(errorBody(ErrorCode.NOT_FOUND, 'Route not found'));
  });

  // Express 5 native async error handling: everything lands here.
  const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
    if (err instanceof AppError) {
      res.status(err.status).json(err.toBody());
      return;
    }
    // Invalid identifiers rejected by the path module (INV-12) never leak.
    if (err && typeof err === 'object' && err instanceof Error && err.name === 'PathError') {
      res.status(400).json(errorBody(ErrorCode.VALIDATION, 'Invalid resource identifier'));
      return;
    }
    // Body-parser signals request-entity-too-large with status 413.
    if (err && typeof err === 'object' && (err as { status?: number }).status === 413) {
      res.status(413).json(errorBody(ErrorCode.PAYLOAD_TOO_LARGE, 'Request body too large'));
      return;
    }
    // Malformed JSON body.
    if (
      err &&
      typeof err === 'object' &&
      ((err as { type?: string }).type === 'entity.parse.failed' || err instanceof SyntaxError)
    ) {
      res.status(400).json(errorBody(ErrorCode.VALIDATION, 'Malformed JSON body'));
      return;
    }
    // Unhandled: log the internals, expose nothing (INV-01, INV-03).
    logger?.error('unhandled_error', {
      err: err instanceof Error ? { name: err.name, message: err.message, stack: err.stack } : err,
    });
    res.status(500).json(errorBody(ErrorCode.INTERNAL, 'Internal server error'));
  };
  app.use(errorHandler);

  return app;
}
