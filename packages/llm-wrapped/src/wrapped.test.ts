import { describe, expect, it, vi } from "vitest";
import { computeStats } from "./stats.js";
import { costUsd, findPrice, loadLivePrices, priceSource } from "./prices.js";
import { renderCard, sparkline } from "./render.js";
import { fetchOpenAIUsage } from "./providers.js";
import type { UsageRow } from "./providers.js";

const stripAnsi = (s: string) => s.replace(/\[[0-9;]*m/g, "").replace(/\[[0-9;]*m/g, "");

describe("prices", () => {
  it("matches dated ids via the alias boundary", () => {
    expect(findPrice("anthropic", "claude-sonnet-5-20250929")!.model).toBe("claude-sonnet-5");
    expect(findPrice("openai", "gpt-5.5")!.inputPerMTok).toBe(5);
    expect(findPrice("openai", "some-mystery")).toBeNull();
  });

  it("bills cached tokens at the discounted rate", () => {
    const price = findPrice("openai", "gpt-5.6-terra")!;
    // 1M input (400k cached) + 100k out: 0.6M×2.5 + 0.4M×0.25 + 0.1M×15
    expect(
      costUsd({ inputTokens: 1_000_000, outputTokens: 100_000, cachedTokens: 400_000 }, price),
    ).toBeCloseTo(1.5 + 0.1 + 1.5, 8);
  });
});

describe("computeStats", () => {
  const rows: UsageRow[] = [
    { day: "2026-07-01", model: "gpt-5.6-luna", inputTokens: 1_000_000, outputTokens: 100_000, cachedTokens: 0 }, // $1.60
    { day: "2026-07-02", model: "gpt-5.6-luna", inputTokens: 2_000_000, outputTokens: 200_000, cachedTokens: 0 }, // $3.20
    { day: "2026-07-02", model: "gpt-4o-mini", inputTokens: 1_000_000, outputTokens: 0, cachedTokens: 0 }, // $0.15
    { day: "2026-07-03", model: "brand-new-model", inputTokens: 500_000, outputTokens: 0, cachedTokens: 0 },
  ];

  it("aggregates cost, finds the priciest day and flags unknown models", () => {
    const stats = computeStats("openai", rows, 30);
    expect(stats.totalUsd).toBeCloseTo(4.95, 8);
    expect(stats.priciestDay).toMatchObject({ day: "2026-07-02" });
    expect(stats.topModels[0]).toMatchObject({ model: "gpt-5.6-luna" });
    expect(stats.topModels[0]!.share).toBeCloseTo(4.8 / 4.95, 6);
    expect(stats.unknownModels).toEqual(["brand-new-model"]);
    // unknown models still count tokens (facts), just not dollars
    expect(stats.inputTokens).toBe(4_500_000);
  });

  it("renders a card containing the money and the hook", () => {
    const card = renderCard(computeStats("openai", rows, 30)).map(stripAnsi).join("\n");
    expect(card).toContain("YOUR AI SPEND");
    expect(card).toContain("$4.95");
    expect(card).toContain("gpt-5.6-luna");
    expect(card).toContain("kostlens.com");
    expect(card).toContain("brand-new-model");
  });
});

describe("sparkline", () => {
  it("scales values into block characters", () => {
    const line = sparkline([0, 5, 10]);
    expect(line.at(-1)).toBe("█");
    expect(line.at(-3)).toBe("▁");
    expect(line).toHaveLength(3);
  });
});

describe("fetchOpenAIUsage", () => {
  it("walks pagination and normalizes buckets", async () => {
    const pages = [
      {
        data: [
          {
            start_time: Date.UTC(2026, 6, 1) / 1000,
            results: [{ model: "gpt-5.6-luna", input_tokens: 100, output_tokens: 50, input_cached_tokens: 10 }],
          },
        ],
        has_more: true,
        next_page: "p2",
      },
      {
        data: [
          {
            start_time: Date.UTC(2026, 6, 2) / 1000,
            results: [{ model: "gpt-5.6-luna", input_tokens: 200, output_tokens: 80 }],
          },
        ],
        has_more: false,
      },
    ];
    let call = 0;
    const fetchFn = vi.fn(async (url: RequestInfo | URL) => {
      if (call === 1) expect(String(url)).toContain("page=p2");
      return new Response(JSON.stringify(pages[call++]), { status: 200 });
    }) as unknown as typeof fetch;

    const rows = await fetchOpenAIUsage(fetchFn, "sk-admin-x", new Date("2026-07-01T00:00:00Z"));
    expect(rows).toEqual([
      { day: "2026-07-01", model: "gpt-5.6-luna", inputTokens: 100, outputTokens: 50, cachedTokens: 10 },
      { day: "2026-07-02", model: "gpt-5.6-luna", inputTokens: 200, outputTokens: 80, cachedTokens: 0 },
    ]);
  });
});

describe("live prices", () => {
  const dump = (models: unknown[]) =>
    (async () =>
      new Response(JSON.stringify({ models }), { status: 200 })) as unknown as typeof fetch;

  // Order matters: the catalog is module state, so the cases that must
  // keep the snapshot run BEFORE the one that replaces it with the live list.
  it("keeps the snapshot when the catalog is unreachable", async () => {
    const dead = (async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    await loadLivePrices(dead, "https://x.test/prices.json");

    // The whole point: with no network the card still prints, from the
    // embedded prices.
    expect(priceSource()).toBe("snapshot");
    expect(findPrice("openai", "gpt-5.5")!.inputPerMTok).toBe(5);
  });

  it("keeps the snapshot when the catalog comes back truncated", async () => {
    // A short answer is indistinguishable from success and would zero out a
    // whole month of cost.
    await loadLivePrices(
      dump([{ provider: "openai", model: "x", input: 1, output: 1, cached: null }]),
      "https://x.test/prices.json",
    );
    expect(priceSource()).toBe("snapshot");
    expect(findPrice("openai", "gpt-5.5")!.inputPerMTok).toBe(5);
  });

  it("prices from the live catalog once it loads", async () => {
    const rows: unknown[] = Array.from({ length: 12 }, (_, i) => ({
      provider: "openai",
      model: `filler-${i}`,
      input: 1,
      output: 1,
      cached: null,
    }));
    // A model the snapshot has never heard of: it is exactly what this
    // exists for, otherwise the card ages along with the published package.
    rows.push({ provider: "openai", model: "gpt-brand-new", input: 9, output: 90, cached: null });

    expect(findPrice("openai", "gpt-brand-new")).toBeNull();
    await loadLivePrices(dump(rows), "https://x.test/prices.json");

    expect(priceSource()).toBe("live");
    expect(findPrice("openai", "gpt-brand-new")!.outputPerMTok).toBe(90);
  });
});
