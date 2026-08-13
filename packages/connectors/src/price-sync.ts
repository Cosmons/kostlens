import { and, desc, eq, gt, isNull, lte, or } from "drizzle-orm";
import { modelPrices, type Db } from "@kostlens/db";
import { timeoutFetch } from "./timeout-fetch.js";

/**
 * Price-catalog sync: external community sources feeding OUR versioned
 * catalog, never replacing it.
 *
 * Source of truth for the numbers: TWO public lists, merged. The LiteLLM
 * community file is the broad one (and the only one carrying long-context
 * tiers); OpenRouter's own model list is the fast one, and regularly
 * carries a brand-new model days before anyone else.
 * Source of truth for BILLING: still model_prices, where every change lands as
 * a NEW versioned row, never an edit, so history keeps repricing at the
 * rate that was real when the call happened, and ingest never depends on
 * someone else's CDN being up.
 *
 * Nobody approves anything. What guards against a wrong community number
 * is time, not a click: see the settling rule in apps/jobs/price-sync-watch.
 */

export const LITELLM_PRICES_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
export const OPENROUTER_MODELS_URL = "https://openrouter.ai/api/v1/models";

/** Normalized candidate price, USD per MILLION tokens. */
export interface PriceCandidate {
  provider: string;
  model: string;
  inputPerMTok: number;
  outputPerMTok: number;
  cachedInputPerMTok?: number;
  /** Writing into the cache, and the dearer one-hour entry. */
  cacheWritePerMTok?: number;
  cacheWrite1hPerMTok?: number;
  /** USD per 1M reasoning tokens, when the provider prices them apart. */
  reasoningPerMTok?: number;
  longContextThreshold?: number;
  longInputPerMTok?: number;
  longOutputPerMTok?: number;
  /**
   * Reading the cache back inside the long-context band.
   *
   * This used to say the sources do not publish it. They do, on 79 models,
   * under three names by threshold, and it went unread for as long as that
   * sentence sat here unchecked.
   */
  longCachedInputPerMTok?: number;
}

interface LiteLLMEntry {
  mode?: string;
  litellm_provider?: string;
  input_cost_per_token?: number;
  output_cost_per_token?: number;
  cache_read_input_token_cost?: number;
  /**
   * Writing INTO the cache, and the dearer one-hour variant. Both are published
   * per model, on 243 and 124 models respectively, and refreshed daily. Reading
   * them is what turns a hardcoded 1.25 multiplier into the provider's own
   * number for this exact model, and it is the only way to price a one-hour
   * cache entry at all.
   */
  cache_creation_input_token_cost?: number;
  cache_creation_input_token_cost_above_1hr?: number;
  /** Six models bill thinking at a rate of their own, from 0.38x to 3.33x. */
  output_cost_per_reasoning_token?: number;
  /** DeepSeek's name for a cache read. Eight models publish only this one. */
  input_cost_per_token_cache_hit?: number;
  /**
   * Long-context bands are NOT declared one by one: the suffix carries the
   * threshold and there are five of them today, with more coming. See
   * lowestThreshold, which reads the number out of the key.
   */
  [key: string]: unknown;
}

/**
 * litellm_provider → our provider label.
 *
 * An allowlist was the wrong shape: the source carries 72 provider labels
 * and grows, so anything not listed silently became $0. We accept every
 * provider and only NORMALISE the aliases, which is why Z.ai (the source
 * renamed "zhipu" → "zai") stopped costing us the whole GLM family.
 *
 * Gateways keep their OWN label instead of being folded into the vendor
 * they resell, because the bill genuinely differs: gpt-4o-mini is $0.165 on
 * Azure against $0.150 direct, and Bedrock adds ~20% for cross-region
 * inference. Folding them together would bill the wrong number for exactly
 * the customers most able to pay us.
 *
 * The label answers "who charges you", so Claude served by Vertex is
 * google/claude-*: the invoice comes from Google, at Google's rate.
 */
const PROVIDER_RENAME: Record<string, string> = {
  gemini: "google",
  palm: "google",
  azure_ai: "azure",
  bedrock_converse: "bedrock",
  bedrock_mantle: "bedrock",
  amazon_nova: "bedrock",
  cohere_chat: "cohere",
  moonshotai: "moonshot",
  zai: "zhipu",
  zhipuai: "zhipu",
  together_ai: "together",
  fireworks_ai: "fireworks",
  dashscope: "alibaba",
  vercel_ai_gateway: "vercel",
  lambda_ai: "lambda",
};

/**
 * Model families that do not answer in words, and that the SOURCES call "chat".
 *
 * A second net, needed because the first one leaks. Read straight out of the
 * LiteLLM file on 05/08/2026:
 *
 *   fireworks_ai/.../flux-1-dev        mode "chat"
 *   fireworks_ai/.../flux-1-dev-fp8    mode "image_generation"   <- same family
 *   novita/paddlepaddle/paddleocr-vl   mode "chat"
 *   novita/deepseek/deepseek-ocr       mode "chat"
 *   vertex_ai/deepseek-ai/deepseek-ocr-maas   mode "ocr"         <- same model
 *
 * The upstream label is right most of the time and wrong often enough to reach
 * a customer. What it reaches is the Simulator, which offers the catalog as
 * "what this month would have cost elsewhere", sorted cheapest first: an image
 * model priced per token sits at the very top, as the best suggestion on offer.
 *
 * Deliberately a LIST OF KNOWN OFFENDERS and not a pattern like /image|vision/.
 * A broad heuristic would drop `gpt-4o` for reading images, which answers in
 * words and is exactly the kind of model somebody wants compared. Everything
 * here is a family whose entire output is pixels or a transcript.
 */
