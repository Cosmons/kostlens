import { beforeAll, describe, expect, it, vi } from "vitest";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { eq } from "drizzle-orm";
import { findPriceAt, modelPrices, schema, type Db } from "@kostlens/db";
import {
  applyPriceCandidate,
  diffCatalog,
  fetchLiteLLMPrices,
  fetchOpenRouterPrices,
  fetchPriceCandidates,
  unreadPriceFields,
} from "./price-sync.js";
import { timeoutFetch } from "./timeout-fetch.js";

const LITELLM_SAMPLE = {
  "gpt-test": {
    mode: "chat",
    litellm_provider: "openai",
    input_cost_per_token: 0.000003,
    output_cost_per_token: 0.000015,
    cache_read_input_token_cost: 0.0000003,
  },
  "gemini/gemini-new-flash": {
    mode: "chat",
    litellm_provider: "gemini",
    input_cost_per_token: 0.0000005,
    output_cost_per_token: 0.000002,
    input_cost_per_token_above_200k_tokens: 0.000001,
    output_cost_per_token_above_200k_tokens: 0.000004,
  },
  // Dated alias of a model we already have, so it must be treated as noise.
  "claude-base-20260101": {
    mode: "chat",
    litellm_provider: "anthropic",
    input_cost_per_token: 0.000002,
    output_cost_per_token: 0.00001,
  },
  "text-embedding-x": { mode: "embedding", litellm_provider: "openai", input_cost_per_token: 0.0000001, output_cost_per_token: 0.0000001 },
  "mystery-model": { mode: "chat", litellm_provider: "unknown_lab", input_cost_per_token: 0.000001, output_cost_per_token: 0.000002 },
  // Broad-coverage providers: must be included with the honest label.
  "deepseek-chat": { mode: "chat", litellm_provider: "deepseek", input_cost_per_token: 0.00000027, output_cost_per_token: 0.0000011 },
  "kimi-k3": { mode: "chat", litellm_provider: "moonshotai", input_cost_per_token: 0.000001, output_cost_per_token: 0.000004 },
  // Z.ai (formerly Zhipu): the source uses "zai" and the map only had
  // zhipu/zhipuai, so no GLM ever got in.
  "zai/glm-5": { mode: "chat", litellm_provider: "zai", input_cost_per_token: 0.000001, output_cost_per_token: 0.000003 },
};

const OPENROUTER_SAMPLE = {
  data: [
    { id: "x-ai/grok-4", pricing: { prompt: "0.000003", completion: "0.000015" } },
    {
      id: "deepseek/deepseek-chat",
      pricing: { prompt: "0.00000027", completion: "0.0000011", input_cache_read: "0.00000007" },
    },
    { id: "meta-llama/llama-3-8b", pricing: { prompt: "0.0000001", completion: "0.0000002" } },
    { id: "openai/gpt-free", pricing: { prompt: "0", completion: "0" } },
    { id: "~x-ai/grok-latest", pricing: { prompt: "0.000003", completion: "0.000015" } },
    // Priced per token and useless as a chat alternative: it answers in pixels.
    {
      id: "black-forest-labs/flux-dev",
      pricing: { prompt: "0.0000001", completion: "0.0000002" },
      architecture: { output_modalities: ["image"], modality: "text->image" },
    },
    // The older spelling of the same fact, still served for some entries.
    {
      id: "paddlepaddle/paddleocr",
      pricing: { prompt: "0.0000001", completion: "0.0000002" },
      architecture: { modality: "image->image" },
    },
    // Reads images, answers in words. This one IS a chat alternative.
    {
      id: "openai/gpt-vision",
      pricing: { prompt: "0.000002", completion: "0.000008" },
      architecture: { output_modalities: ["text"], modality: "text+image->text" },
    },
  ],
};

