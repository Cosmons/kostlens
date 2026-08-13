/**
 * Fixed-window rate limiter per ingest key, in-memory. Enough for a single
 * ingest node (our reality until far beyond launch); a shared store only
 * becomes necessary with horizontal scaling.
 */
export class RateLimiter {
  private windows = new Map<string, { count: number; windowStart: number }>();

  constructor(
    private readonly maxPerMinute = 600,
    private readonly windowMs = 60_000,
    /** Bounded so unknown keys/IPs can't grow the map without limit. */
    private readonly maxKeys = 50_000,
  ) {}

  allow(key: string, now = Date.now()): boolean {
    const window = this.windows.get(key);
    if (!window || now - window.windowStart >= this.windowMs) {
      if (this.windows.size >= this.maxKeys) this.evictStale(now);
      this.windows.set(key, { count: 1, windowStart: now });
      return true;
    }
    window.count += 1;
    return window.count <= this.maxPerMinute;
  }

  private evictStale(now: number): void {
    for (const [key, window] of this.windows) {
      if (now - window.windowStart >= this.windowMs) this.windows.delete(key);
    }
    // Still full (a burst of distinct keys inside one window): start over
    // rather than grow: a reset costs at most one window of enforcement.
    if (this.windows.size >= this.maxKeys) this.windows.clear();
  }
}
