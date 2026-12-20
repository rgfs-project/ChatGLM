import { hash, verify } from '@node-rs/argon2';

/**
 * Argon2id password hashing via a maintained native library (contracts §6).
 * No custom crypto.
 */

// OWASP-aligned Argon2id parameters (m=19MiB, t=2, p=1) as of 2025 guidance.
const OPTIONS = {
  memoryCost: 19456,
  timeCost: 2,
  parallelism: 1,
} as const;

export async function hashPassword(password: string): Promise<string> {
  return hash(password, OPTIONS);
}

export async function verifyPassword(passwordHash: string, password: string): Promise<boolean> {
  try {
    return await verify(passwordHash, password);
  } catch {
    return false;
  }
}
