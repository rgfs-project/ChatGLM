import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { readFile, rm, readdir } from 'node:fs/promises';
import { ErrorCode } from '@shared/errors.js';
import { AppError } from '../errors.js';
import { sha256Hex, uuid, nowIso } from '../util.js';
import { DataPaths } from '../storage/paths.js';
import { atomicWrite } from '../storage/fsutil.js';

/**
 * Server-side sessions (contracts §6): a random 256-bit token in an HttpOnly
 * cookie; only its SHA-256 is stored at `_system/sessions/<hash>.json`.
 * Absolute and idle expiry; rotation on login and privilege change.
 */

export const SESSION_COOKIE = 'chatglm_session';

export interface SessionRecord {
  userId: string;
  csrfToken: string;
  createdAt: string; // ISO
  lastSeen: string; // ISO
  absoluteExpiresAt: string; // ISO
}

export interface SessionStoreOptions {
  absoluteTtlMs: number;
  idleTtlMs: number;
}

export class SessionStore {
  readonly paths: DataPaths;
  private readonly opts: SessionStoreOptions;

  constructor(rootDir: string, opts: SessionStoreOptions) {
    this.paths = new DataPaths(rootDir);
    this.opts = opts;
  }

  private sessionPath(tokenHash: string): string {
    if (!/^[0-9a-f]{64}$/.test(tokenHash)) {
      throw new AppError(ErrorCode.INTERNAL, 'Invalid session id');
    }
    return this.paths.systemPath('sessions', `${tokenHash}.json`);
  }

  /** Mints a session and returns the opaque cookie token. */
  async create(userId: string): Promise<{ token: string; record: SessionRecord }> {
    const token = randomBytes(32).toString('base64url');
    const now = nowIso();
    const record: SessionRecord = {
      userId,
      csrfToken: randomBytes(32).toString('base64url'),
      createdAt: now,
      lastSeen: now,
      absoluteExpiresAt: new Date(Date.now() + this.opts.absoluteTtlMs).toISOString(),
    };
    await atomicWrite(this.sessionPath(sha256Hex(token)), JSON.stringify(record, null, 2));
    return { token, record };
  }

  /**
   * Loads and validates a session by token. Returns null when unknown,
   * expired (idle or absolute), or unparseable. Never throws for content.
   */
  async validate(token: string): Promise<{ tokenHash: string; record: SessionRecord } | null> {
    if (typeof token !== 'string' || token.length < 20 || token.length > 128) return null;
    const tokenHash = sha256Hex(token);
    let raw: string;
    try {
      raw = await readFile(this.sessionPath(tokenHash), 'utf8');
    } catch {
      return null;
    }
    let record: SessionRecord;
    try {
      record = JSON.parse(raw) as SessionRecord;
    } catch {
      return null;
    }
    if (!record || typeof record.userId !== 'string') return null;
    const now = Date.now();
    if (Date.parse(record.absoluteExpiresAt) <= now) {
      await this.destroyByHash(tokenHash);
      return null;
    }
    if (Date.parse(record.lastSeen) + this.opts.idleTtlMs <= now) {
      await this.destroyByHash(tokenHash);
      return null;
    }
    return { tokenHash, record };
  }

  /** Updates lastSeen (throttled by the caller) and the CSRF token. */
  async touch(tokenHash: string, record: SessionRecord): Promise<void> {
    record.lastSeen = nowIso();
    await atomicWrite(this.sessionPath(tokenHash), JSON.stringify(record, null, 2));
  }

  async rotate(tokenHash: string, record: SessionRecord): Promise<void> {
    record.csrfToken = randomBytes(32).toString('base64url');
    await atomicWrite(this.sessionPath(tokenHash), JSON.stringify(record, null, 2));
  }

  async destroyByHash(tokenHash: string): Promise<void> {
    await rm(this.sessionPath(tokenHash), { force: true }).catch(() => {});
  }

  async destroyByToken(token: string): Promise<void> {
    await this.destroyByHash(sha256Hex(token));
  }

  /** Revokes every session belonging to a user (disable/demote/password
   * change). Optionally keeps one session alive (the current one). */
  async revokeAllForUser(userId: string, exceptHash?: string): Promise<number> {
    const dir = this.paths.systemPath('sessions');
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return 0;
    }
    let n = 0;
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const hash = name.slice(0, -5);
      if (exceptHash !== undefined && hash === exceptHash) continue;
      try {
        const raw = await readFile(join(dir, name), 'utf8');
        const rec = JSON.parse(raw) as SessionRecord;
        if (rec && rec.userId === userId) {
          await rm(join(dir, name), { force: true });
          n += 1;
        }
      } catch {
        // unparseable session files are ignored
      }
    }
    return n;
  }

  /** Periodic cleanup of expired sessions (idle or absolute). */
  async sweep(): Promise<number> {
    const dir = this.paths.systemPath('sessions');
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return 0;
    }
    const now = Date.now();
    let n = 0;
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      try {
        const raw = await readFile(join(dir, name), 'utf8');
        const rec = JSON.parse(raw) as SessionRecord;
        if (
          !rec ||
          Date.parse(rec.absoluteExpiresAt) <= now ||
          Date.parse(rec.lastSeen) + this.opts.idleTtlMs <= now
        ) {
          await rm(join(dir, name), { force: true });
          n += 1;
        }
      } catch {
        // remove unparseable session files (disposable state)
        await rm(join(dir, name), { force: true }).catch(() => {});
        n += 1;
      }
    }
    return n;
  }
}

/** Builds the Set-Cookie header value for a session token. */
export function sessionCookie(
  token: string,
  opts: { secure: boolean; maxAgeSeconds?: number },
): string {
  const parts = [
    `${SESSION_COOKIE}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${opts.maxAgeSeconds ?? 7 * 24 * 3600}`,
  ];
  if (opts.secure) parts.push('Secure');
  return parts.join('; ');
}

/** Builds a clearing Set-Cookie header. */
export function clearSessionCookie(secure: boolean): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`;
}

/** Session id helper for tests. */
export const _uuid = uuid;