function fakeFetch(body: unknown = LITELLM_SAMPLE, status = 200) {
  return vi.fn(async (_url: RequestInfo | URL) => {
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
}

let db: Db;

beforeAll(async () => {
  const pglite = drizzle(new PGlite(), { schema });
  const migrationsFolder = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../../packages/db/drizzle",
  );
  await migrate(pglite, { migrationsFolder });
  db = pglite as unknown as Db;

  await db.insert(modelPrices).values([
    // Same numbers as the source → unchanged.
    {
      provider: "openai",
      model: "gpt-test",
      inputPerMTok: "3",
      outputPerMTok: "15",
      cachedInputPerMTok: "0.3",
      effectiveFrom: new Date("2026-01-01T00:00:00Z"),
    },
    // Base id that makes the dated candidate an alias (noise).
    {
      provider: "anthropic",
      model: "claude-base",
      inputPerMTok: "2",
      outputPerMTok: "10",
      effectiveFrom: new Date("2026-01-01T00:00:00Z"),
    },
  ]);
});

describe("rates the source publishes and we used to walk past", () => {
  /**
   * Three fields found on 06/08/2026 by listing every price key the source
   * carries and diffing it against every key this file reads. All three were
   * published the whole time; nothing here went to fetch them.
   */
  it("reads the 272k long-context band, where GPT-5.4 and GPT-5.5 change rate", async () => {
    // Not an exotic threshold: it is the current OpenAI flagship, on OpenAI and
    // on Azure, 32 keys in the source. Reading only 200k and 128k priced every
    // long call on those models at the short rate.
    const source = {
      "gpt-5.5": {
        mode: "chat",
        litellm_provider: "openai",
        input_cost_per_token: 0.000005,
        output_cost_per_token: 0.00003,
        input_cost_per_token_above_272k_tokens: 0.00001,
        output_cost_per_token_above_272k_tokens: 0.00006,
      },
    };
    const { candidates } = await fetchLiteLLMPrices(fakeFetch(source), "https://x.test");
    expect(candidates[0]).toMatchObject({
      longContextThreshold: 272_000,
      longInputPerMTok: 10,
      longOutputPerMTok: 60,
    });
  });

  it("reads DeepSeek's own name for a cache read", async () => {
    // DeepSeek publishes `input_cost_per_token_cache_hit` and no
    // `cache_read_input_token_cost` at all. Eight models are in that state, and
    // without this their cache reads were billed at the full input rate.
    const source = {
      "deepseek-v3.2": {
        mode: "chat",
        litellm_provider: "deepseek",
        input_cost_per_token: 0.00000027,
        output_cost_per_token: 0.0000011,
        input_cost_per_token_cache_hit: 0.000000027,
      },
    };
    const { candidates } = await fetchLiteLLMPrices(fakeFetch(source), "https://x.test");
    expect(candidates[0]!.cachedInputPerMTok).toBe(0.027);
  });

  it("reads the cached rate INSIDE the long-context band", async () => {
    // The column existed with a comment saying the sources do not publish it.
    // They do, on 79 models. Without it a cached long call falls back to the
    // full long input rate, which is the 4x overcharge that comment warned
    // about while being the reason it happened.
    const source = {
      "claude-sonnet-4-5": {
        mode: "chat",
        litellm_provider: "anthropic",
        input_cost_per_token: 0.000003,
        output_cost_per_token: 0.000015,
        cache_read_input_token_cost: 0.0000003,
        input_cost_per_token_above_200k_tokens: 0.000006,
        output_cost_per_token_above_200k_tokens: 0.0000225,
        cache_read_input_token_cost_above_200k_tokens: 0.0000006,
      },
    };
    const { candidates } = await fetchLiteLLMPrices(fakeFetch(source), "https://x.test");
    expect(candidates[0]).toMatchObject({
      cachedInputPerMTok: 0.3,
      longCachedInputPerMTok: 0.6,
    });
  });

  it("reports a price field the feed carries that nothing here reads", async () => {
    /**
     * This is the audit of 06/08/2026 turned into a job. That audit was run BY
     * HAND, once, because somebody thought to: list every price key the feed
     * publishes, diff it against every key the parser touches. It found three
     * rates we had been ignoring for months, one of them the band where the
     * current OpenAI flagship changes price.
     *
     * A discovery that depends on somebody thinking to look is luck, not a
     * safeguard. Now the sync does the diff daily and says what it found.
     */
    const source = {
      "some-model": {
        mode: "chat",
        litellm_provider: "openai",
        input_cost_per_token: 0.000001,
        output_cost_per_token: 0.000002,
        // Invented, and the point: a field shaped like a rate that no version
        // of this parser has ever heard of.
        input_cost_per_token_when_it_rains: 0.000009,
      },
    };
    const { unread } = await fetchPriceCandidates(fakeFetch(source), {
      litellm: "https://x.test",
      openrouter: "https://y.test",
    });
    expect(unread.map((u) => u.field)).toContain("input_cost_per_token_when_it_rains");
  });

  it("stays quiet about the fields it reads and the ones it rules out", async () => {
    // Otherwise the report is 60 lines every day and nobody opens the next one.
    // Everything here is either parsed or out of scope by a written decision.
    const source = {
      "some-model": {
        mode: "chat",
        litellm_provider: "openai",
        input_cost_per_token: 0.000001,
        output_cost_per_token: 0.000002,
        cache_read_input_token_cost: 0.0000001,
        cache_creation_input_token_cost: 0.00000125,
        output_cost_per_reasoning_token: 0.000002,
        input_cost_per_token_above_272k_tokens: 0.000002, // generic suffix
        input_cost_per_image: 0.01, // out of scope, per image
        input_cost_per_second: 0.002, // out of scope, per second
      },
    };
    const { unread } = await fetchPriceCandidates(fakeFetch(source), {
      litellm: "https://x.test",
      openrouter: "https://y.test",
    });
    expect(unread).toEqual([]);
  });

  it("reads a threshold nobody has invented yet", async () => {
    /**
     * The chain used to be written by hand: 128k, then 200k, then 272k, each
     * added the day somebody noticed a model using it. On 06/08/2026 the
     * source already carried 256k and 512k, one model each, and both were
     * invisible: those customers were billed the short rate for a whole long
     * call.
     *
     * 300k is made up here on purpose. If this test ever fails, somebody put
     * the hand-written list back.
     */
    const source = {
      "future-model": {
        mode: "chat",
        litellm_provider: "openai",
        input_cost_per_token: 0.000001,
        output_cost_per_token: 0.000002,
        input_cost_per_token_above_300k_tokens: 0.000004,
        output_cost_per_token_above_300k_tokens: 0.000008,
        cache_read_input_token_cost_above_300k_tokens: 0.0000004,
      },
    };
    const { candidates } = await fetchLiteLLMPrices(fakeFetch(source), "https://x.test");
    expect(candidates[0]).toMatchObject({
      longContextThreshold: 300_000,
      longInputPerMTok: 4,
      longOutputPerMTok: 8,
      longCachedInputPerMTok: 0.4,
    });
  });

  it("takes the LOWEST threshold a model publishes, not the first one found", async () => {
    // A model carrying two bands changes price at the lower one first. Reading
    // the higher would bill the whole band between them at the short rate.
    const source = {
      "two-band": {
        mode: "chat",
        litellm_provider: "openai",
        input_cost_per_token: 0.000001,
        output_cost_per_token: 0.000002,
        input_cost_per_token_above_128k_tokens: 0.000002,
        output_cost_per_token_above_128k_tokens: 0.000004,
        input_cost_per_token_above_272k_tokens: 0.000003,
        output_cost_per_token_above_272k_tokens: 0.000006,
      },
    };
    const { candidates } = await fetchLiteLLMPrices(fakeFetch(source), "https://x.test");
    expect(candidates[0]).toMatchObject({ longContextThreshold: 128_000, longInputPerMTok: 2 });
  });
});

describe("fetchLiteLLMPrices", () => {
  it("normalizes per-token costs to per-MTok and maps providers", async () => {
    const { candidates: rows } = await fetchLiteLLMPrices(fakeFetch(), "https://x.test/prices.json");
    const gpt = rows.find((r) => r.model === "gpt-test")!;
    expect(gpt).toMatchObject({
      provider: "openai",
      inputPerMTok: 3,
      outputPerMTok: 15,
      cachedInputPerMTok: 0.3,
    });

    const gemini = rows.find((r) => r.model === "gemini-new-flash")!;
    expect(gemini).toMatchObject({
      provider: "google", // prefix stripped, provider mapped
      inputPerMTok: 0.5,
      outputPerMTok: 2,
      longContextThreshold: 200_000,
      longInputPerMTok: 1,
      longOutputPerMTok: 4,
    });

    // Embeddings are out: this catalog prices chat.
    expect(rows.some((r) => r.model === "text-embedding-x")).toBe(false);
    // But an UNKNOWN provider is kept under its own label. The old
    // allowlist dropped it, which is how every GLM model silently ended up
    // costing $0. The source had renamed zhipu to zai and nobody knew.
    expect(rows.find((r) => r.model === "mystery-model")!.provider).toBe("unknown_lab");

    // broad coverage: honest labels for OpenAI-compatible vendors
    expect(rows.find((r) => r.model === "deepseek-chat")).toMatchObject({
      provider: "deepseek",
      inputPerMTok: 0.27,
      outputPerMTok: 1.1,
    });
    expect(rows.find((r) => r.model === "kimi-k3")!.provider).toBe("moonshot");
    // GLM: the real source labels it "zai", not "zhipu". Without the alias the
    // catalog held zero GLM models and every event for one landed at $0.
    expect(rows.find((r) => r.model === "glm-5")!.provider).toBe("zhipu");
  });

  it("drops a rate too large to be a per-million-token price", async () => {
    // Found in production on 28/07/2026: 14 catalog rows, nearly all from one
    // provider, with input rates from $5,000 to $135,000 per million tokens.
    // The source fills `input_cost_per_token`, so a publisher who puts the
    // per-MILLION number in that field gets multiplied by 1e6 on the way in.
    //
    // Left alone this is not a display problem: findPriceAt is what we bill
    // from, so a 100k-token call would land on an invoice at $13,500.
    const source = {
      "wandb/deepseek-r1": {
        mode: "chat",
        litellm_provider: "wandb",
        input_cost_per_token: 0.135, // per MILLION by mistake → $135,000/Mtok
        output_cost_per_token: 0.54,
      },
      "wandb/llama-normal": {
        mode: "chat",
        litellm_provider: "wandb",
        input_cost_per_token: 0.0000003,
        output_cost_per_token: 0.0000006,
      },
      // The priciest real model on the market: must survive untouched.
      "openai/o1-pro": {
        mode: "chat",
        litellm_provider: "openai",
        input_cost_per_token: 0.00015,
        output_cost_per_token: 0.0006,
      },
    };
    const { candidates, rejected } = await fetchLiteLLMPrices(
      fakeFetch(source),
      "https://x.test/p.json",
    );

    expect(rejected).toHaveLength(1);
    expect(rejected[0]).toMatchObject({ model: "deepseek-r1", inputPerMTok: 135_000 });

    expect(candidates.map((c) => c.model).sort()).toEqual(["llama-normal", "o1-pro"]);
    expect(candidates.find((c) => c.model === "o1-pro")!.inputPerMTok).toBe(150);
  });

  it("keeps the region, because that is the thing that costs different money", async () => {
    // This was the bug behind 43 of the 47 price collisions. The region is
    // IN the source key; taking only the last segment threw it away, so an
    // EU deployment and a global one arrived as one model at two prices and
    // both ended up unpriced. They are two products. Price them as two.
    const regions = {
      "azure/gpt-x": {
        mode: "chat",
        litellm_provider: "azure",
        input_cost_per_token: 0.000005,
        output_cost_per_token: 0.00003,
      },
      "azure/eu/gpt-x": {
        mode: "chat",
        litellm_provider: "azure",
        input_cost_per_token: 0.0000055,
        output_cost_per_token: 0.000033,
      },
      "bedrock/us-gov-west-1/claude-x": {
        mode: "chat",
        litellm_provider: "bedrock",
        input_cost_per_token: 0.0000036,
        output_cost_per_token: 0.000018,
      },
    };
    const { candidates, ambiguous } = await fetchLiteLLMPrices(
      fakeFetch(regions),
      "https://x.test/p.json",
    );

    expect(ambiguous).toEqual([]);
    expect(candidates.find((c) => c.model === "gpt-x")!.inputPerMTok).toBe(5);
    expect(candidates.find((c) => c.model === "eu/gpt-x")!.inputPerMTok).toBe(5.5);
    expect(candidates.find((c) => c.model === "us-gov-west-1/claude-x")).toMatchObject({
      provider: "bedrock",
      inputPerMTok: 3.6,
    });
  });

  it("settles two billing surfaces by rule, not by arrival order", async () => {
    const surfaces = {
      // The Azure OpenAI catalogue is OpenAI models only, so a model both
      // labels carry is really an AI Foundry deployment: Foundry's rate is
      // the one being paid, whichever entry the file happens to list first.
      "azure/mistral-x": {
        mode: "chat",
        litellm_provider: "azure",
        input_cost_per_token: 0.000008,
        output_cost_per_token: 0.000024,
      },
      "azure_ai/mistral-x": {
        mode: "chat",
        litellm_provider: "azure_ai",
        input_cost_per_token: 0.000002,
        output_cost_per_token: 0.000006,
      },
      // Same price under two aliases: not a conflict, collapses quietly.
      "cohere/cmd-x": {
        mode: "chat",
        litellm_provider: "cohere",
        input_cost_per_token: 0.000001,
        output_cost_per_token: 0.000002,
      },
      "cohere_chat/cmd-x": {
        mode: "chat",
        litellm_provider: "cohere_chat",
        input_cost_per_token: 0.000001,
        output_cost_per_token: 0.000002,
      },
    };
    const { candidates, ambiguous } = await fetchLiteLLMPrices(
      fakeFetch(surfaces),
      "https://x.test/p.json",
    );

    expect(ambiguous).toEqual([]);
    expect(candidates.find((c) => c.model === "mistral-x")).toMatchObject({
      provider: "azure",
      inputPerMTok: 2,
      outputPerMTok: 6,
    });
    expect(candidates.find((c) => c.model === "cmd-x")).toMatchObject({
      provider: "cohere",
      inputPerMTok: 1,
    });
  });

  it("still refuses when one surface publishes two rates for one key", async () => {
    // Nothing left to decide: same provider, same name, different money.
    // A missing price is honest; a guessed one is a lie that looks like a
    // number, and the customer can set the rate they actually pay.
    const tie = {
      "openai/gpt-z": {
        mode: "chat",
        litellm_provider: "openai",
        input_cost_per_token: 0.000005,
        output_cost_per_token: 0.00003,
      },
      "gpt-z": {
        mode: "chat",
        litellm_provider: "openai",
        input_cost_per_token: 0.0000055,
        output_cost_per_token: 0.000033,
      },
    };
    const { candidates, ambiguous } = await fetchLiteLLMPrices(
      fakeFetch(tie),
      "https://x.test/p.json",
    );

    expect(candidates.some((c) => c.model === "gpt-z")).toBe(false);
    expect(ambiguous).toEqual([
      {
        provider: "openai",
        model: "gpt-z",
        options: [
          { inputPerMTok: 5, outputPerMTok: 30 },
          { inputPerMTok: 5.5, outputPerMTok: 33 },
        ],
      },
    ]);
  });

  it("keeps gateways apart from the vendor they resell", async () => {
    // gpt-4o-mini really is dearer on Azure than direct. Folding the two
    // into one row would bill the wrong number for every Azure customer.
    const gateways = {
      "gpt-mini": { mode: "chat", litellm_provider: "openai", input_cost_per_token: 0.00000015, output_cost_per_token: 0.0000006 },
      "azure/gpt-mini": { mode: "chat", litellm_provider: "azure", input_cost_per_token: 0.000000165, output_cost_per_token: 0.00000066 },
      "vertex_ai-anthropic_models/claude-x": { mode: "chat", litellm_provider: "vertex_ai-anthropic_models", input_cost_per_token: 0.000003, output_cost_per_token: 0.000015 },
    };
    const { candidates } = await fetchLiteLLMPrices(fakeFetch(gateways), "https://x.test/p.json");

    const direct = candidates.find((c) => c.provider === "openai" && c.model === "gpt-mini")!;
    const azure = candidates.find((c) => c.provider === "azure" && c.model === "gpt-mini")!;
    expect(direct.inputPerMTok).toBe(0.15);
    expect(azure.inputPerMTok).toBe(0.165);

    // Claude billed by Vertex is google/: the invoice comes from Google.
    expect(candidates.find((c) => c.model === "claude-x")!.provider).toBe("google");
  });

  it("throws on a non-2xx response", async () => {
    await expect(fetchLiteLLMPrices(fakeFetch({}, 500), "https://x.test")).rejects.toThrow(
      "HTTP 500",
    );
  });
});

describe("fetchOpenRouterPrices", () => {
  it("bills everything as the gateway, keeping the vendor in the name", async () => {
    const { candidates: rows } = await fetchOpenRouterPrices(fakeFetch(OPENROUTER_SAMPLE), "https://or.test");

    // These are OPENROUTER's rates. Relabelling grok-4 as "xai" would
    // invent a direct price we do not have, for the one customer who is
    // demonstrably not paying it.
    expect(rows.find((r) => r.model === "x-ai/grok-4")).toMatchObject({
      provider: "openrouter",
      inputPerMTok: 3,
      outputPerMTok: 15,
    });
    expect(rows.every((r) => r.provider === "openrouter")).toBe(true);

    expect(rows.find((r) => r.model === "deepseek/deepseek-chat")).toMatchObject({
      cachedInputPerMTok: 0.07,
    });
    // A moving alias cannot be pinned to an invoice.
    expect(rows.some((r) => r.model.startsWith("~"))).toBe(false);
    // Zero-price listings stay out: a "0" here means free/variant, not
    // billing truth, and $0 is the very number we must never invent.
    expect(rows.some((r) => r.model === "openai/gpt-free")).toBe(false);
  });

  it("drops models that do not answer in text, the way the LiteLLM half already does", async () => {
    // The Simulator offers this catalog as "what this month would have cost
    // elsewhere". An image model priced per token lands at the very TOP of that
    // list, since it is sorted cheapest first, and reads as the best suggestion
    // available. It cannot serve the traffic at any price.
    const { candidates: rows } = await fetchOpenRouterPrices(
      fakeFetch(OPENROUTER_SAMPLE),
      "https://or.test",
    );
    const names = rows.map((r) => r.model);

    expect(names).not.toContain("black-forest-labs/flux-dev"); // output_modalities
    expect(names).not.toContain("paddlepaddle/paddleocr"); // legacy "image->image"
    // Multimodal INPUT is fine: it still answers in words.
    expect(names).toContain("openai/gpt-vision");
    // A model the source says nothing about is KEPT: a renamed field upstream
    // must not quietly empty the catalog.
    expect(names).toContain("x-ai/grok-4");
  });
});

describe("models the sources mislabel as chat", () => {
  it("drops the families whose output is pixels, whatever the source says", async () => {
    // Verbatim from the LiteLLM file on 05/08/2026, mode and all. flux-1-dev is
    // "chat" while flux-1-dev-fp8, the same family, is "image_generation".
    const mislabelled = {
      "fireworks_ai/accounts/fireworks/models/flux-1-dev": {
        mode: "chat",
        litellm_provider: "fireworks_ai",
        input_cost_per_token: 0.0000001,
        output_cost_per_token: 0.0000002,
      },
      "novita/paddlepaddle/paddleocr-vl": {
        mode: "chat",
        litellm_provider: "novita",
        input_cost_per_token: 0.0000001,
        output_cost_per_token: 0.0000002,
      },
      "novita/deepseek/deepseek-ocr": {
        mode: "chat",
        litellm_provider: "novita",
        input_cost_per_token: 0.0000001,
        output_cost_per_token: 0.0000002,
      },
      // The three that a real sync brought in on 06/08/2026, after the two
      // above had been named one by one. They are here verbatim because they
      // are the proof that naming them one by one does not work: two spell OCR
      // in a way the old list could never have matched.
      "deepinfra/allenai/olmOCR-7B-0725-FP8": {
        mode: "chat",
        litellm_provider: "deepinfra",
        input_cost_per_token: 0.0000001,
        output_cost_per_token: 0.0000002,
      },
      "fireworks_ai/accounts/fireworks/models/firesearch-ocr-v6": {
        mode: "chat",
        litellm_provider: "fireworks_ai",
        input_cost_per_token: 0.0000001,
        output_cost_per_token: 0.0000002,
      },
      "fireworks_ai/accounts/fireworks/models/rolm-ocr": {
        mode: "chat",
        litellm_provider: "fireworks_ai",
        input_cost_per_token: 0.0000001,
        output_cost_per_token: 0.0000002,
      },
      // Reads pictures, answers in words. Has to survive: it is precisely the
      // kind of model somebody wants compared against their current one.
      "openai/gpt-4o": {
        mode: "chat",
        litellm_provider: "openai",
        input_cost_per_token: 0.0000025,
        output_cost_per_token: 0.00001,
      },
    };

    const { candidates } = await fetchLiteLLMPrices(fakeFetch(mislabelled), "https://l.test");
    const names = candidates.map((c) => c.model);

    expect(names).toEqual(["gpt-4o"]);
  });

  it("does not mistake a model that merely contains those letters for OCR", async () => {
    // The cost of the broad rule, and the reason the glued pattern is case
    // sensitive. If this ever fails, the catalog is quietly losing real chat
    // models and the Simulator has fewer alternatives than it should.
    const innocent = {
      "openai/gpt-microcredit": {
        mode: "chat",
        litellm_provider: "openai",
        input_cost_per_token: 0.0000025,
        output_cost_per_token: 0.00001,
      },
      "mistral/democracy-7b": {
        mode: "chat",
        litellm_provider: "mistral",
        input_cost_per_token: 0.0000025,
        output_cost_per_token: 0.00001,
      },
    };

    const { candidates } = await fetchLiteLLMPrices(fakeFetch(innocent), "https://l.test");
    expect(candidates.map((c) => c.model).sort()).toEqual(["democracy-7b", "gpt-microcredit"]);
  });
});

describe("fetchPriceCandidates", () => {
  it("merges both sources instead of using one as a spare tyre", async () => {
    const onlyOnLite = {
      "openai/gpt-test": {
        mode: "chat",
        litellm_provider: "openai",
        input_cost_per_token: 0.0000025,
        output_cost_per_token: 0.00001,
      },
    };
    const fetchFn = vi.fn(async (url: RequestInfo | URL) =>
      String(url).includes("litellm")
        ? new Response(JSON.stringify(onlyOnLite), { status: 200 })
        : new Response(JSON.stringify(OPENROUTER_SAMPLE), { status: 200 }),
    ) as unknown as typeof fetch;

    const result = await fetchPriceCandidates(fetchFn, {
      litellm: "https://litellm.test/prices.json",
      openrouter: "https://or.test/models",
    });

    expect(result.source).toBe("litellm+openrouter");
    // The whole point: a model only ONE source lists still gets priced.
    // While OpenRouter was a fallback this was 116 real models at $0,
    // Kimi K3 among them.
    expect(result.candidates.find((c) => c.model === "gpt-test")!.provider).toBe("openai");
    expect(result.candidates.find((c) => c.model === "x-ai/grok-4")!.provider).toBe("openrouter");
  });

  it("survives one source being down", async () => {
    const fetchFn = vi.fn(async (url: RequestInfo | URL) =>
      String(url).includes("litellm")
        ? new Response("down", { status: 502 })
        : new Response(JSON.stringify(OPENROUTER_SAMPLE), { status: 200 }),
    ) as unknown as typeof fetch;

    const result = await fetchPriceCandidates(fetchFn, {
      litellm: "https://litellm.test/prices.json",
      openrouter: "https://or.test/models",
    });
    expect(result.source).toBe("openrouter");
    expect(result.candidates.length).toBeGreaterThan(0);
  });

  it("throws only when every source is down", async () => {
    const dead = vi.fn(async () => new Response("down", { status: 502 })) as unknown as typeof fetch;
    await expect(
      fetchPriceCandidates(dead, { litellm: "https://l.test", openrouter: "https://o.test" }),
    ).rejects.toThrow();
  });
});

describe("diffCatalog + applyPriceCandidate", () => {
  it("classifies added/changed/unchanged and skips alias noise", async () => {
    const { candidates: rows } = await fetchLiteLLMPrices(fakeFetch(), "https://x.test/prices.json");
    const diff = await diffCatalog(db, rows, new Date("2026-07-17T12:00:00Z"));

    expect(diff.added.map((a) => a.model)).toEqual([
      "gemini-new-flash",
      "mystery-model",
      "deepseek-chat",
      "kimi-k3",
      "glm-5",
    ]);
    expect(diff.changed).toHaveLength(0);
    expect(diff.unchanged).toBe(1); // gpt-test matches
    // claude-base-20260101 is neither added nor changed: alias noise
  });

  it("notices a cache-write rate the source added to a model whose other rates held", async () => {
    /**
     * The bug this exists for could not correct itself. The comparison looked
     * at input, output and cache READS only, so a model seeded before the
     * source published a cache-WRITE price stayed "unchanged" forever: its
     * input had not moved, no new row was ever written, and the rate never
     * arrived. claude-haiku-4-5 sat exactly like that from 01/01/2026 while
     * LiteLLM had been publishing $1.25/M the whole time.
     *
     * It is the rate that decides money for anybody using prompt caching, so
     * "we will pick it up eventually" was never true.
     */
    const sameRatesPlusWrite = {
      "gpt-test": {
        mode: "chat",
        litellm_provider: "openai",
        input_cost_per_token: 0.000003, // unchanged
        output_cost_per_token: 0.000015, // unchanged
        cache_read_input_token_cost: 0.0000003, // unchanged
        cache_creation_input_token_cost: 0.00000375, // NEW
      },
    };
    const { candidates } = await fetchLiteLLMPrices(
      fakeFetch(sameRatesPlusWrite),
      "https://x.test/prices.json",
    );
    const diff = await diffCatalog(db, candidates, new Date("2026-07-17T12:00:00Z"));

    expect(diff.unchanged).toBe(0);
    expect(diff.changed.map((c) => c.candidate.model)).toEqual(["gpt-test"]);
    expect(diff.changed[0]!.candidate.cacheWritePerMTok).toBe(3.75);
  });

  it("notices a long-context band on a model whose ordinary rates held", async () => {
    // The same trap as the cache rate, one field along: teaching the reader a
    // new key is half the job, because a model whose input and output have not
    // moved is judged "unchanged" and never gets the new one written. That is
    // exactly how the 272k band came back as zero rows from a sync that had
    // just learned to read it.
    const gainedLongBand = {
      "gpt-test": {
        mode: "chat",
        litellm_provider: "openai",
        input_cost_per_token: 0.000003, // unchanged
        output_cost_per_token: 0.000015, // unchanged
        cache_read_input_token_cost: 0.0000003, // unchanged
        input_cost_per_token_above_272k_tokens: 0.000006, // NEW
        output_cost_per_token_above_272k_tokens: 0.00003, // NEW
      },
    };
    const { candidates } = await fetchLiteLLMPrices(
      fakeFetch(gainedLongBand),
      "https://x.test/prices.json",
    );
    const diff = await diffCatalog(db, candidates, new Date("2026-07-17T12:00:00Z"));

    expect(diff.unchanged).toBe(0);
    expect(diff.changed.map((c) => c.candidate.model)).toEqual(["gpt-test"]);
    expect(diff.changed[0]!.candidate.longContextThreshold).toBe(272_000);
  });

  it("does NOT rewrite a row when the source stopped publishing a rate we hold", async () => {
    // The other half of the rule: absence upstream is not news. Treating it as
    // a change would replace a real number with null on every sync.
    const noRates = {
      "gpt-test": {
        mode: "chat",
        litellm_provider: "openai",
        input_cost_per_token: 0.000003,
        output_cost_per_token: 0.000015,
      },
    };
    const { candidates } = await fetchLiteLLMPrices(
      fakeFetch(noRates),
      "https://x.test/prices.json",
    );
    const diff = await diffCatalog(db, candidates, new Date("2026-07-17T12:00:00Z"));

    expect(diff.changed).toHaveLength(0);
    expect(diff.unchanged).toBe(1);
  });

  it("applies a change by CLOSING the open row and inserting a new one", async () => {
    const now = new Date("2026-07-17T12:00:00Z");
    await applyPriceCandidate(
      db,
      { provider: "openai", model: "gpt-test", inputPerMTok: 2.5, outputPerMTok: 12 },
      now,
    );

    const rows = await db
      .select()
      .from(modelPrices)
      .then((all) => all.filter((r) => r.model === "gpt-test"));
    expect(rows).toHaveLength(2);

    const closed = rows.find((r) => r.effectiveTo !== null)!;
    expect(closed.effectiveTo!.toISOString()).toBe(now.toISOString());
    expect(Number(closed.inputPerMTok)).toBe(3); // history untouched

    const open = rows.find((r) => r.effectiveTo === null)!;
    expect(Number(open.inputPerMTok)).toBe(2.5);
    expect(open.effectiveFrom.toISOString()).toBe(now.toISOString());

    // The diff now reports the source as unchanged vs the new row? No -
    // the source still says $3/$15, so it flags a change the OTHER way.
    const { candidates: rowsAgain } = await fetchLiteLLMPrices(fakeFetch(), "https://x.test/prices.json");
    const diff = await diffCatalog(db, rowsAgain, new Date("2026-07-17T13:00:00Z"));
    expect(diff.changed.map((c) => c.candidate.model)).toEqual(["gpt-test"]);
  });

  it("backdates the FIRST price of a model so old events are not free", async () => {
    // The whole catalog landed at once in production and every model was born
    // with that day's date. Result: the 30 to 45 days the connectors import
    // arrived unpriced, worth $0, with a yellow warning on the dashboard.
    const now = new Date("2026-07-17T12:00:00Z");
    await applyPriceCandidate(
      db,
      { provider: "openai", model: "brand-new-model", inputPerMTok: 1, outputPerMTok: 4 },
      now,
    );

    const [row] = await db
      .select()
      .from(modelPrices)
      .then((all) => all.filter((r) => r.model === "brand-new-model"));
    expect(row!.effectiveFrom.getTime()).toBeLessThan(now.getTime());

    // and an event from a month ago finds the rate
    const rates = await findPriceAt(db, "openai", "brand-new-model", new Date("2026-06-17T00:00:00Z"));
    expect(rates).not.toBeNull();
    expect(Number(rates!.inputPerMTok)).toBe(1);
  });

  it("still dates a CHANGE at now, so the past is never repriced", async () => {
    const later = new Date("2026-08-01T00:00:00Z");
    await applyPriceCandidate(
      db,
      { provider: "openai", model: "brand-new-model", inputPerMTok: 9, outputPerMTok: 40 },
      later,
    );

    // before the change: the old rate. after: the new one.
    const before = await findPriceAt(db, "openai", "brand-new-model", new Date("2026-07-01T00:00:00Z"));
    const after = await findPriceAt(db, "openai", "brand-new-model", new Date("2026-08-02T00:00:00Z"));
    expect(Number(before!.inputPerMTok)).toBe(1);
    expect(Number(after!.inputPerMTok)).toBe(9);
  });
});

describe("timeout on outbound calls", () => {
  /** A fetch that accepts the call and never answers, reacting only to abort. */
  const stuck: typeof fetch = ((_url: RequestInfo | URL, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () =>
        reject(Object.assign(new Error("aborted"), { name: "TimeoutError" })),
      );
    })) as typeof fetch;

  it("gives up instead of hanging forever", async () => {
    // Node's fetch has no timeout: an API that accepts the connection and never
    // answers holds the call for minutes. And the jobs pass is sequential, so
    // ONE customer's slow provider held up EVERYONE's budget alert. The code
    // was isolated against an ERROR, not against silence.
    const start = Date.now();
    await expect(timeoutFetch(60, stuck)("https://slow.test/x")).rejects.toThrow(/abort/i);
    expect(Date.now() - start).toBeLessThan(2000);
  });

  it("keeps an externally supplied signal in force", async () => {
    // The round's OVERALL deadline must not be lost when the per-call deadline
    // is added: whichever aborts first, aborts.
    const controller = new AbortController();
    const promise = timeoutFetch(60_000, stuck)("https://slow.test/x", {
      signal: controller.signal,
    });
    controller.abort();
    await expect(promise).rejects.toThrow(/abort/i);
  });
});

