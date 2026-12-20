import { Router, type Request } from 'express';
import { z } from 'zod';
import { ErrorCode } from '@shared/errors.js';
import { AppError } from '../errors.js';
import type { Config } from '../config.js';
import type { UserStore } from './users.js';
import { toUserDTO } from './users.js';
import type { SessionStore } from './sessions.js';
import { clearSessionCookie, sessionCookie } from './sessions.js';
import { requireAuth, requireCsrf, requireSameOrigin } from './middleware.js';
import { parseBody } from '../validation.js';
import { hashPassword, verifyPassword } from './passwords.js';
import type { RateLimiter } from './rateLimit.js';
import type { Logger } from '../logger.js';

const passwordSchema = z.string().min(8).max(1024);

const loginSchema = z.strictObject({
  username: z.string().min(3).max(64),
  password: z.string().min(1).max(1024),
});

const registerSchema = z.strictObject({
  username: z.string().min(3).max(32),
  password: passwordSchema,
});

const changePasswordSchema = z.strictObject({
  currentPassword: z.string().min(1).max(1024),
  newPassword: passwordSchema,
});

export interface AuthRouteDeps {
  config: Config;
  /** Phase 9: effective registration mode (settings file overrides env). */
  registrationMode?: () => 'open' | 'closed';
  users: UserStore;
  sessions: SessionStore;
  loginLimiter: RateLimiter;
  registerLimiter: RateLimiter;
  passwordLimiter: RateLimiter;
  logger: Logger;
}

function clientIp(req: Request): string {
  return req.socket.remoteAddress ?? 'unknown';
}

function withRetryAfter(err: AppError, retryAfterMs: number): AppError {
  return new AppError(err.code, err.message, { retryAfterMs });
}

export function authRouter(deps: AuthRouteDeps): Router {
  const router = Router();

  // ---- login (pre-session: same-origin check; rate-limited per IP+username)
  router.post('/login', requireSameOrigin, async (req, res, next) => {
    try {
      const body = parseBody(loginSchema, req);
      const username = body.username.toLowerCase();
      const ipKey = `ip:${clientIp(req)}`;
      const userKey = `user:${username}`;

      const ipHit = deps.loginLimiter.hit(ipKey);
      if (!ipHit.allowed) {
        throw withRetryAfter(
          new AppError(ErrorCode.RATE_LIMITED, 'Too many attempts. Try again later.'),
          ipHit.retryAfterMs,
        );
      }
      const userHit = deps.loginLimiter.hit(userKey);
      if (!userHit.allowed) {
        throw withRetryAfter(
          new AppError(ErrorCode.RATE_LIMITED, 'Too many attempts. Try again later.'),
          userHit.retryAfterMs,
        );
      }

      const user = await deps.users.findByUsername(username);
      const ok = user !== null && (await verifyPassword(user.passwordHash, body.password));
      if (!user || !ok) {
        throw new AppError(ErrorCode.UNAUTHENTICATED, 'Invalid username or password');
      }
      if (user.status !== 'active') {
        throw new AppError(ErrorCode.UNAUTHENTICATED, 'Invalid username or password');
      }

      // Rotate: any prior session cookie is replaced by a fresh token.
      const { token, record } = await deps.sessions.create(user.id);
      res.setHeader('Set-Cookie', sessionCookie(token, { secure: deps.config.isProduction }));
      deps.logger.info('login', { userId: user.id });
      res.json({
        user: toUserDTO(user),
        csrfToken: record.csrfToken,
      });
    } catch (err) {
      next(err);
    }
  });

  // ---- register (pre-session: same-origin check; rate-limited per IP)
  router.post('/register', requireSameOrigin, async (req, res, next) => {
    try {
      const body = parseBody(registerSchema, req);
      const ipKey = `ip:${clientIp(req)}`;
      const hit = deps.registerLimiter.hit(ipKey);
      if (!hit.allowed) {
        throw withRetryAfter(
          new AppError(ErrorCode.RATE_LIMITED, 'Too many attempts. Try again later.'),
          hit.retryAfterMs,
        );
      }
      const mode = deps.registrationMode ? deps.registrationMode() : deps.config.REGISTRATION_MODE;
      if (mode !== 'open') {
        throw new AppError(ErrorCode.REGISTRATION_CLOSED, 'Registration is closed');
      }
      const passwordHash = await hashPassword(body.password);
      const user = await deps.users.create({ username: body.username, passwordHash });
      const { token, record } = await deps.sessions.create(user.id);
      res.setHeader('Set-Cookie', sessionCookie(token, { secure: deps.config.isProduction }));
      deps.logger.info('register', { userId: user.id });
      res.status(201).json({
        user: toUserDTO(user),
        csrfToken: record.csrfToken,
      });
    } catch (err) {
      next(err);
    }
  });

  // ---- session status (public: works with or without a session)
  router.get('/session', async (req, res, next) => {
    try {
      const { parseSessionCookie } = await import('./middleware.js');
      const token = parseSessionCookie(req.headers.cookie);
      if (!token) {
        res.json({ authenticated: false });
        return;
      }
      const found = await deps.sessions.validate(token);
      if (!found) {
        res.setHeader('Set-Cookie', clearSessionCookie(deps.config.isProduction));
        res.json({ authenticated: false });
        return;
      }
      const user = await deps.users.readUser(found.record.userId);
      if (!user || user.status !== 'active') {
        res.setHeader('Set-Cookie', clearSessionCookie(deps.config.isProduction));
        res.json({ authenticated: false });
        return;
      }
      res.json({
        authenticated: true,
        user: toUserDTO(user),
        csrfToken: found.record.csrfToken,
      });
    } catch (err) {
      next(err);
    }
  });

  // ---- logout (state-changing: CSRF; also safe with an expired session)
  router.post(
    '/logout',
    requireAuth(deps.sessions, deps.users),
    requireCsrf,
    async (req, res, next) => {
      try {
        const { parseSessionCookie } = await import('./middleware.js');
        const token = parseSessionCookie(req.headers.cookie);
        if (token) await deps.sessions.destroyByToken(token);
        res.setHeader('Set-Cookie', clearSessionCookie(deps.config.isProduction));
        res.json({ ok: true });
      } catch (err) {
        next(err);
      }
    },
  );

  // ---- change own password (requires current; revokes other sessions)
  router.post(
    '/password',
    requireAuth(deps.sessions, deps.users),
    requireCsrf,
    async (req, res, next) => {
      try {
        const body = parseBody(changePasswordSchema, req);
        if (!req.auth) throw new AppError(ErrorCode.UNAUTHENTICATED, 'Log in to continue');
        const userKey = `pw:${req.auth.userId}`;
        const hit = deps.passwordLimiter.hit(userKey);
        if (!hit.allowed) {
          throw withRetryAfter(
            new AppError(ErrorCode.RATE_LIMITED, 'Too many attempts. Try again later.'),
            hit.retryAfterMs,
          );
        }
        const fresh = await deps.users.readUser(req.auth.userId);
        if (!fresh) throw new AppError(ErrorCode.UNAUTHENTICATED, 'Log in to continue');
        const ok = await verifyPassword(fresh.passwordHash, body.currentPassword);
        if (!ok) throw new AppError(ErrorCode.UNAUTHENTICATED, 'Current password is incorrect');

        fresh.passwordHash = await hashPassword(body.newPassword);
        await deps.users.update(fresh);
        // Revoke all of this user's sessions except the current one.
        await deps.sessions.revokeAllForUser(fresh.id, req.auth.sessionTokenHash);
        deps.logger.info('password_changed', { userId: fresh.id });
        res.json({ ok: true });
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