const NOT_TEXT_OUTPUT =
  /(^|[/-])(flux|paddleocr|stable-diffusion|sdxl|dall-e|whisper|sora|imagen|veo|wan|seedream|recraft)([/-]|$)/i;

/**
 * OCR, which needed its own rule because naming it model by model does not work.
 *
 * `paddleocr` and `deepseek-ocr` were listed above by name, and a sync on
 * 06/08/2026 brought in three more that the list had never heard of:
 *
 *   allenai/olmOCR-7B-0725-FP8                    mode "chat"
 *   accounts/fireworks/models/firesearch-ocr-v6   mode "chat"
 *   accounts/fireworks/models/rolm-ocr            mode "chat"
 *
 * A list of names cannot win against a family that gains members faster than
 * anybody reads the diff, and every one of them lands in the Simulator as a
 * cheap alternative to a chat model.
 *
 * Two patterns, for the two spellings that CAN be generalised. The first takes
 * `ocr` as a whole word between separators (`rolm-ocr`, `firesearch-ocr-v6`,
 * `deepseek-ocr`), which is safe case insensitively because both sides have to
 * be a separator or the end of the string. The second takes it glued in
 * capitals to a name, `olmOCR`.
 *
 * The third spelling, glued in LOWERCASE, is deliberately NOT generalised and
 * `paddleocr` stays named by hand above. Matching lowercase `ocr` mid-word
 * eats real words: "micr-ocr-edit", "dem-ocr-acy". There is a test for exactly
 * that, because the tempting simplification here silently deletes chat models
 * from the catalog, and a missing alternative in the Simulator looks like
 * nothing at all.
 */
const IS_OCR = /(^|[/\-_.])ocr([/\-_.]|$)/i;
const IS_OCR_GLUED = /[a-z0-9]OCR([/\-_.]|$)/;

/** True for anything whose output is pixels or a transcript, not an answer. */
function answersInWords(id: string): boolean {
  return !NOT_TEXT_OUTPUT.test(id) && !IS_OCR.test(id) && !IS_OCR_GLUED.test(id);
}

/** Not a public API billing surface, so a price here would be meaningless. */
const NOT_BILLABLE = new Set([
  "ollama", // runs on your own hardware
  "github_copilot", // seat licence, not per token
]);

/**
 * The long-context threshold a model publishes, READ OFF THE KEY NAME.
 *
 * This used to be a hand-written chain: 128k, then 200k, then 272k. Every one
 * of those was added the day somebody noticed a model using it, which means
 * the list was always one provider behind. On 06/08/2026 the source already
 * carried two the chain had never heard of, 256k and 512k, one model each, and
 * a customer on either was billed the short rate for their whole long call.
 *
 * A threshold nobody has invented yet now costs nothing: the day a provider
 * ships 300k, the sync reads it without anyone touching this file.
 *
 * The LOWEST one wins when a model publishes several, because that is the
 * first point its price moves; taking the highest bills the band between them
 * at the short rate.
 */
const LONG_BAND = /^input_cost_per_token_above_(\d+)k_tokens$/;

function lowestThreshold(entry: LiteLLMEntry): number | undefined {
  let lowest: number | undefined;
  for (const [key, value] of Object.entries(entry)) {
    if (typeof value !== "number") continue;
    const match = LONG_BAND.exec(key);
    if (!match) continue;
    const k = Number(match[1]) * 1000;
    if (lowest === undefined || k < lowest) lowest = k;
  }
  return lowest;
}

/**
 * The rate for one bucket at a given threshold, by rebuilding the key.
 *
 * The three buckets are spelled differently upstream (`input_cost_per_token`,
 * `output_cost_per_token`, `cache_read_input_token_cost`), so the suffix
 * cannot simply be appended to one prefix.
 */
function rateAt(
  entry: LiteLLMEntry,
  bucket: "input" | "output" | "cache_read",
  threshold: number,
): number | undefined {
  const suffix = `_above_${threshold / 1000}k_tokens`;
  const key =
    bucket === "cache_read"
      ? `cache_read_input_token_cost${suffix}`
      : `${bucket}_cost_per_token${suffix}`;
  const value = (entry as Record<string, unknown>)[key];
  return typeof value === "number" ? value : undefined;
}

function normalizeProvider(raw: string | undefined): string | null {
  if (!raw) return null;
  if (NOT_BILLABLE.has(raw)) return null;
  // vertex_ai, vertex_ai-anthropic_models, vertex_ai-mistral_models...
  if (raw.startsWith("vertex_ai")) return "google";
  return PROVIDER_RENAME[raw] ?? raw;
}

const PER_MTOK = 1_000_000;
const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

