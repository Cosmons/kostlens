/**
 * The curated price catalog, in USD per 1M tokens.
 *
 * This is the seed and the canonical set: the models we vouch for by hand,
 * each carrying its source. The live catalog in Postgres grows far beyond
 * it (the daily sync pulls ~1800 from the community sources), but these are
 * the ones we publish and stand behind.
 *
 * It lives in `shared`, with no database dependency, so the marketing site
 * can render the same numbers we bill with instead of keeping a second
 * hand-maintained copy that silently rots.
 *
 * RULES OF THE CATALOG:
 * 1. Never trust memory: every entry carries its source.
 * 2. Price changes are NEW rows with effectiveFrom/effectiveTo, never edits
 *    (history must reprice correctly).
 * 3. Unknown model ids fall into priceUnknown at ingest and are backfilled
 *    the moment a price lands. Dated ids (gpt-5.4-2026-01-15) resolve via
 *    the alias fallback in findPriceAt, so they need no entry of their own.
 */

export interface CatalogEntry {
  provider: string;
  model: string;
  inputPerMTok: string;
  outputPerMTok: string;
  cachedInputPerMTok?: string;
  /**
   * How many tokens this model makes of the SAME text, relative to 1.0.
   *
   * Claude 4.7 and later use a newer tokenizer that emits about 30% more
   * tokens for identical input. It changes no price, but it wrecks any
   * comparison BETWEEN models: repricing a Sonnet 4.6 month onto Opus 5 at
   * face value answers "what if the same tokens cost Opus prices", when the
   * question asked was "what if I had used Opus". Those differ by 30% on
   * input, always in the direction that makes the switch look cheaper than
   * it is. Only the simulator reads this; billing never does, because the
   * provider already counted the tokens it charged for.
   */
  tokenizerRatio?: number;
  /** Long-context tier: whole call billed at long rates above the threshold. */
  longContextThreshold?: number;
  longInputPerMTok?: string;
  longOutputPerMTok?: string;
  longCachedInputPerMTok?: string;
  effectiveFrom: string; // ISO datetime
  effectiveTo?: string;
  source: string;
}

const OPENAI = "https://developers.openai.com/api/docs/pricing (checked 2026-07-15)";
const ANTHROPIC = "https://platform.claude.com/docs/en/about-claude/pricing (checked 2026-07-15)";
const GOOGLE = "https://ai.google.dev/gemini-api/docs/pricing (checked 2026-07-15)";
const EPOCH = "2026-01-01T00:00:00Z"; // safe backstop for models older than our launch

