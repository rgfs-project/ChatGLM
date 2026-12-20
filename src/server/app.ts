import express, {
  type ErrorRequestHandler,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ErrorCode } from '@shared/errors.js';
import type { Config } from './config.js';
import { AppError } from './errors.js';
import type { Logger } from './logger.js';
import { healthRouter } from './routes/health.js';
import { modelsRouter } from './routes/models.js';
import { providersRouter } from './routes/providers.js';
import { conversationsRouter } from './routes/conversations.js';
import type { ProviderRegistry } from './providers/registry.js';
import { generationsRouter } from './generations/routes.js';
import type { GenerationRouteDeps } from './generations/routes.js';
import type { ConversationStore } from './storage/conversations.js';
import { attachmentsRouter } from './attachments/routes.js';
import type { AttachmentStore, AttachmentLimits } from './attachments/store.js';
import { authRouter } from './auth/routes.js';
import type { UserStore } from './auth/users.js';
import type { SessionStore } from './auth/sessions.js';
import { requireAuth, requireCsrf, requireAdmin } from './auth/middleware.js';
import { securityHeaders } from './security/headers.js';
import { SseConnectionLimiter } from './generations/sseLimiter.js';
import { RateLimiter } from './auth/rateLimit.js';
import { withRetryAfter } from './errors.js';
import { adminRouter } from './routes/admin.js';
import type { SettingsStore } from './admin/settings.js';
import type { AuditLog } from './admin/audit.js';
import { createLogger } from './logger.js';

export interface AuthDeps {
  users: UserStore;
  sessions: SessionStore;
  loginLimiter: RateLimiter;
  registerLimiter: RateLimiter;
  passwordLimiter: RateLimiter;
}

export interface CreateAppOptions {
  config: Config;
  logger?: Logger;
  jsonLimit?: string;
  /** Phase 5: multi-provider registry (models + generation validation). */
  registry?: ProviderRegistry | null;
  generations?: GenerationRouteDeps | null;
  store?: ConversationStore | null;
  /**
   * Phase 4+: when present, every route except health/auth is
   * session-protected and CSRF-protected; identity comes from the session.
   */
  auth?: AuthDeps | null;
  /** Phase 9: admin settings + audit (mounted with the admin router). */
  settings?: SettingsStore | null;
  audit?: AuditLog | null;
  /** Resolves the acting user id (pre-auth fallback; overridden by auth). */
  userId?: (req: Request) => string;
  /** Phase 11: attachment store + effective limits (both required to
   *  mount the attachment API). */
  attachments?: AttachmentStore | null;
  attachmentLimits?: () => AttachmentLimits;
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
  const { config, logger, registry, generations, store, auth } = options;
  const app = express();

  app.disable('x-powered-by');
  app.use(express.json({ limit: options.jsonLimit ?? '1mb' }) as RequestHandler);
  // Phase 12: strict security headers on every response (production policy;
  // dev relaxes only Vite HMR needs — see security/headers.ts).
  app.use(securityHeaders({ isProduction: config.isProduction }) as RequestHandler);

  const userIdFor = options.userId ?? (() => '00000000-0000-0000-0000-000000000000');

  // Phase 12: per-process rate limits beyond auth (INV-29 covers login/
  // register/password). Single-process by design; not distributed.
  const generationStartLimiter = new RateLimiter({
    limit: config.GENERATION_START_LIMIT,
    windowMs: config.GENERATION_START_WINDOW_MS,
  });
  const uploadLimiter = new RateLimiter({
    limit: config.UPLOAD_LIMIT,
    windowMs: config.UPLOAD_WINDOW_MS,
  });
  const adminMutationLimiter = new RateLimiter({
    limit: config.ADMIN_MUTATION_LIMIT,
    windowMs: config.ADMIN_MUTATION_WINDOW_MS,
  });
  const sseLimiter = new SseConnectionLimiter(config.SSE_MAX_PER_USER, config.SSE_MAX_GLOBAL);