/**
 * Billing surface preference, used ONLY to settle a key that two different
 * source labels claim at different rates. Lower wins.
 *
 * This is not a coin flip dressed up as a rule. Each line answers "what
 * does the bare name mean to a customer who reports this provider":
 *
 * - `azure_ai` over `azure`: the Azure OpenAI catalogue is OpenAI models
 *   only, so any model BOTH labels carry is really an AI Foundry
 *   deployment, and Foundry's rate is the one being paid.
 * - `gemini` over `vertex_ai`: unqualified "google" is the Gemini
 *   Developer API. A Vertex customer whose rate differs sets an override.
 * - `bedrock_converse` first: Converse is the current unified on-demand
 *   API, and its unprefixed keys are the standard on-demand rates.
 *   `bedrock_mantle` is a separate serving stack and goes last.
 *
 * Everything else defaults to 0 because nothing competes with it.
 */
const SURFACE_RANK: Record<string, number> = {
  gemini: 0,
  azure_ai: 0,
  azure: 1,
  bedrock_converse: 0,
  bedrock: 1,
  bedrock_mantle: 2,
};

function surfaceRank(sourceLabel: string): number {
  if (sourceLabel.startsWith("vertex_ai")) return 1;
  return SURFACE_RANK[sourceLabel] ?? 0;
}

/** A candidate plus the source's own provider label, for the tie-break. */
type Ranked = PriceCandidate & { rank: number };

/**
 * Ambiguity guard.
 *
 * The same (provider, model) key can appear more than once in a source.
 * The old behaviour kept the FIRST entry and dropped the rest silently,
 * which picks a price by luck: measured against the real files that was a
 * 1.5x error on gemini-2.0-flash-001, 1.1x across 26 Azure models and 1.2x
 * across 19 Bedrock ones.
 *
 * Almost every collision turned out to be OUR fault, not the source's: the
 * region lived in the key (`bedrock/us-gov-west-1/...`, `azure/eu/gpt-5.6`)
 * and we threw it away, mashing two genuinely different products into one
 * name. Keeping the region took 47 collisions down to 4, and the last 4 are
 * settled by SURFACE_RANK above.
 *
 * What survives is a true tie: one surface publishing two rates for one
 * key. There is nothing to decide there, so the model is dropped and
 * reported. A missing price is honest: ingest flags it, the dashboard says
 * out loud that the total is understated, and the customer can set the rate
 * they actually pay. A price chosen by luck is a lie that looks like a
 * number.
 *
 * Entries that agree collapse quietly: that is the same price listed under
 * two aliases.
 */
export interface AmbiguousModel {
  provider: string;
  model: string;
  /** Distinct rates the source published for this same key. */
  options: { inputPerMTok: number; outputPerMTok: number }[];
}

/**
 * Plausibility ceiling for a rate from a public source, in dollars per million
 * tokens.
 *
 * Not a theoretical scruple: on 28 July 2026 the production catalog had 14 rows
 * like this, almost all from one provider. `wandb/deepseek-ai/DeepSeek-R1-0528`
 * sat at $135,000 input and $540,000 output, when the model's real price is
 * around $0.14. The source published a PER-TOKEN price where everyone else
 * publishes per million, and the error came in whole.
 *
 * The damage is not the screen: it is `findPriceAt`, the source of truth for
 * what we charge. A 100k-token call on that model would become $13,500 on the
 * customer's bill. And the automatic path ("any published price beats zero")
 * exists precisely for a NEW model, which never had a previous price to compare
 * against, so the 25% rule catches nothing here.
 *
 * $1,000 is a generous ceiling: the most expensive model that genuinely exists
 * today is `o1-pro` at $150. Rejecting beats holding for review, because a model
 * with no price is VISIBLE (`priceUnknown`, with the warning on screen and the
 * customer entering their own rate), while a wrong price goes out silently on an
 * invoice.
 */
export const IMPLAUSIBLE_PER_MTOK = 1_000;

function collapse(rows: Ranked[]): {
  candidates: PriceCandidate[];
  ambiguous: AmbiguousModel[];
  rejected: PriceCandidate[];
} {
  const rejectedByKey = new Map<string, PriceCandidate>();
  rows = rows.filter((row) => {
    if (row.inputPerMTok <= IMPLAUSIBLE_PER_MTOK && row.outputPerMTok <= IMPLAUSIBLE_PER_MTOK) {
      return true;
    }
    rejectedByKey.set(`${row.provider}/${row.model}`, strip(row));
    return false;
  });

  const byKey = new Map<string, Ranked[]>();
  for (const row of rows) {
    const key = `${row.provider}/${row.model}`;
    const bucket = byKey.get(key);
    if (bucket) bucket.push(row);
    else byKey.set(key, [row]);
  }

  const candidates: PriceCandidate[] = [];
  const ambiguous: AmbiguousModel[] = [];
  for (const bucket of byKey.values()) {
    const distinct = new Map<string, Ranked>();
    for (const row of bucket) {
      distinct.set(`${row.inputPerMTok}|${row.outputPerMTok}`, row);
    }
    if (distinct.size === 1) {
      candidates.push(strip(bucket[0]!));
      continue;
    }

    const options = [...distinct.values()];
    const best = Math.min(...options.map((o) => o.rank));
    const winners = options.filter((o) => o.rank === best);
    if (winners.length === 1) {
      candidates.push(strip(winners[0]!));
      continue;
    }

    const first = bucket[0]!;
    ambiguous.push({
      provider: first.provider,
      model: first.model,
      options: options.map((r) => ({
        inputPerMTok: r.inputPerMTok,
        outputPerMTok: r.outputPerMTok,
      })),
    });
  }
  return { candidates, ambiguous, rejected: [...rejectedByKey.values()] };
}

