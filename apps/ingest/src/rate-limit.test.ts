import { describe, expect, it } from "vitest";
import { RateLimiter } from "./rate-limit.js";

describe("RateLimiter", () => {
  it("allows up to the limit inside a window, then blocks", () => {
    const limiter = new RateLimiter(3, 60_000);
    const t0 = 1_000_000;
    expect(limiter.allow("k", t0)).toBe(true);
    expect(limiter.allow("k", t0 + 1)).toBe(true);
    expect(limiter.allow("k", t0 + 2)).toBe(true);
    expect(limiter.allow("k", t0 + 3)).toBe(false);
  });

  it("resets when the window rolls over", () => {
    const limiter = new RateLimiter(1, 60_000);
    const t0 = 1_000_000;
    expect(limiter.allow("k", t0)).toBe(true);
    expect(limiter.allow("k", t0 + 1)).toBe(false);
    expect(limiter.allow("k", t0 + 60_000)).toBe(true);
  });

  it("tracks keys independently", () => {
    const limiter = new RateLimiter(1, 60_000);
    const t0 = 1_000_000;
    expect(limiter.allow("a", t0)).toBe(true);
    expect(limiter.allow("b", t0)).toBe(true);
    expect(limiter.allow("a", t0 + 1)).toBe(false);
  });
});
