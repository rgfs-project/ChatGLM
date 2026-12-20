/**
 * In-memory fixed-window rate limiter (single-process compatible).
 * Auth endpoints are rate-limited from Phase 4 (INV-29); the full strategy
 * arrives in Phase 12. Limits are per process.
 */

export interface RateRule {
  /** Max hits allowed per window. */
  limit: number;
  /** Window size in ms. */
  windowMs: number;
}

interface Bucket {
  count: number;
  windowStart: number;
}

export class RateLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private lastSweep = Date.now();

  constructor(
    private readonly rule: RateRule,
    private readonly sweepEveryMs = 60_000,
  ) {}

  /**
   * Records a hit for `key`. Returns null when allowed, or the ms until the
   * window resets when the limit is exceeded.
   */
  hit(key: string): { allowed: true } | { allowed: false; retryAfterMs: number } {
    const now = Date.now();
    this.maybeSweep(now);
    let bucket = this.buckets.get(key);
    if (bucket === undefined || now - bucket.windowStart >= this.rule.windowMs) {
      bucket = { count: 0, windowStart: now };
      this.buckets.set(key, bucket);
    }
    bucket.count += 1;
    if (bucket.count > this.rule.limit) {
      const retryAfterMs = bucket.windowStart + this.rule.windowMs - now;
      return { allowed: false, retryAfterMs: Math.max(retryAfterMs, 1) };
    }
    return { allowed: true };
  }

  private maybeSweep(now: number): void {
    if (now - this.lastSweep < this.sweepEveryMs) return;
    this.lastSweep = now;
    for (const [key, bucket] of this.buckets) {
      if (now - bucket.windowStart >= this.rule.windowMs) this.buckets.delete(key);
    }
  }
}
