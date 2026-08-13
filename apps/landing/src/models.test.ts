import { describe, expect, it } from "vitest";
import { hasDeepRates, modelPages, saysSomething, slugify, spreadPct } from "./models";
import type { PriceRow } from "./prices";

const row = (over: Partial<PriceRow> & { model: string; provider: string }): PriceRow => ({
  input: 1,
  output: 2,
  ...over,
});

const slugs = (rows: PriceRow[]) => modelPages(rows).map((p) => p.slug);

describe("a model earns a page only by having something to SAY", () => {
  /**
   * The regression this file exists for.
   *
   * The rule used to be "more than one provider, or any rate beyond input and
   * output", and `cached` counted. Almost every provider publishes a cache READ
   * rate, so models qualified and then rendered no section at all: measured on
   * the live dump on 10/08/2026, 435 of 787 published pages were the bare table,
   * 196 words with 87% of the text identical to every other page.
   */
  it("refuses a page whose only extra rate is the cache read everybody publishes", () => {
    expect(slugs([row({ model: "solo", provider: "openai", cached: 0.5 })])).toEqual([]);
  });

  it("gives a page to the rates almost nobody publishes", () => {
    expect(slugs([row({ model: "cw", provider: "openai", cacheWrite: 3 })])).toEqual(["cw"]);
    expect(slugs([row({ model: "lb", provider: "google", longThreshold: 200_000 })])).toEqual([
      "lb",
    ]);
    expect(slugs([row({ model: "rr", provider: "qwen", reasoning: 9 })])).toEqual(["rr"]);
  });

  /**
   * Two providers used to be enough on their own. It is not: the section that
   * pays for that page compares what they charge, and when they charge the same
   * it renders nothing and the page is a duplicate of the table above it.
   */
  it("refuses two providers that charge the same, and accepts two that do not", () => {
    expect(
      slugs([
        row({ model: "same", provider: "openai", input: 2 }),
        row({ model: "same", provider: "azure", input: 2 }),
      ]),
    ).toEqual([]);

    expect(
      slugs([
        row({ model: "differs", provider: "openai", input: 2 }),
        row({ model: "differs", provider: "azure", input: 3 }),
      ]),
    ).toEqual(["differs"]);
  });

  it("refuses a model that carries nothing beyond input and output", () => {
    expect(slugs([row({ model: "plain", provider: "openai" })])).toEqual([]);
  });
});

describe("spreadPct", () => {
  it("is zero for one provider and for providers that agree", () => {
    expect(spreadPct([row({ model: "m", provider: "a", input: 2 })])).toBe(0);
    expect(
      spreadPct([
        row({ model: "m", provider: "a", input: 2 }),
        row({ model: "m", provider: "b", input: 2 }),
      ]),
    ).toBe(0);
  });

  it("reads the gap between the cheapest and the dearest, in either order", () => {
    const rows = [
      row({ model: "m", provider: "b", input: 4 }),
      row({ model: "m", provider: "a", input: 2 }),
    ];
    expect(spreadPct(rows)).toBe(100);
    expect(spreadPct([...rows].reverse())).toBe(100);
  });

  // A free tier would divide by zero and publish Infinity as a percentage.
  it("is zero when the cheapest is free", () => {
    expect(
      spreadPct([
        row({ model: "m", provider: "a", input: 0 }),
        row({ model: "m", provider: "b", input: 5 }),
      ]),
    ).toBe(0);
  });
});

describe("deepRates counts the three rates the index sentence names", () => {
  /**
   * /models/ says "N of these also carry the rates that decide the bill of
   * anyone reusing context" and then lists the cache write, the one-hour entry,
   * the reasoning rate and the long-context threshold. The count used to include
   * the cache READ rate, which that sentence never mentions, so the published
   * number was larger than the claim it was supporting.
   */
  it("does not count the cache read rate", () => {
    expect(hasDeepRates([row({ model: "m", provider: "a", cached: 0.5 })])).toBe(false);
    expect(hasDeepRates([row({ model: "m", provider: "a", cacheWrite: 3 })])).toBe(true);
  });

  it("is false for a page that earned its URL on price spread alone", () => {
    const rows = [
      row({ model: "m", provider: "a", input: 2 }),
      row({ model: "m", provider: "b", input: 3 }),
    ];
    expect(saysSomething(rows)).toBe(true);
    expect(hasDeepRates(rows)).toBe(false);
    expect(modelPages(rows)[0]!.deepRates).toBe(false);
  });
});

describe("slugs stay unique and readable", () => {
  it("folds everything outside a-z0-9 to single hyphens", () => {
    expect(slugify("openai/gpt-oss-120b")).toBe("openai-gpt-oss-120b");
    expect(slugify("gpt-5.6")).toBe("gpt-5-6");
    expect(slugify("claude:batch")).toBe("claude-batch");
  });

  /**
   * "gpt-4.1" and "gpt_4_1" slug to the same string, and the loser used to
   * overwrite the winner with no error anywhere. The one with more providers
   * keeps the URL.
   */
  it("keeps the model with more providers when two names collide", () => {
    const pages = modelPages([
      row({ model: "gpt-4.1", provider: "openai", cacheWrite: 3 }),
      row({ model: "gpt_4_1", provider: "azure", cacheWrite: 3 }),
      row({ model: "gpt_4_1", provider: "bedrock", cacheWrite: 4, input: 5 }),
    ]);
    expect(pages).toHaveLength(1);
    expect(pages[0]!.name).toBe("gpt_4_1");
  });
});