function strip({ rank: _rank, ...candidate }: Ranked): PriceCandidate {
  return candidate;
}

export interface PriceFetchResult {
  candidates: PriceCandidate[];
  /** Models the source contradicts itself about, never guessed at. */
  ambiguous: AmbiguousModel[];
  /** Rates too large to be a per-million-token price. See IMPLAUSIBLE_PER_MTOK. */
  rejected: PriceCandidate[];
}

/** Fetches and normalizes the LiteLLM price file. */
export async function fetchLiteLLMPrices(
  fetchFn: typeof fetch = timeoutFetch(),
  url: string = LITELLM_PRICES_URL,
): Promise<PriceFetchResult> {
  return collapse((await liteLLMRows(fetchFn, url)).rows);
}

/**
 * The rows before collapse(), so the two sources can be merged and settled
 * TOGETHER. Collapsing each source on its own would hide a key that both
 * publish at different rates.
 */
async function liteLLMRows(
  fetchFn: typeof fetch,
  url: string,
): Promise<{ rows: Ranked[]; unread: UnreadField[] }> {
  const res = await fetchFn(url);
  if (!res.ok) throw new Error(`litellm price fetch failed: HTTP ${res.status}`);
  const raw = (await res.json()) as Record<string, LiteLLMEntry>;

  const candidates: Ranked[] = [];
  for (const [key, entry] of Object.entries(raw)) {
    if (entry?.mode !== "chat") continue;
    // The source calls flux-1-dev and paddleocr-vl "chat". See NOT_TEXT_OUTPUT.
    if (!answersInWords(key)) continue;
    const provider = normalizeProvider(entry.litellm_provider);
    if (!provider) continue;
    const input = entry.input_cost_per_token;
    const output = entry.output_cost_per_token;
    if (typeof input !== "number" || typeof output !== "number" || input <= 0 || output <= 0) {
      continue;
    }

    // Keys are "<vendor>/<model>", "<vendor>/<region>/<model>" or plain.
    // Drop the FIRST segment only: the vendor, which we already carry as
    // `provider`. Everything after it is part of the product's identity.
    //
    // Taking the LAST segment instead (what this used to do) deleted the
    // region, and that single line was the cause of 43 of the 47 price
    // collisions: azure/eu/gpt-5.6 costs 10% more than azure/gpt-5.6 and is
    // not the same thing, bedrock/us-gov-west-1 costs 20% more, and mashing
    // them together meant BOTH ended up unpriced. Keeping the region prices
    // the base model correctly and adds ~200 regional variants besides.
    const model = key.includes("/") ? key.slice(key.indexOf("/") + 1) : key;

    /**
     * The long-context tier, at whichever threshold this model uses.
     *
     * 272k was MISSING until 06/08/2026, and it is not an exotic case: it is
     * where GPT-5.4 and GPT-5.5 change rate, on OpenAI and on Azure, 32 keys
     * in all. Reading only 200k and 128k priced every long call on the current
     * flagship at the short rate.
     *
     * Order matters. A model that publishes more than one threshold is read at
     * the LOWEST one it has, because that is the first point its price moves;
     * starting from the highest would bill the band between them wrong.
     */
    const threshold = lowestThreshold(entry);
    const longIn = threshold && rateAt(entry, "input", threshold);
    const longOut = threshold && rateAt(entry, "output", threshold);
    /**
     * Reading the cache back inside the long-context band, which has its own
     * rate on 79 models.
     *
     * The column for it has existed all along, with a comment saying the
     * sources do not publish this. They do, under three names by threshold.
     * Same defect as the cache-write rate: a number published the whole time
     * and nothing here going to fetch it.
     */
    const longCached = threshold && rateAt(entry, "cache_read", threshold);

    candidates.push({
      provider,
      model,
      rank: surfaceRank(entry.litellm_provider ?? ""),
      inputPerMTok: round6(input * PER_MTOK),
      outputPerMTok: round6(output * PER_MTOK),
      cachedInputPerMTok:
        typeof entry.cache_read_input_token_cost === "number"
          ? round6(entry.cache_read_input_token_cost * PER_MTOK)
          : // DeepSeek names the same thing `input_cost_per_token_cache_hit`,
            // and eight of its models publish only that. Without this fallback
            // their cache reads were billed at the full input rate, which for
            // DeepSeek is a tenth of the truth in the wrong direction.
            typeof entry.input_cost_per_token_cache_hit === "number"
            ? round6(entry.input_cost_per_token_cache_hit * PER_MTOK)
            : undefined,
      cacheWritePerMTok:
        typeof entry.cache_creation_input_token_cost === "number"
          ? round6(entry.cache_creation_input_token_cost * PER_MTOK)
          : undefined,
      cacheWrite1hPerMTok:
        typeof entry.cache_creation_input_token_cost_above_1hr === "number"
          ? round6(entry.cache_creation_input_token_cost_above_1hr * PER_MTOK)
          : undefined,
      reasoningPerMTok:
        typeof entry.output_cost_per_reasoning_token === "number"
          ? round6(entry.output_cost_per_reasoning_token * PER_MTOK)
          : undefined,
      longContextThreshold: threshold,
      longInputPerMTok: typeof longIn === "number" ? round6(longIn * PER_MTOK) : undefined,
      longOutputPerMTok: typeof longOut === "number" ? round6(longOut * PER_MTOK) : undefined,
      longCachedInputPerMTok:
        typeof longCached === "number" ? round6(longCached * PER_MTOK) : undefined,
    });
  }
  // Scanned on the way past, so the daily sync can answer "is the feed
  // carrying a rate nothing here reads" without anybody remembering to ask.
  return { rows: candidates, unread: unreadPriceFields(raw) };
}