  /** Fixed-window limiter as middleware; scoped to `when` (default: all). */
  const rateLimitBy =
    (
      limiter: RateLimiter,
      keyOf: (req: Request) => string,
      when?: (req: Request) => boolean,
    ): RequestHandler =>
    (req, _res, next) => {
      if (when && !when(req)) {
        next();
        return;
      }
      const hit = limiter.hit(keyOf(req));
      if (!hit.allowed) {
        next(
          withRetryAfter(
            new AppError(ErrorCode.RATE_LIMITED, 'Too many requests. Try again later.'),
            hit.retryAfterMs,
          ),
        );
        return;
      }
      next();
    };

  // ---- Public routes: health + auth (login/register/session status)
  app.use('/api', healthRouter(config));
  if (auth) {
    app.use(
      '/api/auth',
      authRouter({
        config,
        users: auth.users,
        sessions: auth.sessions,
        loginLimiter: auth.loginLimiter,
        registerLimiter: auth.registerLimiter,
        passwordLimiter: auth.passwordLimiter,
        logger: logger ?? createLogger('error'),
        // Phase 9: the settings file overrides the env default once set.
        ...(options.settings
          ? {
              registrationMode: () => options.settings!.registrationMode(config.REGISTRATION_MODE),
            }
          : {}),
      }),
    );
  }

  // ---- Protected routes (Phase 4+): session + CSRF.
  if (auth) {
    const authn = requireAuth(auth.sessions, auth.users);
    const guard = [authn, requireCsrf] as RequestHandler[];

    if (registry) {
      const settings = options.settings ?? null;
      const hiddenFilter =
        settings !== null
          ? {
              isHidden: (providerId: string, modelId: string) =>
                settings.isHiddenPair(providerId, modelId),
              isAdmin: (req: Request) => req.auth?.user.role === 'admin',
              defaultModel: () => settings.snapshot().defaultModel ?? null,
            }
          : undefined;
      app.use('/api/models', authn, modelsRouter(registry, hiddenFilter));
      app.use('/api/providers', authn, providersRouter(registry));
    }
    if (store) {
      const attachmentStore = options.attachments ?? null;
      app.use(
        '/api/conversations',
        ...guard,
        conversationsRouter(store, (req) => req.auth!.userId, {
          activeGenerationFor: generations
            ? (uid: string, cid: string) => generations.manager.activeFor(uid, cid)
            : undefined,
          ...(attachmentStore !== null
            ? {
                attachments: attachmentStore,
                onConversationDeleted: (uid: string, cid: string) =>
                  attachmentStore.removeConversationAttachments(uid, cid).then(() => {}),
              }
            : {}),
        }),
      );
    }
    if (options.attachments && options.attachmentLimits) {
      app.use(
        '/api/attachments',
        ...guard,
        rateLimitBy(
          uploadLimiter,
          (req) => req.auth!.userId,
          (req) => req.method === 'POST',
        ),
        attachmentsRouter({
          store: options.attachments,
          limits: options.attachmentLimits,
          userId: (req) => req.auth!.userId,
        }),
      );
    }
    if (generations) {
      const genDeps = {
        ...generations,
        userId: (req: Request) => req.auth!.userId,
        ...(options.attachments && options.attachmentLimits
          ? {
              attachments: {
                store: options.attachments,
                limits: options.attachmentLimits,
              },
            }
          : {}),
        // Phase 12: concurrent SSE stream caps (per user + global).
        sseLimiter,
      };
      // Hidden models (Phase 9): a hidden (providerId, modelId) pair fails
      // validation for non-admins — enforced server-side, at generation
      // start, regardless of what the client offers.
      if (options.settings) {
        const settings = options.settings;
        const users = auth.users;
        genDeps.authorizeModel = async (userId: string, providerId: string, modelId: string) => {
          if (!settings.isHiddenPair(providerId, modelId)) return;
          const user = await users.readUser(userId);
          if (user && user.role === 'admin') return;
          throw new AppError(
            ErrorCode.MODEL_HIDDEN,
            'That model is not available for your account',
          );
        };
      }
      app.use(
        '/api/generations',
        ...guard,
        rateLimitBy(
          generationStartLimiter,
          (req) => req.auth!.userId,
          (req) => req.method === 'POST' && req.path === '/',
        ),
        generationsRouter(genDeps),
      );
    }
    // Phase 9: admin surface — enforced here; UI hiding is cosmetic (INV-24).
    if (options.settings && options.audit && registry && store && generations) {
      app.use(
        '/api/admin',
        authn,
        requireCsrf,
        requireAdmin,
        // Phase 12: admin mutations (non-GET) are rate-limited per admin.
        rateLimitBy(
          adminMutationLimiter,
          (req) => req.auth!.userId,
          (req) => req.method !== 'GET',
        ),
        adminRouter({
          users: auth.users,
          sessions: auth.sessions,
          store,
          registry,
          settings: options.settings,
          audit: options.audit,
          manager: generations.manager,
          logger: logger ?? createLogger('error'),
          ...(options.attachmentLimits
            ? {
                attachmentEnvDefaults: {
                  maxFileSize: config.ATTACHMENT_MAX_FILE_SIZE,
                  maxPerMessage: config.ATTACHMENT_MAX_PER_MESSAGE,
                  userQuotaBytes: config.ATTACHMENT_USER_QUOTA,
                  inlineTextBytes: config.ATTACHMENT_INLINE_TEXT,
                  pendingTtlMs: config.ATTACHMENT_PENDING_TTL,
                },
              }
            : {}),
        }),
      );
    }
  } else {
    // Pre-auth composition (Phase 2/3 tests): identity from the fallback.
    if (registry) {
      app.use('/api/models', modelsRouter(registry));
      app.use('/api/providers', providersRouter(registry));
    }
    if (store) {
      const attachmentStore = options.attachments ?? null;
      app.use(
        '/api/conversations',
        conversationsRouter(store, (req) => userIdFor(req), {
          activeGenerationFor: generations
            ? (uid: string, cid: string) => generations.manager.activeFor(uid, cid)
            : undefined,
          ...(attachmentStore !== null
            ? {
                attachments: attachmentStore,
                onConversationDeleted: (uid: string, cid: string) =>
                  attachmentStore.removeConversationAttachments(uid, cid).then(() => {}),
              }
            : {}),
        }),
      );
    }
    if (generations) {
      app.use('/api/generations', generationsRouter(generations));
    }
    if (options.attachments && options.attachmentLimits) {
      app.use(
        '/api/attachments',
        attachmentsRouter({
          store: options.attachments,
          limits: options.attachmentLimits,
          userId: userIdFor,
        }),
      );
    }
  }