describe("applyPriceCandidate closes the row IN FORCE, not just the open one", () => {
  /**
   * A seeded row that ENDS on a future date is in force today, and has to be
   * closed like any other.
   *
   * The catalog seeds Claude Sonnet 5 as intro pricing running until
   * 2026-09-01, with the standard rate scheduled to start that same day. The
   * clause used to look for `effectiveTo IS NULL` and matched neither of them,
   * so the sync left the intro row alone and inserted a second open row beside
   * it: two rows in force for one model on one day.
   *
   * `findPriceAt` orders by effectiveFrom and survived it, which is exactly why
   * it went unnoticed. What did not survive it was the first page that LISTS
   * the catalog instead of querying one rate: /models/claude-sonnet-5/ rendered
   * anthropic twice, one line showing dashes where the other had rates.
   */
  it("closes a row whose effectiveTo is in the future, and leaves a scheduled one alone", async () => {
    const now = new Date("2026-08-07T12:00:00Z");
    await db.insert(modelPrices).values([
      // Intro pricing, already ending next month.
      {
        provider: "anthropic",
        model: "seeded-overlap",
        inputPerMTok: "2",
        outputPerMTok: "10",
        effectiveFrom: new Date("2026-01-01T00:00:00Z"),
        effectiveTo: new Date("2026-09-01T00:00:00Z"),
      },
      // The standard rate, announced and scheduled.
      {
        provider: "anthropic",
        model: "seeded-overlap",
        inputPerMTok: "3",
        outputPerMTok: "15",
        effectiveFrom: new Date("2026-09-01T00:00:00Z"),
      },
    ]);

    await applyPriceCandidate(
      db,
      { provider: "anthropic", model: "seeded-overlap", inputPerMTok: 2, outputPerMTok: 10 },
      now,
    );

    const rows = await db
      .select()
      .from(modelPrices)
      .where(eq(modelPrices.model, "seeded-overlap"));

    // Exactly ONE row in force at `now`. That is the whole assertion.
    const inForce = rows.filter(
      (r) => r.effectiveFrom <= now && (r.effectiveTo === null || r.effectiveTo > now),
    );
    expect(inForce).toHaveLength(1);

    // And a price announced for next month stays announced.
    const scheduled = rows.filter((r) => r.effectiveFrom > now);
    expect(scheduled).toHaveLength(1);
    expect(Number(scheduled[0]!.inputPerMTok)).toBe(3);
  });
});