// Cached-input notes: OpenAI/Anthropic advertise ~90% off for cache reads →
// entries without an explicitly published cached rate use 10% of input,
// flagged "derived" in the source.
export const PRICE_CATALOG: CatalogEntry[] = [
  // ---------- OpenAI ----------
  { provider: "openai", model: "gpt-5.6-sol", inputPerMTok: "5.00", outputPerMTok: "30.00", cachedInputPerMTok: "0.50", effectiveFrom: "2026-07-09T00:00:00Z", source: `${OPENAI} - cached derived (90% off)` },
  { provider: "openai", model: "gpt-5.6-terra", inputPerMTok: "2.50", outputPerMTok: "15.00", cachedInputPerMTok: "0.25", effectiveFrom: "2026-07-09T00:00:00Z", source: `${OPENAI} - cached derived (90% off)` },
  { provider: "openai", model: "gpt-5.6-luna", inputPerMTok: "1.00", outputPerMTok: "6.00", cachedInputPerMTok: "0.10", effectiveFrom: "2026-07-09T00:00:00Z", source: `${OPENAI} - cached derived (90% off)` },
  { provider: "openai", model: "gpt-5.5", inputPerMTok: "5.00", outputPerMTok: "30.00", cachedInputPerMTok: "0.50", effectiveFrom: EPOCH, source: OPENAI },
  { provider: "openai", model: "gpt-5.4", inputPerMTok: "2.50", outputPerMTok: "15.00", cachedInputPerMTok: "0.25", effectiveFrom: EPOCH, source: `${OPENAI} - cached derived (90% off)` },
  { provider: "openai", model: "gpt-4.1-nano", inputPerMTok: "0.10", outputPerMTok: "0.40", cachedInputPerMTok: "0.025", effectiveFrom: EPOCH, source: `${OPENAI} - cached derived` },
  { provider: "openai", model: "gpt-4o-mini", inputPerMTok: "0.15", outputPerMTok: "0.60", cachedInputPerMTok: "0.075", effectiveFrom: EPOCH, source: OPENAI },

  // ---------- Anthropic ----------
  { provider: "anthropic", model: "claude-fable-5", inputPerMTok: "10.00", outputPerMTok: "50.00", cachedInputPerMTok: "1.00", tokenizerRatio: 1.3, effectiveFrom: EPOCH, source: `${ANTHROPIC} - cached derived (90% off)` },
  { provider: "anthropic", model: "claude-opus-4-8", inputPerMTok: "5.00", outputPerMTok: "25.00", cachedInputPerMTok: "0.50", tokenizerRatio: 1.3, effectiveFrom: EPOCH, source: `${ANTHROPIC} - cached derived (90% off)` },
  // Sonnet 5: intro pricing until 2026-08-31, standard from 2026-09-01 -
  // exactly what the versioned price table exists for.
  { provider: "anthropic", model: "claude-sonnet-5", inputPerMTok: "2.00", outputPerMTok: "10.00", cachedInputPerMTok: "0.20", tokenizerRatio: 1.3, effectiveFrom: EPOCH, effectiveTo: "2026-09-01T00:00:00Z", source: `${ANTHROPIC} - intro pricing through 2026-08-31` },
  { provider: "anthropic", model: "claude-sonnet-5", inputPerMTok: "3.00", outputPerMTok: "15.00", cachedInputPerMTok: "0.30", tokenizerRatio: 1.3, effectiveFrom: "2026-09-01T00:00:00Z", source: `${ANTHROPIC} - standard pricing from 2026-09-01` },
  { provider: "anthropic", model: "claude-opus-5", inputPerMTok: "5.00", outputPerMTok: "25.00", cachedInputPerMTok: "0.50", tokenizerRatio: 1.3, effectiveFrom: EPOCH, source: ANTHROPIC },
  { provider: "anthropic", model: "claude-mythos-5", inputPerMTok: "10.00", outputPerMTok: "50.00", cachedInputPerMTok: "1.00", tokenizerRatio: 1.3, effectiveFrom: EPOCH, source: `${ANTHROPIC} - limited availability` },
  { provider: "anthropic", model: "claude-opus-4-7", inputPerMTok: "5.00", outputPerMTok: "25.00", cachedInputPerMTok: "0.50", tokenizerRatio: 1.3, effectiveFrom: EPOCH, source: ANTHROPIC },
  { provider: "anthropic", model: "claude-opus-4-6", inputPerMTok: "5.00", outputPerMTok: "25.00", cachedInputPerMTok: "0.50", effectiveFrom: EPOCH, source: ANTHROPIC },
  { provider: "anthropic", model: "claude-opus-4-5", inputPerMTok: "5.00", outputPerMTok: "25.00", cachedInputPerMTok: "0.50", effectiveFrom: EPOCH, source: ANTHROPIC },
  { provider: "anthropic", model: "claude-sonnet-4-6", inputPerMTok: "3.00", outputPerMTok: "15.00", cachedInputPerMTok: "0.30", effectiveFrom: EPOCH, source: ANTHROPIC },
  { provider: "anthropic", model: "claude-sonnet-4-5", inputPerMTok: "3.00", outputPerMTok: "15.00", cachedInputPerMTok: "0.30", effectiveFrom: EPOCH, source: ANTHROPIC },
  { provider: "anthropic", model: "claude-haiku-4-5", inputPerMTok: "1.00", outputPerMTok: "5.00", cachedInputPerMTok: "0.10", effectiveFrom: EPOCH, source: `${ANTHROPIC} - cached derived (90% off)` },

  // ---------- Google ----------
  { provider: "google", model: "gemini-3.5-flash", inputPerMTok: "1.50", outputPerMTok: "9.00", cachedInputPerMTok: "0.15", effectiveFrom: EPOCH, source: GOOGLE },
  { provider: "google", model: "gemini-3.1-pro", inputPerMTok: "2.00", outputPerMTok: "12.00", longContextThreshold: 200_000, longInputPerMTok: "4.00", longOutputPerMTok: "18.00", effectiveFrom: EPOCH, source: `${GOOGLE} - >200k prompts billed at $4/$18` },
  { provider: "google", model: "gemini-3-flash", inputPerMTok: "0.50", outputPerMTok: "3.00", effectiveFrom: EPOCH, source: GOOGLE },
  { provider: "google", model: "gemini-3.1-flash-lite", inputPerMTok: "0.25", outputPerMTok: "1.50", effectiveFrom: EPOCH, source: GOOGLE },
  { provider: "google", model: "gemini-2.5-flash", inputPerMTok: "0.30", outputPerMTok: "2.50", cachedInputPerMTok: "0.075", effectiveFrom: EPOCH, source: GOOGLE },
  { provider: "google", model: "gemini-2.5-flash-lite", inputPerMTok: "0.10", outputPerMTok: "0.40", cachedInputPerMTok: "0.025", effectiveFrom: EPOCH, source: `${GOOGLE} - needed so the alias matcher never prices a -lite id as plain flash` },
  { provider: "google", model: "gemini-2.5-pro", inputPerMTok: "1.25", outputPerMTok: "10.00", cachedInputPerMTok: "0.31", longContextThreshold: 200_000, longInputPerMTok: "2.50", longOutputPerMTok: "15.00", longCachedInputPerMTok: "0.625", effectiveFrom: EPOCH, source: `${GOOGLE} - >200k prompts billed at $2.50/$15 (cached $0.625)` },
];

/**
 * The entries in force at `at`: one row per model, so a page never shows
 * both the intro and the standard price of the same thing.
 */
/**
 * Tokens-per-text of a model, relative to 1.0, for comparing models.
 *
 * Only the curated catalog knows this: it is a fact about the tokenizer, not a
 * price, so the daily sync of ~1800 community rows cannot supply it. Anything
 * we have not studied returns 1, which is the honest answer - assume the same
 * text makes the same tokens until someone checks.
 *
 * Dated ids fall back to their base model (claude-opus-5-20260115 -> the
 * claude-opus-5 entry), matching how findPriceAt resolves aliases.
 */
export function tokenizerRatioFor(provider: string, model: string): number {
  const hit =
    PRICE_CATALOG.find((e) => e.provider === provider && e.model === model) ??
    PRICE_CATALOG.find((e) => e.provider === provider && model.startsWith(`${e.model}-`));
  return hit?.tokenizerRatio ?? 1;
}

export function effectiveCatalog(at: Date = new Date()): CatalogEntry[] {
  return PRICE_CATALOG.filter((e) => {
    const from = new Date(e.effectiveFrom);
    const to = e.effectiveTo ? new Date(e.effectiveTo) : null;
    return from <= at && (to === null || to > at);
  });
}
