import { randomBytes } from 'node:crypto';
import { open, rename, mkdir, rm, readdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { platform } from 'node:os';

/**
 * Durable writes (contracts §2): write a temp file in the same directory,
 * fsync it, rename over the target, then fsync the parent directory where
 * supported. On Windows, directory fsync is unavailable (documented
 * limitation); rename-over-existing is atomic on NTFS.
 */

const processStart = Date.now();

const TMP_RE = /^\..+\.[0-9a-f]{16}\.tmp$/;

export function tempNameFor(basename: string): string {
  return `.${basename}.${randomBytes(8).toString('hex')}.tmp`;
}

export function isTempName(name: string): boolean {
  return TMP_RE.test(name);
}

/** Transient Windows rename failures (an external handle — indexer,
 *  antivirus — briefly holds the target): retried with a short backoff.
 *  Anything still failing after that is a real error. */
const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EEXIST', 'ENOTEMPTY']);
const RENAME_ATTEMPTS = 6;
const RENAME_BACKOFF_MS = 15;

export async function renameWithRetry(from: string, to: string): Promise<void> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < RENAME_ATTEMPTS; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (err) {
      lastErr = err;
      const code = (err as { code?: string }).code;
      if (!code || !RENAME_RETRY_CODES.has(code)) throw err;
      await new Promise((r) => setTimeout(r, RENAME_BACKOFF_MS));
    }
  }
  throw lastErr;
}

export async function atomicWrite(absPath: string, data: string): Promise<void> {
  const dir = dirname(absPath);
  await mkdir(dir, { recursive: true });
  const tmpPath = join(dir, tempNameFor(basename(absPath)));
  const fh = await open(tmpPath, 'w');
  try {
    await fh.writeFile(data, 'utf8');
    await fh.sync();
  } finally {
    await fh.close();
  }
  await renameWithRetry(tmpPath, absPath);
  if (platform() !== 'win32') {
    try {
      const dh = await open(dir, 'r');
      try {
        await dh.sync();
      } finally {
        await dh.close();
      }
    } catch {
      // Directory fsync not supported everywhere on this platform.
    }
  }
}

/** POSIX permission hardening; best-effort on Windows (documented). */
export async function hardenFile(absPath: string): Promise<void> {
  if (platform() === 'win32') return;
  try {
    const { chmod } = await import('node:fs/promises');
    await chmod(absPath, 0o600);
  } catch {
    // best-effort
  }
}

export async function hardenDir(absPath: string): Promise<void> {
  if (platform() === 'win32') return;
  try {
    const { chmod } = await import('node:fs/promises');
    await chmod(absPath, 0o700);
  } catch {
    // best-effort
  }
}

/**
 * Startup cleanup (contracts §2): remove temp files matching the naming
 * pattern that are older than the process start. Never remove anything else.
 */
export async function cleanupTempFiles(dir: string): Promise<number> {
  let removed = 0;
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return 0;
  }
  for (const name of entries) {
    if (!isTempName(name)) continue;
    try {
      const { stat } = await import('node:fs/promises');
      const st = await stat(join(dir, name));
      if (st.mtimeMs < processStart) {
        await rm(join(dir, name), { force: true });
        removed++;
      }
    } catch {
      // ignore individual failures
    }
  }
  return removed;
}

/** Recursively cleans temp files under a root (depth-limited). */
export async function cleanupTempFilesRecursive(root: string, depth = 3): Promise<number> {
  let removed = 0;
  removed += await cleanupTempFiles(root);
  if (depth <= 0) return removed;
  let entries: Array<{ name: string; isDirectory: () => boolean }>;
  try {
    entries = (await readdir(root, { withFileTypes: true })) as unknown as Array<{
      name: string;
      isDirectory: () => boolean;
    }>;
  } catch {
    return removed;
  }
  for (const e of entries) {
    if (e.isDirectory()) {
      removed += await cleanupTempFilesRecursive(join(root, e.name), depth - 1);
    }
  }
  return removed;
}
