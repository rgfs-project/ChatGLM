import { dirname, join, resolve, sep } from 'node:path';
import { UUID_RE } from '../markdown/format.js';

/**
 * Central path construction (contracts §1, INV-12): every filesystem path is
 * built here from validated values only. No request-controlled string is ever
 * concatenated into a path, and every resolved path is asserted to remain
 * inside DATA_DIR.
 */

export class PathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PathError';
  }
}

export function assertCanonicalUuid(id: string, what = 'id'): string {
  if (!UUID_RE.test(id)) {
    throw new PathError(`invalid ${what}: not a canonical lowercase UUID`);
  }
  return id;
}

/** The `_system` directory name is never a valid user id (contracts §1). */
const SYSTEM_DIR = '_system';
const UUID_DIR_RE = new RegExp(`^[0-9a-f-]{36}$`);

export class DataPaths {
  readonly root: string;

  constructor(rootDir: string) {
    this.root = resolve(rootDir);
  }

  /** Asserts a resolved path stays inside DATA_DIR. */
  inside(...segments: string[]): string {
    const abs = resolve(this.root, ...segments);
    const rel = relPath(this.root, abs);
    if (rel === '') return this.root;
    if (rel.startsWith('..') || resolve(abs) === dirname(this.root)) {
      throw new PathError('path escapes DATA_DIR');
    }
    // Belt and braces: the resolved path must be the root or a descendant.
    if (abs !== this.root && !abs.startsWith(this.root + sep)) {
      throw new PathError('path escapes DATA_DIR');
    }
    return abs;
  }

  userDir(userId: string): string {
    assertCanonicalUuid(userId, 'user id');
    return this.inside(userId);
  }

  chatsDir(userId: string): string {
    return this.inside(this.userDirName(userId), 'chats');
  }

  chatPath(userId: string, conversationId: string): string {
    assertCanonicalUuid(conversationId, 'conversation id');
    return this.inside(this.userDirName(userId), 'chats', `${conversationId}.md`);
  }

  userJsonPath(userId: string): string {
    return this.inside(this.userDirName(userId), 'user.json');
  }

  attachmentsDir(userId: string): string {
    return this.inside(this.userDirName(userId), 'attachments');
  }

  attachmentDir(userId: string, attachmentId: string): string {
    assertCanonicalUuid(attachmentId, 'attachment id');
    return this.inside(this.userDirName(userId), 'attachments', attachmentId);
  }

  userIndexPath(userId: string): string {
    return this.inside(this.userDirName(userId), 'index', 'chats.json');
  }

  systemDir(): string {
    return this.inside(SYSTEM_DIR);
  }

  systemPath(...segments: string[]): string {
    for (const s of segments) {
      if (s.includes('/') || s.includes('\\') || s.includes('..')) {
        throw new PathError(`invalid system path segment: ${JSON.stringify(s)}`);
      }
    }
    return this.inside(SYSTEM_DIR, ...segments);
  }

  private userDirName(userId: string): string {
    assertCanonicalUuid(userId, 'user id');
    return userId;
  }

  /** Scans top-level user directories (canonical UUID dirs only). */
  isUserDirName(name: string): boolean {
    return UUID_DIR_RE.test(name);
  }

  join(...segments: string[]): string {
    return join(...segments);
  }
}

function relPath(from: string, to: string): string {
  const f = from.replace(/[\\/]+$/, '');
  if (to === f) return '';
  if (to.startsWith(f + sep)) return to.slice(f.length + sep.length);
  return '..';
}