interface OpenRouterModel {
  id?: string; // "deepseek/deepseek-chat"
  pricing?: { prompt?: string; completion?: string; input_cache_read?: string };
  /**
   * What the model reads and writes. Two spellings live here at once: the
   * arrays are current, `modality` is the older "text+image->text" string.
   */
  architecture?: { modality?: string; output_modalities?: string[] };
}

/**
 * True when this model answers with TEXT, or when the source did not say.
 *
 * The LiteLLM half of the catalog has always dropped anything that is not
 * `mode: "chat"`. The OpenRouter half never did, so image and OCR models were
 * being priced per token and then offered as cheaper alternatives on the
 * Simulator. Sorted cheapest first, the top suggestion for replacing a chat
 * model was `flux-1-dev-controlnet-union` at $0.00000070. It is not an
 * alternative to anything: it does not answer in words.
 *
 * ABSENT means keep. The catalog is fed by somebody else's JSON, and the whole
 * parser is written to survive that JSON changing shape. Dropping every model
 * the day a field gets renamed would silently shrink the catalog to nothing,
 * which is a far worse failure than a stray OCR entry.
 */
function answersInText(entry: OpenRouterModel): boolean {
  const outputs = entry.architecture?.output_modalities;
  if (Array.isArray(outputs) && outputs.length > 0) return outputs.includes("text");

  const modality = entry.architecture?.modality;
  if (typeof modality === "string" && modality.includes("->")) {
    return modality.split("->")[1]!.split("+").includes("text");
  }
  return true;
}

/**
 * Fetches and normalizes OpenRouter's public model list (USD per token).
 *
 * Everything here is labelled `openrouter`, keeping the vendor inside the
 * model name (`openrouter/moonshotai/kimi-k3`). These ARE OpenRouter's
 * rates, not the vendor's: Kimi K2.5 is $0.57/M through OpenRouter and
 * $0.60/M direct from Moonshot. Relabelling them as `moonshot` would
 * invent a direct price we do not have, for the one customer who is not
 * paying it. Same rule as Azure and Bedrock: the label answers "who
 * charges you".
 */
/**
 * Price fields we know about: the ones we read, and the ones we deliberately
 * do not. Anything outside this set is news.
 */
const READ_FIELDS = new Set([
  "input_cost_per_token",
  "output_cost_per_token",
  "cache_read_input_token_cost",
  "input_cost_per_token_cache_hit",
  "cache_creation_input_token_cost",
  "cache_creation_input_token_cost_above_1hr",
  "output_cost_per_reasoning_token",
]);

/** The long-context and service-tier suffixes, both read generically. */
const KNOWN_SUFFIX = /_above_\d+k_tokens|_priority$|_flex$|_batches$/;

/**
 * Priced in a unit this catalog does not carry: per image, per second, per
 * character, per request, per session. Each would need its own column, its own
 * rate in the pricing engine and its own place on a screen.
 *
 * The unit is at the END of the name, and it has to be read with the suffix
 * stripped off first. The long-context threshold is spelled
 * `_above_128k_tokens`, so `input_cost_per_character_above_128k_tokens` ends in
 * the word tokens and is charged per character.
 */
const OTHER_UNIT = /_per_(second|request|image|character|session)$/;

/**
 * Priced in something that is not a US dollar. A Databricks Billing Unit is
 * per token and still not comparable to any other number in this catalog.
 */
const NOT_USD = /dbu/i;

/**
 * MODALITY is deliberately NOT a reason to hide a rate, and it used to be.
 *
 * This test matched `audio`, `image` and `video` anywhere in the name, so
 * `input_cost_per_audio_token` never reached the report below, on 79 chat
 * models. That rate is per token like every other rate here, and on a realtime
 * model it runs up to 20x the text rate for the tokens that make up most of
 * the bill: gpt-4o-realtime charges $5/M for text and $40/M for audio.
 *
 * What made it expensive is WHERE the filter sits. The report runs after it,
 * so the exclusion did not merely skip a rate, it hid the fact that a rate was
 * being skipped. A blind spot shaped exactly like the filter that made it.
 *
 * Found on 10/08/2026 by someone on Reddit saying audio dominated his bill,
 * not by anything in here.
 */
function outOfScope(field: string): boolean {
  const base = field.replace(KNOWN_SUFFIX, "");
  return NOT_USD.test(base) || OTHER_UNIT.test(base);
}

/**
 * Price fields the source publishes that nothing here reads.
 *
 * This function exists because of how the worst bugs of 06/08/2026 were found:
 * by hand, listing every price key the feed carries and diffing it against
 * every key the parser touches. That took ten minutes and found three rates we
 * had been ignoring for months, one of them the band where the current OpenAI
 * flagship changes price.
 *
 * A discovery that depends on somebody thinking to run that diff is not a
 * safeguard, it is luck. So the sync runs it every day and says what it found.
 *
 * It reports rather than reads: a new field needs a column, a rate in the
 * pricing engine and a decision about what it even means. What it must not do
 * is stay invisible until the next person happens to look.
 */
