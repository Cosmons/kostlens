/**
 * Cost calculation: the one function that must never be wrong.
 *
 * Conventions (mirroring how providers bill):
 * - `cachedTokens` is a SUBSET of `inputTokens` (cached reads are billed at
 *   a discounted rate; the remainder is billed at the full input rate).
 * - `cacheWriteTokens` is also a SUBSET of `inputTokens`, disjoint from
 *   `cachedTokens`: writing to the cache costs MORE than the input rate, not
 *   less. Folding writes into plain input, which is what this function used to
 *   do, understates every heavy cache user by up to 25%.
 * - `reasoningTokens` is a SUBSET of `outputTokens` (providers already include
 *   reasoning in the billed output count). It used to be informational only,
 *   which was right until it was not: six models bill thinking at a rate of
 *   their own, from 0.38x to 3.33x their output rate.
 * - Rates are USD per MILLION tokens, as published by providers.
 * - The service tier multiplies the final number. Batch halves it; priority
 *   more than doubles it. See billing-modifiers.ts for why that lives there.
 */
import { modifiersFor, type ServiceTier } from "./billing-modifiers.js";

export interface ModelPriceRates {
  /** USD per 1M input tokens (non-cached). */
  inputPerMTok: number;
  /** USD per 1M output tokens (includes reasoning). */
  outputPerMTok: number;
  /** USD per 1M cached input tokens. Falls back to inputPerMTok when absent. */
  cachedInputPerMTok?: number;
  /**
   * USD per 1M tokens WRITTEN into the cache, as published for this model.
   *
   * Preferred over the provider multiplier whenever it is present, because it
   * is the provider's own number for this exact model instead of an average
   * assumed across their whole line-up. Absent falls back to the multiplier,
   * and then to the input rate.
   */
  cacheWritePerMTok?: number;
  /** Same, for a one-hour cache entry, which every provider charges more for. */
  cacheWrite1hPerMTok?: number;
  /**
   * USD per 1M REASONING tokens, when the provider prices them apart from
   * ordinary output.
   *
   * Narrow and worth having anyway: of the 51 models that publish this, 45
   * publish the same number as their output rate, so it changes nothing. The
   * other six change it a lot. Qwen Plus bills reasoning at 3.33x its output
   * rate, so a thinking-heavy call there was understated by most of its cost;
   * Perplexity's deep research bills it at 0.38x, so that one was overstated.
   *
   * Absent falls back to the output rate, which is what the whole product
   * assumed before this existed.
   */
  reasoningPerMTok?: number;
  /**
   * Long-context tier (Gemini/Claude style): when a call's inputTokens
   * EXCEED `threshold`, the WHOLE call is billed at these rates. That is
   * how providers bill it, not just the excess. Only meaningful for
   * per-call usage; aggregated rollups must strip this before pricing.
   */
  longContext?: {
    threshold: number;
    inputPerMTok: number;
    outputPerMTok: number;
    /** Falls back to the long input rate when absent. */
    cachedInputPerMTok?: number;
  };
}

export interface BillableUsage {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  /**
   * Subset of outputTokens spent thinking. It enters the formula only when
   * the model prices reasoning apart from ordinary output, which six of them
   * do; for every other model the two rates are equal and this changes
   * nothing. The event has always carried the count.
   */
  reasoningTokens?: number;
  /**
   * Subset of inputTokens written INTO the cache, at the SHORT lifetime.
   * Billed above the input rate.
   */
  cacheWriteTokens?: number;
  /**
   * The same thing at the LONG lifetime, which costs more: Anthropic charges
   * 2x input for a one-hour entry against 1.25x for the five-minute one.
   *
   * A separate bucket and not a `cacheTtl` flag on the whole call, because one
   * request can write both. A long-lived system prompt beside a short-lived
   * conversation prefix is an ordinary pattern, and any single flag would have
   * to guess which of the two the call "was", turning a measured number into an
   * opinion. The provider reports the split, so we keep the split.
   *
   * There WAS such a flag here, and it is gone: nothing outside a test ever set
   * it, so the two-times rate sat in the catalog and no code path could reach
   * it. The bug it left behind is the one this replaces.
   */
  cacheWrite1hTokens?: number;
  /**
   * Whose price list applies. Only used to look up the rate modifiers, never
   * the rates themselves. Absent means no modifier, which is the safe default:
   * a provider we have not studied is billed at face value rather than at a
   * multiplier we guessed.
   */
  provider?: string;
  /** How the call was billed. Absent or "standard" multiplies by 1. */
  tier?: ServiceTier | string;
}

