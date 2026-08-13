import { describe, expect, it } from "vitest";
import { calculateCostUsd } from "./pricing.js";

// Example rates: $3/M input, $15/M output, $0.30/M cached input.
const rates = { inputPerMTok: 3, outputPerMTok: 15, cachedInputPerMTok: 0.3 };

describe("calculateCostUsd", () => {
  it("bills plain input + output", () => {
    expect(
      calculateCostUsd({ inputTokens: 1_000_000, outputTokens: 1_000_000, cachedTokens: 0 }, rates),
    ).toBe(18);
  });

  it("bills cached tokens at the discounted rate", () => {
    // 1M input, all cached: 1M * $0.30/M = $0.30
    expect(
      calculateCostUsd(
        { inputTokens: 1_000_000, outputTokens: 0, cachedTokens: 1_000_000 },
        rates,
      ),
    ).toBe(0.3);
  });

  it("splits fresh vs cached input", () => {
    // 600k fresh * $3/M + 400k cached * $0.30/M = 1.80 + 0.12 = 1.92
    expect(
      calculateCostUsd(
        { inputTokens: 1_000_000, outputTokens: 0, cachedTokens: 400_000 },
        rates,
      ),
    ).toBe(1.92);
  });

  it("falls back to the input rate when there is no cached rate", () => {
    expect(
      calculateCostUsd(
        { inputTokens: 1_000_000, outputTokens: 0, cachedTokens: 1_000_000 },
        { inputPerMTok: 3, outputPerMTok: 15 },
      ),
    ).toBe(3);
  });

  it("never lets cachedTokens exceed inputTokens", () => {
    // Defensive: malformed event claiming more cached than input.
    expect(
      calculateCostUsd({ inputTokens: 100, outputTokens: 0, cachedTokens: 500 }, rates),
    ).toBe(calculateCostUsd({ inputTokens: 100, outputTokens: 0, cachedTokens: 100 }, rates));
  });

  it("keeps precision on a single-token call of a cheap model", () => {
    // 1 input token at $0.10/M = $0.0000001
    expect(
      calculateCostUsd(
        { inputTokens: 1, outputTokens: 0, cachedTokens: 0 },
        { inputPerMTok: 0.1, outputPerMTok: 0.4 },
      ),
    ).toBe(0.0000001);
  });

  it("returns 0 for a zero-usage event", () => {
    expect(calculateCostUsd({ inputTokens: 0, outputTokens: 0, cachedTokens: 0 }, rates)).toBe(0);
  });
});

describe("long-context tier", () => {
  // Gemini-3.1-pro shape: $2/$12 base, $4/$18 above 200k input tokens.
  const tiered = {
    inputPerMTok: 2,
    outputPerMTok: 12,
    longContext: { threshold: 200_000, inputPerMTok: 4, outputPerMTok: 18 },
  };

  it("bills the WHOLE call at long rates when input exceeds the threshold", () => {
    // 250k in × $4/M + 100k out × $18/M = 1.00 + 1.80
    expect(
      calculateCostUsd({ inputTokens: 250_000, outputTokens: 100_000, cachedTokens: 0 }, tiered),
    ).toBe(2.8);
  });

  it("keeps base rates at or below the threshold", () => {
    // exactly 200k is NOT above the threshold: 200k × $2/M + 100k × $12/M
    expect(
      calculateCostUsd({ inputTokens: 200_000, outputTokens: 100_000, cachedTokens: 0 }, tiered),
    ).toBe(1.6);
  });

  it("uses the long cached rate, falling back to the long input rate", () => {
    const withCache = {
      ...tiered,
      cachedInputPerMTok: 0.2,
      longContext: { ...tiered.longContext, cachedInputPerMTok: 0.625 },
    };
    // 250k input all cached: 250k × $0.625/M
    expect(
      calculateCostUsd(
        { inputTokens: 250_000, outputTokens: 0, cachedTokens: 250_000 },
        withCache,
      ),
    ).toBe(0.15625);
    // no long cached rate → long INPUT rate (never the base cached rate)
    expect(
      calculateCostUsd(
        { inputTokens: 250_000, outputTokens: 0, cachedTokens: 250_000 },
        { ...tiered, cachedInputPerMTok: 0.2 },
      ),
    ).toBe(1);
  });
});