export interface UnreadField {
  field: string;
  models: number;
}

export function unreadPriceFields(raw: Record<string, LiteLLMEntry>): UnreadField[] {
  const counts = new Map<string, number>();
  for (const entry of Object.values(raw)) {
    if (entry?.mode !== "chat") continue;
    for (const [key, value] of Object.entries(entry)) {
      if (typeof value !== "number") continue;
      if (!/cost|price/i.test(key)) continue;
      if (READ_FIELDS.has(key) || outOfScope(key)) continue;
      // A suffix we already parse generically: the base name is what matters,
      // and reporting every threshold separately would bury the real news.
      if (KNOWN_SUFFIX.test(key) && READ_FIELDS.has(key.replace(KNOWN_SUFFIX, ""))) continue;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .map(([field, models]) => ({ field, models }))
    .sort((a, b) => b.models - a.models);
}

export async function fetchOpenRouterPrices(
  fetchFn: typeof fetch = timeoutFetch(),
  url: string = OPENROUTER_MODELS_URL,
): Promise<PriceFetchResult> {
  return collapse(await openRouterRows(fetchFn, url));
}

async function openRouterRows(fetchFn: typeof fetch, url: string): Promise<Ranked[]> {
  const res = await fetchFn(url);
  if (!res.ok) throw new Error(`openrouter price fetch failed: HTTP ${res.status}`);
  const raw = (await res.json()) as { data?: OpenRouterModel[] };

  const candidates: Ranked[] = [];
  for (const entry of raw.data ?? []) {
    const id = entry.id ?? "";
    const slash = id.indexOf("/");
    if (slash <= 0) continue;
    // "~vendor/model" marks a moving alias on OpenRouter, not a model you
    // can pin an invoice to.
    if (id.startsWith("~")) continue;
    if (NOT_BILLABLE.has(id.slice(0, slash))) continue;
    // Mirrors the `mode: "chat"` filter the LiteLLM half already applies.
    if (!answersInText(entry) || !answersInWords(id)) continue;

    const input = Number(entry.pricing?.prompt);
    const output = Number(entry.pricing?.completion);
    if (!Number.isFinite(input) || !Number.isFinite(output) || input <= 0 || output <= 0) {
      continue; // free/variant listings carry "0" - not billing truth
    }

    const cached = Number(entry.pricing?.input_cache_read);
    candidates.push({
      provider: "openrouter",
      model: id,
      // Beats LiteLLM's own openrouter/* mirror of the same rows: this is
      // the gateway publishing its own price list, and it moves first.
      rank: -1,
      inputPerMTok: round6(input * PER_MTOK),
      outputPerMTok: round6(output * PER_MTOK),
      cachedInputPerMTok:
        Number.isFinite(cached) && cached > 0 ? round6(cached * PER_MTOK) : undefined,
    });
  }
  return candidates;
}

/**
 * Both sources, merged, and not a failover.
 *
 * It used to be "LiteLLM, and OpenRouter only if LiteLLM is down", which
 * meant anything OpenRouter lists FIRST never entered the catalog at all.
 * Measured against the live files that was 116 models, including Kimi K3,
 * the GPT-5.6 *-pro variants and Opus 4.8 fast: exactly the brand-new
 * models someone is most likely to be trying this week, and every call to
 * them was landing at $0.
 *
 * The two never fight over a key, because OpenRouter rows carry their own
 * provider label. Where they do meet (LiteLLM mirrors openrouter/* keys)
 * the gateway's own list wins on rank.
 *
 * One source failing is survivable; both failing propagates.
 */
export async function fetchPriceCandidates(
  fetchFn: typeof fetch = timeoutFetch(),
  urls: { litellm?: string; openrouter?: string } = {},
): Promise<{ source: string; unread: UnreadField[] } & PriceFetchResult> {
  const [litellm, openrouter] = await Promise.allSettled([
    liteLLMRows(fetchFn, urls.litellm ?? LITELLM_PRICES_URL),
    openRouterRows(fetchFn, urls.openrouter ?? OPENROUTER_MODELS_URL),
  ]);

  if (litellm.status === "rejected" && openrouter.status === "rejected") {
    throw litellm.reason instanceof Error
      ? litellm.reason
      : new Error("price fetch failed on every source");
  }

  const rows: Ranked[] = [];
  const used: string[] = [];
  let unread: UnreadField[] = [];
  if (litellm.status === "fulfilled") {
    rows.push(...litellm.value.rows);
    unread = litellm.value.unread;
    used.push("litellm");
  }
  if (openrouter.status === "fulfilled") {
    rows.push(...openrouter.value);
    used.push("openrouter");
  }
  return { source: used.join("+"), unread, ...collapse(rows) };
}

export interface CatalogDiff {
  /** Models we don't have at all (and that no catalog alias covers). */
  added: PriceCandidate[];
  /** Models whose current effective rates differ from the source. */
  changed: {
    candidate: PriceCandidate;
    current: { inputPerMTok: number; outputPerMTok: number; cachedInputPerMTok?: number };
  }[];
  unchanged: number;
}

/** Compares candidates against the currently effective catalog rows. */
export async function diffCatalog(
  db: Db,
  candidates: PriceCandidate[],
  now: Date = new Date(),
): Promise<CatalogDiff> {
  const effective = await db
    .select()
    .from(modelPrices)
    .where(
      and(
        // Same reason as applyPriceCandidate: a project's own rate is not
        // the catalog, and must not be read as "what we currently charge".
        isNull(modelPrices.projectId),
        lte(modelPrices.effectiveFrom, now),
        or(isNull(modelPrices.effectiveTo), gt(modelPrices.effectiveTo, now)),
      ),
    )
    .orderBy(desc(modelPrices.effectiveFrom));

  const current = new Map<string, (typeof effective)[number]>();
  for (const row of effective) {
    const key = `${row.provider}/${row.model}`;
    if (!current.has(key)) current.set(key, row); // newest effectiveFrom wins
  }

  const diff: CatalogDiff = { added: [], changed: [], unchanged: 0 };
  for (const candidate of candidates) {
    const exact = current.get(`${candidate.provider}/${candidate.model}`);
    if (!exact) {
      // Dated ids the alias matcher already prices (claude-sonnet-5-2026...)
      // are noise, not news, so skip them.
      const aliased = [...current.values()].some(
        (row) =>
          row.provider === candidate.provider &&
          candidate.model.startsWith(`${row.model}-`),
      );
      if (!aliased) diff.added.push(candidate);
      continue;
    }

    const currentRates = {
      inputPerMTok: Number(exact.inputPerMTok),
      outputPerMTok: Number(exact.outputPerMTok),
      cachedInputPerMTok:
        exact.cachedInputPerMTok === null ? undefined : Number(exact.cachedInputPerMTok),
      cacheWritePerMTok:
        exact.cacheWritePerMTok === null ? undefined : Number(exact.cacheWritePerMTok),
      cacheWrite1hPerMTok:
        exact.cacheWrite1hPerMTok === null ? undefined : Number(exact.cacheWrite1hPerMTok),
      reasoningPerMTok:
        exact.reasoningPerMTok === null ? undefined : Number(exact.reasoningPerMTok),
      longContextThreshold:
        exact.longContextThreshold === null ? undefined : Number(exact.longContextThreshold),
      longInputPerMTok:
        exact.longInputPerMTok === null ? undefined : Number(exact.longInputPerMTok),
      longOutputPerMTok:
        exact.longOutputPerMTok === null ? undefined : Number(exact.longOutputPerMTok),
      longCachedInputPerMTok:
        exact.longCachedInputPerMTok === null ? undefined : Number(exact.longCachedInputPerMTok),
    };
    /**
     * A rate the source publishes and we do not hold, or hold differently.
     *
     * `undefined` on the candidate never counts: a source that stopped
     * publishing a number must not wipe the one we already have, which is the
     * same rule the cached-input comparison has always followed.
     */
    const moved = (mine: number | undefined, theirs: number | undefined) =>
      theirs !== undefined && mine !== theirs;

    /**
     * The CACHE-WRITE rates are on this list, and their absence was a bug that
     * could not correct itself.
     *
     * The comparison only looked at input, output and cache reads. A model
     * seeded before the source published a cache-write price therefore stayed
     * "unchanged" forever: its input had not moved, so no new row was ever
     * written, so the rate never arrived. claude-haiku-4-5 sat like that from
     * the seed on 01/01/2026 while LiteLLM had published $1.25/M all along.
     *
     * It matters because that is the rate that decides money for anybody using
     * prompt caching. Without it the cost falls back to a multiplier, which is
     * the right shape and the wrong precision, permanently.
     */
    const differs =
      currentRates.inputPerMTok !== candidate.inputPerMTok ||
      currentRates.outputPerMTok !== candidate.outputPerMTok ||
      moved(currentRates.cachedInputPerMTok, candidate.cachedInputPerMTok) ||
      moved(currentRates.cacheWritePerMTok, candidate.cacheWritePerMTok) ||
      moved(currentRates.cacheWrite1hPerMTok, candidate.cacheWrite1hPerMTok) ||
      moved(currentRates.reasoningPerMTok, candidate.reasoningPerMTok) ||
      // The long-context band, added on the same day and for the same reason
      // the cache rates were: teaching the reader a new field is only half the
      // job, because a model whose ordinary rates have not moved is judged
      // "unchanged" and never gets the new one written. That is how the 272k
      // band stayed at zero rows through a sync that had just learned it.
      moved(currentRates.longContextThreshold, candidate.longContextThreshold) ||
      moved(currentRates.longInputPerMTok, candidate.longInputPerMTok) ||
      moved(currentRates.longOutputPerMTok, candidate.longOutputPerMTok) ||
      moved(currentRates.longCachedInputPerMTok, candidate.longCachedInputPerMTok);
    if (differs) diff.changed.push({ candidate, current: currentRates });
    else diff.unchanged += 1;
  }
  return diff;
}

/**
 * The first rate we learn applies from the beginning of time.
 *
 * A model that was never in the catalog has no history of ours to preserve.
 * Dating the first rate at "now" leaves every earlier event unpriced, worth $0,
 * and the connectors import 30 to 45 days backwards, so the customer connects
 * their key and sees a whole month at zero. That is exactly what happened: the
 * entire catalog landed at once, and all 2,252 models were born with the date
 * of the load.
 *
 * Only CHANGES are dated at "now", and that is what preserves the past: a price
 * that went up today must not reprice last month's bill.
 */
const FIRST_KNOWN = new Date("2020-01-01T00:00:00Z");

/**
 * Applies ONE approved candidate the catalog way: closes the currently
 * open row (effectiveTo = now) and inserts a new one starting now.
 * Never edits history: repricing the past stays possible and auditable.
 */
export async function applyPriceCandidate(
  db: Db,
  candidate: PriceCandidate,
  now: Date = new Date(),
): Promise<void> {
  // One transaction: closing the open row without inserting the new one
  // would leave the model with NO effective price, and every call for it
  // would be stored as priceUnknown at $0 until someone noticed.
  await db.transaction(async (tx) => {
    // Any catalog row for this model, open or already closed. The "open" row
    // below cannot answer this: a model whose price was closed out has history
    // and must not be backdated.
    const [everSeen] = await tx
      .select({ id: modelPrices.id })
      .from(modelPrices)
      .where(
        and(
          isNull(modelPrices.projectId),
          eq(modelPrices.provider, candidate.provider),
          eq(modelPrices.model, candidate.model),
        ),
      )
      .limit(1);

    const [current] = await tx
      .select({
        longCachedInputPerMTok: modelPrices.longCachedInputPerMTok,
        longContextThreshold: modelPrices.longContextThreshold,
      })
      .from(modelPrices)
      .where(
        and(
          // Catalog rows ONLY. Without this the daily sync would close a
          // customer's negotiated rate as if it were its own, and silently
          // rebill them at list price.
          isNull(modelPrices.projectId),
          eq(modelPrices.provider, candidate.provider),
          eq(modelPrices.model, candidate.model),
          lte(modelPrices.effectiveFrom, now),
          isNull(modelPrices.effectiveTo),
        ),
      )
      .limit(1);

    await tx
      .update(modelPrices)
      .set({ effectiveTo: now })
      .where(
        and(
          // Catalog rows ONLY. Without this the daily sync would close a
          // customer's negotiated rate as if it were its own, and silently
          // rebill them at list price.
          isNull(modelPrices.projectId),
          eq(modelPrices.provider, candidate.provider),
          eq(modelPrices.model, candidate.model),
          lte(modelPrices.effectiveFrom, now),
          /**
           * In force NOW, which is not the same as open-ended.
           *
           * This used to be `effectiveTo IS NULL`, and the seeded catalog
           * carries rows that are neither: Claude Sonnet 5 is seeded as intro
           * pricing ENDING 2026-09-01, with the standard rate scheduled to
           * start that same day. The old clause matched neither of them, so the
           * sync left the intro row alone and inserted a second open row beside
           * it. Two rows in force for one model and one day.
           *
           * `findPriceAt` orders by effectiveFrom and survives it, which is why
           * nobody noticed for weeks. The model PAGE does not: it lists the
           * catalog, so the duplicate came out as two provider lines for
           * anthropic, one of them showing dashes where the other had rates.
           *
           * A scheduled FUTURE row is untouched, because `effectiveFrom <= now`
           * above already excludes it. A price announced for next month stays
           * announced.
           */
          or(isNull(modelPrices.effectiveTo), gt(modelPrices.effectiveTo, now)),
        ),
      );

    const longThreshold = candidate.longContextThreshold ?? current?.longContextThreshold ?? null;
    // The sources publish this for 79 models and for nobody else, so the
    // carry-forward stays: on a model with no published figure, dropping the
    // one we hold falls back to the full long input rate, a 4x overcharge on
    // cached long calls. Absent upstream means "keep what we have", never
    // "erase it" - the same rule the diff above follows.
    const longCached =
      candidate.longCachedInputPerMTok === undefined
        ? (current?.longCachedInputPerMTok ?? null)
        : candidate.longCachedInputPerMTok.toFixed(6);

    await tx.insert(modelPrices).values({
      provider: candidate.provider,
      model: candidate.model,
      inputPerMTok: candidate.inputPerMTok.toFixed(6),
      outputPerMTok: candidate.outputPerMTok.toFixed(6),
      cachedInputPerMTok:
        candidate.cachedInputPerMTok === undefined
          ? null
          : candidate.cachedInputPerMTok.toFixed(6),
      cacheWritePerMTok:
        candidate.cacheWritePerMTok === undefined ? null : candidate.cacheWritePerMTok.toFixed(6),
      cacheWrite1hPerMTok:
        candidate.cacheWrite1hPerMTok === undefined
          ? null
          : candidate.cacheWrite1hPerMTok.toFixed(6),
      reasoningPerMTok:
        candidate.reasoningPerMTok === undefined ? null : candidate.reasoningPerMTok.toFixed(6),
      longContextThreshold: longThreshold,
      longInputPerMTok:
        candidate.longInputPerMTok === undefined ? null : candidate.longInputPerMTok.toFixed(6),
      longOutputPerMTok:
        candidate.longOutputPerMTok === undefined ? null : candidate.longOutputPerMTok.toFixed(6),
      longCachedInputPerMTok: longThreshold === null ? null : longCached,
      effectiveFrom: everSeen ? now : FIRST_KNOWN,
    });
  });
}
