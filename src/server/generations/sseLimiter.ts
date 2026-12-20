/**
 * SSE connection caps (Phase 12): max concurrent streaming connections per
 * user and globally. Single-process counters — released on close, so a
 * disconnected browser never wedges a slot. Exceeding a cap is RATE_LIMITED
 * with a Retry-After hint.
 */
import { ErrorCode } from '@shared/errors.js';
import { AppError, withRetryAfter } from '../errors.js';

export class SseConnectionLimiter {
  private perUser = new Map<string, number>();
  private global = 0;

  constructor(
    private readonly maxPerUser: number,
    private readonly maxGlobal: number,
  ) {}

  /**
   * Acquires one slot for the user. Throws RATE_LIMITED (with Retry-After)
   * when either cap is reached.
   */
  acquire(userId: string): void {
    const userCount = this.perUser.get(userId) ?? 0;
    if (userCount >= this.maxPerUser) {
      throw withRetryAfter(
        new AppError(ErrorCode.RATE_LIMITED, 'Too many open streams for this account'),
        1000,
      );
    }
    if (this.global >= this.maxGlobal) {
      throw withRetryAfter(
        new AppError(ErrorCode.RATE_LIMITED, 'The server is at its stream limit'),
        1000,
      );
    }
    this.perUser.set(userId, userCount + 1);
    this.global += 1;
  }

  /** Releases one slot (idempotent-ish: never goes below zero). */
  release(userId: string): void {
    const userCount = this.perUser.get(userId) ?? 0;
    if (userCount <= 1) this.perUser.delete(userId);
    else this.perUser.set(userId, userCount - 1);
    this.global = Math.max(0, this.global - 1);
  }

  /** Diagnostics/tests: a user's live connection count. */
  countFor(userId: string): number {
    return this.perUser.get(userId) ?? 0;
  }
}
