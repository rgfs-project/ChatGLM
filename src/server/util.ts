import { createHash, randomUUID } from 'node:crypto';

export const uuid = randomUUID;

export function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

/** Current time in the canonical storage format (contracts §3.3). */
export function nowIso(): string {
  return new Date().toISOString();
}
