import type { NextFunction, Request, Response } from 'express';
import { ErrorCode } from '@shared/errors.js';
import { AppError } from '../errors.js';
import type { UserRecord } from './users.js';
import type { UserStore } from './users.js';
import type { SessionStore } from './sessions.js';
import { SESSION_COOKIE } from './sessions.js';

/**
 * Auth middleware. Identity comes only from the server-side session
 * (INV-14); the user record is loaded fresh on every authenticated request,
 * so role/status changes take effect immediately.
 */

declare module 'express-serve-static-core' {
  interface Request {
    auth?: {
      userId: string;
      user: UserRecord;
      sessionTokenHash: string;
      csrfToken: string;
    };
  }
}

const LAST_SEEN_WRITE_INTERVAL_MS = 60_000;
const lastSeenWrites = new Map<string, number>();

export function parseSessionCookie(cookieHeader: string | undefined): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === SESSION_COOKIE) return rest.join('=') || null;
  }
  return null;
}

/**
 * requireAdmin (INV-24): the role is resolved from the fresh user record
 * loaded by requireAuth on this very request — never from the client.
 * Client-side hiding is cosmetic only; this is the enforcement point.
 */
export function requireAdmin(req: Request, _res: Response, next: NextFunction): void {
  if (!req.auth || req.auth.user.role !== 'admin') {
    next(new AppError(ErrorCode.FORBIDDEN, 'Admin access required'));
    return;
  }
  next();
}

/** requireAuth: every non-public route. 401 when no valid session+user. */
export function requireAuth(sessions: SessionStore, users: UserStore) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    try {
      const token = parseSessionCookie(req.headers.cookie);
      if (!token) throw new AppError(ErrorCode.UNAUTHENTICATED, 'Log in to continue');
      const found = await sessions.validate(token);
      if (!found) throw new AppError(ErrorCode.UNAUTHENTICATED, 'Log in to continue');
      const user = await users.readUser(found.record.userId);
      if (!user || user.status !== 'active') {
        throw new AppError(ErrorCode.UNAUTHENTICATED, 'Log in to continue');
      }
      req.auth = {
        userId: user.id,
        user,
        sessionTokenHash: found.tokenHash,
        csrfToken: found.record.csrfToken,
      };
      // Throttled idle-touch: at most one write per minute per session.
      const now = Date.now();
      const last = lastSeenWrites.get(found.tokenHash) ?? 0;
      if (now - last >= LAST_SEEN_WRITE_INTERVAL_MS) {
        lastSeenWrites.set(found.tokenHash, now);
        void sessions.touch(found.tokenHash, found.record).catch(() => {});
      }
      next();
    } catch (err) {
      next(err);
    }
  };
}

/**
 * CSRF synchronizer token (INV-16): required as X-CSRF-Token on every
 * non-GET/HEAD/OPTIONS request that runs after requireAuth.
 */
export function requireCsrf(req: Request, _res: Response, next: NextFunction): void {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
    next();
    return;
  }
  if (!req.auth) {
    next(new AppError(ErrorCode.UNAUTHENTICATED, 'Log in to continue'));
    return;
  }
  const provided = req.headers['x-csrf-token'];
  if (typeof provided !== 'string' || provided.length === 0 || provided !== req.auth.csrfToken) {
    next(new AppError(ErrorCode.CSRF_INVALID, 'Missing or invalid CSRF token'));
    return;
  }
  next();
}

/**
 * Same-origin check for pre-session state-changing routes (login, register):
 * contracts §5 — a same-origin Origin header or `Sec-Fetch-Site: same-origin`
 * is required. Requests that positively indicate cross-origin are rejected;
 * requests with no origin evidence at all (non-browser clients) pass.
 */
export function requireSameOrigin(req: Request, _res: Response, next: NextFunction): void {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
    next();
    return;
  }
  const site = req.headers['sec-fetch-site'];
  if (site === 'same-origin') {
    next();
    return;
  }
  if (site === 'cross-site') {
    next(new AppError(ErrorCode.CSRF_INVALID, 'Cross-origin request rejected'));
    return;
  }
  const origin = req.headers.origin;
  if (typeof origin === 'string') {
    if (isSameOrigin(req, origin)) {
      next();
      return;
    }
    next(new AppError(ErrorCode.CSRF_INVALID, 'Cross-origin request rejected'));
    return;
  }
  // No Origin and no Sec-Fetch-Site (non-browser client): allow.
  next();
}

function isSameOrigin(req: Request, origin: string): boolean {
  const host = req.headers.host;
  if (!host) return false;
  try {
    const parsed = new URL(origin);
    return parsed.host === host;
  } catch {
    return false;
  }
}