describe("cache writes cost more than input, not less", () => {
  const rates = { inputPerMTok: 5, outputPerMTok: 25, cachedInputPerMTok: 0.5 };

  it("bills an Anthropic cache write at 1.25x the input rate", () => {
    // 100k written, 0 read, 0 fresh: 100k x $5/M x 1.25
    expect(
      calculateCostUsd(
        { provider: "anthropic", inputTokens: 100_000, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 100_000 },
        rates,
      ),
    ).toBe(0.625);
  });

  it("is 25% dearer than the same tokens counted as plain input", () => {
    // The regression this exists for: writes used to be summed into inputTokens
    // and billed at face value, which understated every cache user.
    const asPlainInput = calculateCostUsd(
      { provider: "anthropic", inputTokens: 100_000, outputTokens: 0, cachedTokens: 0 },
      rates,
    );
    const asWrite = calculateCostUsd(
      { provider: "anthropic", inputTokens: 100_000, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 100_000 },
      rates,
    );
    expect(asWrite / asPlainInput).toBeCloseTo(1.25, 8);
  });

  it("charges OpenAI nothing extra: they do not bill cache writes", () => {
    expect(
      calculateCostUsd(
        { provider: "openai", inputTokens: 100_000, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 100_000 },
        rates,
      ),
    ).toBe(0.5);
  });

  it("keeps reads, writes and fresh input disjoint", () => {
    // 100k input = 20k read + 30k written + 50k fresh.
    // 20k x 0.5 + 30k x 5 x 1.25 + 50k x 5, per million.
    expect(
      calculateCostUsd(
        { provider: "anthropic", inputTokens: 100_000, outputTokens: 0, cachedTokens: 20_000, cacheWriteTokens: 30_000 },
        rates,
      ),
    ).toBeCloseTo(0.01 + 0.1875 + 0.25, 8);
  });

  it("never lets an over-claiming event bill more than its input", () => {
    // A malformed event claiming more writes than it has input must not invent
    // spend. Reads win the clamp, so the overflow lands on the cheap side.
    const cost = calculateCostUsd(
      { provider: "anthropic", inputTokens: 10_000, outputTokens: 0, cachedTokens: 10_000, cacheWriteTokens: 10_000 },
      rates,
    );
    expect(cost).toBe(0.005);
  });

  it("ignores the multiplier for a provider we have not studied", () => {
    expect(
      calculateCostUsd(
        { provider: "mistral", inputTokens: 100_000, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 100_000 },
        rates,
      ),
    ).toBe(0.5);
  });
});

describe("service tier multiplies the whole bill", () => {
  const rates = { inputPerMTok: 5, outputPerMTok: 30 };
  const call = { inputTokens: 1_000_000, outputTokens: 100_000, cachedTokens: 0 };
  // 1M x $5 + 100k x $30 = 5 + 3
  const standard = 8;

  it("halves a batch call", () => {
    expect(calculateCostUsd({ ...call, provider: "openai", tier: "batch" }, rates)).toBe(standard / 2);
    expect(calculateCostUsd({ ...call, provider: "anthropic", tier: "batch" }, rates)).toBe(standard / 2);
  });

  it("halves OpenAI flex and multiplies OpenAI priority by 2.5", () => {
    expect(calculateCostUsd({ ...call, provider: "openai", tier: "flex" }, rates)).toBe(standard / 2);
    expect(calculateCostUsd({ ...call, provider: "openai", tier: "priority" }, rates)).toBe(standard * 2.5);
  });

  it("doubles Anthropic fast mode", () => {
    expect(calculateCostUsd({ ...call, provider: "anthropic", tier: "fast" }, rates)).toBe(standard * 2);
  });

  it("leaves standard, absent and unknown tiers at face value", () => {
    expect(calculateCostUsd(call, rates)).toBe(standard);
    expect(calculateCostUsd({ ...call, provider: "openai", tier: "standard" }, rates)).toBe(standard);
    // A tier a provider does not offer must not silently discount or inflate.
    expect(calculateCostUsd({ ...call, provider: "google", tier: "priority" }, rates)).toBe(standard);
  });

  it("stacks the tier on top of the cache-write multiplier", () => {
    // 100k written at 1.25x, then halved by batch.
    expect(
      calculateCostUsd(
        { provider: "anthropic", tier: "batch", inputTokens: 100_000, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 100_000 },
        { inputPerMTok: 5, outputPerMTok: 25 },
      ),
    ).toBe(0.3125);
  });
});