  // ---- Static client (production): dist/client, with an SPA fallback so
  // deep links reload the app. API routes are never caught by the fallback.
  const clientDir = join(fileURLToPath(new URL('.', import.meta.url)), '..', 'client');
  if (existsSync(join(clientDir, 'index.html'))) {
    app.use(express.static(clientDir, { index: 'index.html', maxAge: '1h' }));
    app.use((req: Request, res: Response, next) => {
      if (req.method !== 'GET' || req.path.startsWith('/api/')) {
        next();
        return;
      }
      res.sendFile(join(clientDir, 'index.html'));
    });
  }

  // Unknown route → canonical 404 (never a stack-bearing Express default).
  app.use((_req: Request, res: Response) => {
    res.status(404).json(errorBody(ErrorCode.NOT_FOUND, 'Route not found'));
  });

  // Express 5 native async error handling: everything lands here.
  const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
    if (err instanceof AppError) {
      const headers: Record<string, string> = {};
      const retryAfterMs = err.details?.['retryAfterMs'];
      if (err.code === ErrorCode.RATE_LIMITED && typeof retryAfterMs === 'number') {
        headers['Retry-After'] = String(Math.max(1, Math.ceil(retryAfterMs / 1000)));
      }
      // Strip retryAfterMs from the response body (it is a transport detail).
      const { retryAfterMs: _drop, ...details } = err.details ?? {};
      void _drop;
      const body = Object.keys(details).length
        ? { error: { code: err.code, message: err.message, details } }
        : { error: { code: err.code, message: err.message } };
      res.status(err.status).set(headers).json(body);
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
