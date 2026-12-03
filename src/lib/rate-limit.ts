/**
 * In-memory sliding-window rate limiter for the auth brute-force surface.
 *
 * State is per-process and resets on restart, mirroring the FastAPI reference.
 * The key is supplied by the caller; auth routes build it from the request path
 * and client IP so each endpoint has its own budget.
 */
export class SlidingWindowRateLimiter {
  readonly maxAttempts: number;
  readonly windowSeconds: number;

  private readonly hits = new Map<string, number[]>();

  constructor(maxAttempts: number, windowSeconds: number) {
    if (maxAttempts <= 0) {
      throw new Error('maxAttempts must be positive');
    }
    if (windowSeconds <= 0) {
      throw new Error('windowSeconds must be positive');
    }
    this.maxAttempts = maxAttempts;
    this.windowSeconds = windowSeconds;
  }

  /** Record an attempt for `key` and return whether it is within the limit. */
  allow(key: string): boolean {
    const now = Date.now();
    const cutoff = now - this.windowSeconds * 1000;
    const window = (this.hits.get(key) ?? []).filter((at) => at > cutoff);

    if (window.length >= this.maxAttempts) {
      this.hits.set(key, window);
      return false;
    }

    window.push(now);
    this.hits.set(key, window);
    return true;
  }

  /** Forget every recorded attempt (used to isolate tests). */
  reset(): void {
    this.hits.clear();
  }
}