describe("the rollup must not lose the cache-write premium", () => {
  const rates = { inputPerMTok: 5, outputPerMTok: 25 };

  it("prices a day the same whether it arrives as one event or as a rollup", () => {
    // The simulator reads daily rollups and the requests screen reads events.
    // If the rollup drops cacheWriteTokens, the actual cost carries the premium
    // and every alternative it is compared against does not, which tilts the
    // one screen whose job is to advise a switch.
    const perEvent = [1, 2, 3].map(() =>
      calculateCostUsd(
        { provider: "anthropic", inputTokens: 100_000, outputTokens: 10_000, cachedTokens: 20_000, cacheWriteTokens: 30_000 },
        rates,
      ),
    );
    const rolledUp = calculateCostUsd(
      { provider: "anthropic", inputTokens: 300_000, outputTokens: 30_000, cachedTokens: 60_000, cacheWriteTokens: 90_000 },
      rates,
    );
    expect(rolledUp).toBeCloseTo(perEvent[0]! * 3, 8);
  });

  it("a rollup that forgot the write bucket is CHEAPER, which is the bug", () => {
    const honest = calculateCostUsd(
      { provider: "anthropic", inputTokens: 300_000, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 90_000 },
      rates,
    );
    const forgotten = calculateCostUsd(
      { provider: "anthropic", inputTokens: 300_000, outputTokens: 0, cachedTokens: 0 },
      rates,
    );
    expect(forgotten).toBeLessThan(honest);
  });
});

