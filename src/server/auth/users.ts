import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ErrorCode } from '@shared/errors.js';
import { AppError } from '../errors.js';
import { uuid, nowIso } from '../util.js';
import { DataPaths } from '../storage/paths.js';
import { atomicWrite } from '../storage/fsutil.js';
import { registryLockKey, withLock } from '../storage/locks.js';

/** Username rules (contracts §6): 3-32 chars of [a-z0-9_.-]. */
export const USERNAME_RE = /^[a-z0-9_.-]{3,32}$/;

export interface UserRecord {
  id: string;
  username: string;
  role: 'user' | 'admin';
  status: 'active' | 'disabled';
  passwordHash: string;
  createdAt: string;
  updatedAt: string;
}

/** The derived username → user-id map (contracts §1: `_system/users.index.json`). */
interface UserIndex {
  [username: string]: string;
}

/**
 * User accounts: `data/<user-uuid>/user.json` is canonical;
 * `_system/users.index.json` is derived and rebuilt at startup or when
 * missing. All username writes happen under the registry lock.
 */
export class UserStore {
  readonly paths: DataPaths;

  constructor(rootDir: string) {
    this.paths = new DataPaths(rootDir);
  }

  async readIndex(): Promise<UserIndex> {
    try {
      const raw = await readFile(this.paths.systemPath('users.index.json'), 'utf8');
      const parsed = JSON.parse(raw) as UserIndex;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      return parsed;
    } catch {
      return {};
    }
  }

  async writeIndex(index: UserIndex): Promise<void> {
    await atomicWrite(this.paths.systemPath('users.index.json'), JSON.stringify(index, null, 2));
  }

  /** Rebuilds the username index from canonical user.json files. */
  async rebuildIndex(): Promise<number> {
    const index: UserIndex = {};
    const names = await this.listUserDirs();
    for (const userId of names) {
      const user = await this.readUser(userId);
      if (user) index[user.username] = userId;
    }
    await this.writeIndex(index);
    return Object.keys(index).length;
  }

  async listUserDirs(): Promise<string[]> {
    const { readdir } = await import('node:fs/promises');
    let names: string[];
    try {
      names = await readdir(this.paths.root);
    } catch {
      return [];
    }
    return names.filter((n) => this.paths.isUserDirName(n));
  }

  async readUser(userId: string): Promise<UserRecord | null> {
    try {
      const raw = await readFile(this.paths.userJsonPath(userId), 'utf8');
      const u = JSON.parse(raw) as UserRecord;
      if (!u || typeof u !== 'object' || u.id !== userId) return null;
      return u;
    } catch {
      return null;
    }
  }

  async writeUser(user: UserRecord): Promise<void> {
    await atomicWrite(this.paths.userJsonPath(user.id), JSON.stringify(user, null, 2));
  }

  async findByUsername(username: string): Promise<UserRecord | null> {
    const index = await this.readIndex();
    const id = index[username.toLowerCase()];
    if (!id) return null;
    return this.readUser(id);
  }

  /**
   * Creates a user under the registry lock. Case-insensitive unique username.
   * `adoptUserId` gives the new user a pre-existing data directory (contracts
   * §6: `--adopt-local-data`); nothing is ever adopted automatically.
   */
  async create(opts: {
    username: string;
    passwordHash: string;
    role?: 'user' | 'admin';
    adoptUserId?: string;
  }): Promise<UserRecord> {
    const username = opts.username.toLowerCase();
    if (!USERNAME_RE.test(username)) {
      throw new AppError(
        ErrorCode.VALIDATION,
        'Username must be 3-32 characters of a-z, 0-9, ".", "-", "_"',
      );
    }
    return withLock(registryLockKey(), async () => {
      let index = await this.readIndex();
      if (index[username] !== undefined) {
        throw new AppError(ErrorCode.CONFLICT, 'That username is taken');
      }
      // If the index is stale (hand-added user dirs), rebuild first so
      // uniqueness is decided from canonical data.
      if (Object.keys(index).length === 0) {
        const dirs = await this.listUserDirs();
        if (dirs.length > 0) {
          await this.rebuildIndex();
          index = await this.readIndex();
          if (index[username] !== undefined) {
            throw new AppError(ErrorCode.CONFLICT, 'That username is taken');
          }
        }
      }
      const id = opts.adoptUserId ?? uuid();
      if ((await this.readUser(id)) !== null) {
        throw new AppError(ErrorCode.CONFLICT, 'A user with that id already exists');
      }
      const now = nowIso();
      const user: UserRecord = {
        id,
        username,
        role: opts.role ?? 'user',
        status: 'active',
        passwordHash: opts.passwordHash,
        createdAt: now,
        updatedAt: now,
      };
      await this.writeUser(user);
      index[username] = id;
      await this.writeIndex(index);
      return user;
    });
  }

  async update(user: UserRecord): Promise<void> {
    return withLock(registryLockKey(), async () => {
      user.updatedAt = nowIso();
      await this.writeUser(user);
      const index = await this.readIndex();
      index[user.username] = user.id;
      await this.writeIndex(index);
    });
  }

  /** Count of active admins (last-admin protection arrives in Phase 9). */
  async countActiveAdmins(): Promise<number> {
    let n = 0;
    for (const dir of await this.listUserDirs()) {
      const u = await this.readUser(dir);
      if (u && u.role === 'admin' && u.status === 'active') n += 1;
    }
    return n;
  }

  async listUsers(): Promise<UserRecord[]> {
    const out: UserRecord[] = [];
    for (const dir of await this.listUserDirs()) {
      const u = await this.readUser(dir);
      if (u) out.push(u);
    }
    return out;
  }

  /** Used by tests/CLI to locate the data root. */
  rootDir(): string {
    return this.paths.root;
  }
}

export function toUserDTO(user: UserRecord): {
  id: string;
  username: string;
  role: 'user' | 'admin';
  status: 'active' | 'disabled';
  createdAt: string;
  updatedAt: string;
} {
  // Explicit DTO; passwordHash never leaves the storage layer (INV-03/25).
  return {
    id: user.id,
    username: user.username,
    role: user.role,
    status: user.status,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  };
}

export const userJsonName = 'user.json';
export const _join = join;