const MILLION = 1_000_000;

/**
 * Returns the cost in USD, rounded to 8 decimal places (sub-microcent
 * precision, enough for a single 1-token call on the cheapest model).
 */
export function calculateCostUsd(usage: BillableUsage, rates: ModelPriceRates): number {
  const long = rates.longContext;
  const effective =
    long && usage.inputTokens > long.threshold
      ? {
          inputPerMTok: long.inputPerMTok,
          outputPerMTok: long.outputPerMTok,
          cachedInputPerMTok: long.cachedInputPerMTok ?? long.inputPerMTok,
        }
      : rates;

  const mods = modifiersFor(usage.provider);

  // Clamped and made disjoint in this order because both are subsets of the
  // input count and a malformed event can claim more of each than it has. Reads
  // win the clamp: they are the cheap bucket, so an over-claimed event lands on
  // the side that does not silently inflate someone's bill.
  const cached = Math.min(usage.cachedTokens, usage.inputTokens);
  // The long bucket is clamped FIRST, and the order is deliberate: when a
  // malformed event over-claims, the tokens it loses come off the dearer rate,
  // so the mistake lands on the side that does not inflate somebody's bill.
  const written1h = Math.min(usage.cacheWrite1hTokens ?? 0, usage.inputTokens - cached);
  const written = Math.min(usage.cacheWriteTokens ?? 0, usage.inputTokens - cached - written1h);
  const freshInput = usage.inputTokens - cached - written - written1h;
  const cachedRate = effective.cachedInputPerMTok ?? effective.inputPerMTok;
  // Published rate first, multiplier second, plain input last. The multiplier
  // is a fallback for models the price sync has nothing on, not the main path.
  const writeRate = rates.cacheWritePerMTok ?? effective.inputPerMTok * mods.cacheWrite;
  // No multiplier fallback of its own: `cacheWrite1h` would be a second number
  // to keep true per provider, and a wrong one here overcharges. Falling back
  // to the short rate understates by a known amount instead of inventing.
  const write1hRate = rates.cacheWrite1hPerMTok ?? writeRate;

  // Reasoning is a subset of output, so it is charged ONCE: at its own rate
  // when the model publishes one, and the remainder at the ordinary output
  // rate. Clamped for the same reason the input buckets are: a malformed event
  // must not claim more thinking than it produced output.
  //
  // Deliberately NOT read from `effective`: the long-context override carries
  // input, output and cached rates only, and no provider publishes a separate
  // long-context reasoning rate. Using the short one there is the honest gap.
  const reasoned = Math.min(usage.reasoningTokens ?? 0, usage.outputTokens);
  const plainOutput = usage.outputTokens - reasoned;
  const reasoningRate = rates.reasoningPerMTok ?? effective.outputPerMTok;

  const cost =
    (freshInput * effective.inputPerMTok +
      cached * cachedRate +
      written * writeRate +
      written1h * write1hRate +
      plainOutput * effective.outputPerMTok +
      reasoned * reasoningRate) /
    MILLION;

  const tier = usage.tier && usage.tier !== "standard" ? mods.tiers[usage.tier as ServiceTier] : 1;

  return roundUsd(cost * (tier ?? 1));
}

export function roundUsd(value: number): number {
  return Math.round(value * 1e8) / 1e8;
}