describe("the published cache-write rate beats the guessed multiplier", () => {
  const base = { inputPerMTok: 5, outputPerMTok: 25 };
  const written = { provider: "anthropic", inputTokens: 100_000, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 100_000 };

  it("uses the rate the provider published for THIS model", () => {
    // Opus 5 publishes $6.25/M for a 5-minute write. The 1.25 multiplier lands
    // on the same number here, which is the point: the multiplier was an
    // average, and the published rate is the fact.
    expect(calculateCostUsd(written, { ...base, cacheWritePerMTok: 6.25 })).toBe(0.625);
  });

  it("follows the published rate even when it disagrees with the multiplier", () => {
    // A model whose write price is NOT 1.25x its input. Nothing in the code may
    // second-guess the source here.
    expect(calculateCostUsd(written, { ...base, cacheWritePerMTok: 9 })).toBe(0.9);
  });

  it("prices a one-hour entry at the one-hour rate", () => {
    // The gap that used to be unreachable: the 2x rate sat in the catalog and
    // nothing outside a test could put a token in front of it.
    const rates = { ...base, cacheWritePerMTok: 6.25, cacheWrite1hPerMTok: 10 };
    const oneHour = {
      provider: "anthropic",
      inputTokens: 100_000,
      outputTokens: 0,
      cachedTokens: 0,
      cacheWrite1hTokens: 100_000,
    };
    expect(calculateCostUsd(oneHour, rates)).toBe(1);
    expect(calculateCostUsd(written, rates)).toBe(0.625);
  });

  it("bills BOTH lifetimes in one call, each at its own rate", () => {
    // The case a single "how long was this call" flag could never answer, and
    // the reason the two are separate counts: a long-lived system prompt beside
    // a short-lived conversation prefix is one request writing both.
    const rates = { ...base, cacheWritePerMTok: 6.25, cacheWrite1hPerMTok: 10 };
    const mixed = {
      provider: "anthropic",
      inputTokens: 100_000,
      outputTokens: 0,
      cachedTokens: 0,
      cacheWriteTokens: 40_000,
      cacheWrite1hTokens: 60_000,
    };
    // 40k at 6.25 + 60k at 10 = 0.25 + 0.60
    expect(calculateCostUsd(mixed, rates)).toBe(0.85);
  });

  it("bills thinking at its own rate when the model publishes one", () => {
    // Qwen Plus charges 3.33x its output rate for reasoning. Folding thinking
    // into ordinary output understated a thinking-heavy call there by most of
    // what it cost.
    const rates = { inputPerMTok: 0, outputPerMTok: 10, reasoningPerMTok: 33.3 };
    const usage = {
      provider: "alibaba",
      inputTokens: 0,
      cachedTokens: 0,
      outputTokens: 100_000,
      reasoningTokens: 60_000,
    };
    // 40k of plain output at 10 + 60k of thinking at 33.3
    expect(calculateCostUsd(usage, rates)).toBe(0.4 + 1.998);
  });

  it("charges reasoning ONCE, not on top of the output it is part of", () => {
    // The subset trap: reasoning is already inside outputTokens, so a model
    // whose reasoning rate equals its output rate has to cost exactly what it
    // did before this existed.
    const rates = { inputPerMTok: 0, outputPerMTok: 10, reasoningPerMTok: 10 };
    const base = { provider: "openai", inputTokens: 0, cachedTokens: 0, outputTokens: 100_000 };
    expect(calculateCostUsd({ ...base, reasoningTokens: 60_000 }, rates)).toBe(
      calculateCostUsd(base, rates),
    );
  });

  it("prices exactly as before for a model with no reasoning rate", () => {
    // 45 of the 51 models that publish this publish their own output rate, and
    // 2,300 publish nothing. None of them may move a cent.
    const rates = { inputPerMTok: 0, outputPerMTok: 10 };
    const base = { provider: "openai", inputTokens: 0, cachedTokens: 0, outputTokens: 100_000 };
    expect(calculateCostUsd({ ...base, reasoningTokens: 60_000 }, rates)).toBe(1);
  });

  it("never charges more thinking than the call produced output", () => {
    // A malformed event claiming more reasoning than output must not invent
    // tokens at the dearer rate.
    const rates = { inputPerMTok: 0, outputPerMTok: 10, reasoningPerMTok: 100 };
    const usage = {
      provider: "alibaba",
      inputTokens: 0,
      cachedTokens: 0,
      outputTokens: 1_000,
      reasoningTokens: 50_000,
    };
    expect(calculateCostUsd(usage, rates)).toBe(0.1); // 1k at 100, and nothing else
  });

  it("falls back to the multiplier when the source published nothing", () => {
    expect(calculateCostUsd(written, base)).toBe(0.625);
  });

  it("a one-hour write on a model with no one-hour rate does not silently overcharge", () => {
    // Falling through to the 5-minute rate understates by at most the gap
    // between the two; inventing a 2x would overstate on a model that may not
    // even offer the longer entry.
    const oneHour = {
      provider: "anthropic",
      inputTokens: 100_000,
      outputTokens: 0,
      cachedTokens: 0,
      cacheWrite1hTokens: 100_000,
    };
    expect(calculateCostUsd(oneHour, { ...base, cacheWritePerMTok: 6.25 })).toBe(0.625);
  });

  it("never charges more input than the call had, whatever the buckets claim", () => {
    // A malformed event over-claiming both buckets. The long one is clamped
    // first on purpose, so the tokens that get dropped come off the DEARER
    // rate and the mistake cannot inflate somebody's bill.
    const rates = { ...base, cacheWritePerMTok: 6.25, cacheWrite1hPerMTok: 10 };
    const overclaimed = {
      provider: "anthropic",
      inputTokens: 100_000,
      outputTokens: 0,
      cachedTokens: 0,
      cacheWriteTokens: 100_000,
      cacheWrite1hTokens: 100_000,
    };
    // Not 1.625: the input is 100k, so it is 100k at the 1h rate and nothing left.
    expect(calculateCostUsd(overclaimed, rates)).toBe(1);
  });
});