describe("unreadPriceFields decides by UNIT, never by modality", () => {
  const fields = (entry: Record<string, unknown>) =>
    unreadPriceFields({
      "vendor/model": { mode: "chat", litellm_provider: "vendor", ...entry },
    } as never).map((u) => u.field);

  /**
   * The regression this file exists for.
   *
   * The filter used to match the word `audio` anywhere in the name, which took
   * `input_cost_per_audio_token` out on 79 chat models. It is priced per token
   * like every other rate in the catalog, and on gpt-4o-realtime it is $40/M
   * against $5/M for text. Because the report runs AFTER the filter, the
   * exclusion did not just skip the rate, it hid that a rate was being skipped.
   */
  it("reports a per-token rate whatever modality it belongs to", () => {
    expect(fields({ input_cost_per_audio_token: 0.00004 })).toContain("input_cost_per_audio_token");
    expect(fields({ output_cost_per_audio_token: 0.00008 })).toContain(
      "output_cost_per_audio_token",
    );
    expect(fields({ input_cost_per_image_token: 0.000002 })).toContain("input_cost_per_image_token");
    expect(fields({ output_cost_per_video_token: 0.00001 })).toContain("output_cost_per_video_token");
  });

  it("stays quiet about a rate charged in another unit", () => {
    expect(fields({ input_cost_per_second: 0.0001 })).toEqual([]);
    expect(fields({ input_cost_per_image: 0.002 })).toEqual([]);
    expect(fields({ input_cost_per_character: 0.0000002 })).toEqual([]);
    expect(fields({ input_cost_per_request: 0.01 })).toEqual([]);
    expect(fields({ code_interpreter_cost_per_session: 0.03 })).toEqual([]);
    // Audio again, and this one really is another unit.
    expect(fields({ input_cost_per_audio_per_second: 0.0001 })).toEqual([]);
  });

  /**
   * The trap that makes the unit unreadable from the end of the raw name: the
   * long-context threshold is spelled `_above_128k_tokens`, so a per-CHARACTER
   * rate ends in the word tokens. The suffix has to come off before the unit is
   * read, and these two differ only in that.
   */
  it("takes the threshold suffix off before reading the unit", () => {
    expect(fields({ input_cost_per_character_above_128k_tokens: 0.0000004 })).toEqual([]);
    expect(fields({ input_cost_per_image_above_128k_tokens: 0.004 })).toEqual([]);
    expect(fields({ input_cost_per_audio_token_priority: 0.00008 })).toContain(
      "input_cost_per_audio_token_priority",
    );
  });

  it("stays quiet about a rate that is not in dollars", () => {
    // A Databricks Billing Unit is per token and still not comparable to any
    // other number here.
    expect(fields({ input_dbu_cost_per_token: 0.00001 })).toEqual([]);
    expect(fields({ output_dbu_cost_per_token: 0.00002 })).toEqual([]);
  });

  /**
   * The property that must survive every narrowing of the filter above: a field
   * nobody has classified is news. Excluding by unit must never become a list of
   * fields to report, or the next unit invented arrives silently.
   */
  it("reports a unit nobody has seen before", () => {
    expect(fields({ input_cost_per_minute: 0.05 })).toContain("input_cost_per_minute");
    expect(fields({ input_cost_per_widget: 7 })).toContain("input_cost_per_widget");
  });

  it("says nothing about the fields the parser already reads", () => {
    expect(
      fields({
        input_cost_per_token: 0.000003,
        output_cost_per_token: 0.000015,
        cache_read_input_token_cost: 0.0000003,
        cache_creation_input_token_cost: 0.00000375,
        output_cost_per_reasoning_token: 0.00001,
        input_cost_per_token_above_200k_tokens: 0.000006,
      }),
    ).toEqual([]);
  });
});
