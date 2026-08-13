/**
 * Rate modifiers: the same tokens billed at a different price.
 *
 * A model has ONE published price, and then the provider multiplies it by how
 * the call was made. Batch is half. Priority is more than double. Writing to
 * cache costs more than reading from it. None of this shows up in the token
 * counts, so a product that only reads token counts reports a number that is
 * confidently wrong, in both directions, and never says so.
 *
 * These are provider-level constants and not per-model columns on purpose.
 * Anthropic's batch discount is 50% on every model it has; storing that as a
 * column would mean 1,800 rows all carrying the same 0.5, kept in sync by the
 * daily price sync, which would then be free to disagree with itself.
 *
 * WHAT IS DELIBERATELY NOT HERE: reasoning effort, thinking budgets and the
 * "minimal / low / medium / high / max" dials. Those change how MANY tokens a
 * call produces, never the price of a token. They are already captured, exactly
 * and for free, because more thinking means more output tokens in the count the
 * provider itself reports. There is nothing to model.
 *
 * Sources, all checked 2026-07-31:
 * - https://platform.claude.com/docs/en/about-claude/pricing
 * - https://developers.openai.com/api/docs/guides/flex-processing
 * - https://ai.google.dev/gemini-api/docs/pricing
 */

/**
 * STATE OF THE TIERS, so nobody reads this as abandoned work.
 *
 * Nothing writes a tier other than "standard" today. The event schema accepts
 * the field, the database stores it and the engine applies it, but no SDK sends
 * it, so batch, flex and priority multiply by nothing in practice.
 *
 * That order is deliberate and it is the rule written at the top of event.ts:
 * ship the server BEFORE the SDK that fills the field, never the other way
 * round, or the SDK a customer already runs in production starts being
 * rejected. A field the server accepts and nobody sends is the intended middle
 * state, not a leftover.
 *
 * Cache writes went the other way and are already live, because they arrive on
 * their own through OTLP and the Anthropic connector.
 *
 * WHEN TO FINISH IT: a customer running batch or priority. The SDK half is
 * DONE as of 06/08/2026: all three wrappers read the tier off the response.
 * What is left is the import side, where the Anthropic report can be grouped
 * by service tier. Careful there: grouping that way returns two rows for the
 * same day and model, and the primary key of imported_usage_daily cannot tell
 * them apart yet.
 *
 * A MULTIPLIER IS THE WRONG SHAPE, and this comment used to defend it by
 * saying no source publishes tier pricing. That was checked on 06/08/2026 and
 * it is false. LiteLLM publishes it per model:
 *
 *   input_cost_per_token_batches / output_cost_per_token_batches   (77 models)
 *   input_cost_per_token_flex / output_cost_per_token_flex         (29 models)
 *   input_cost_per_token_priority / output_cost_per_token_priority (92 models)
 *
 * plus cache variants of each. Same defect as the cache-write rate before it:
 * the number was published all along and nothing here went to fetch it.
 *
 * Why it is still a multiplier today: reading those means a rate column per
 * tier in model_prices, roughly a dozen of them, and the sync and the pricing
 * engine both have to learn the shape. It is real work, and a multiplier that
 * is right for the ordinary case beats a half-built column that is empty for
 * most models. Moonshot at 0.6 is exactly why the numbers here were measured
 * one by one rather than assumed.
 *
 * DO IT when a customer's tier usage is large enough that a percent matters,
 * or when the published coverage stops being 5% of the catalog.
 */

/** How the call was billed. `standard` is the default and multiplies by 1. */
export const SERVICE_TIERS = ["standard", "batch", "flex", "priority", "fast"] as const;
export type ServiceTier = (typeof SERVICE_TIERS)[number];

export interface ProviderModifiers {
  /**
   * Multiplier on the INPUT rate for tokens written into the cache.
   *
   * Anthropic charges 1.25x for a 5-minute TTL and 2x for a one-hour one. We
   * apply 1.25 because automatic caching, which is what the SDKs and Claude
   * Code use by default, writes 5-minute entries. A customer driving one-hour
   * writes by hand is under-reported by up to 37%, and that is written down
   * rather than hidden: the alternative is a second token bucket for a case
   * nobody has hit yet.
   */
  cacheWrite: number;
  /** Rate multiplier by service tier. A tier that is absent multiplies by 1. */
  tiers: Partial<Record<ServiceTier, number>>;
}

const NONE: ProviderModifiers = { cacheWrite: 1, tiers: {} };

const BILLING_MODIFIERS: Record<string, ProviderModifiers> = {
  anthropic: {
    cacheWrite: 1.25,
    tiers: {
      batch: 0.5,
      // Fast mode, Opus 5 and Opus 4.8 only: $10/$50 against $5/$25.
      fast: 2,
    },
  },
  openai: {
    // OpenAI does not bill a separate write price for prompt caching.
    cacheWrite: 1,
    tiers: {
      batch: 0.5,
      flex: 0.5,
      // Priority processing: $12.50/$75 against $5/$30 on GPT-5.5.
      priority: 2.5,
    },
  },
  google: {
    cacheWrite: 1,
    tiers: { batch: 0.5 },
  },
  mistral: {
    cacheWrite: 1,
    tiers: { batch: 0.5 },
  },
  moonshot: {
    cacheWrite: 1,
    // 60% of standard, so a 40% discount and NOT the 50% every other provider
    // gives. Assuming "batch is always half" would overstate a Kimi batch bill
    // by 20%. Kimi K3 is not on their batch list at all, which the tier cannot
    // express: a K3 request marked batch is billed at 0.6 here and at full
    // price by Moonshot. Narrow enough to write down rather than model.
    tiers: { batch: 0.6 },
  },
};

export function modifiersFor(provider: string | undefined): ProviderModifiers {
  return (provider && BILLING_MODIFIERS[provider]) || NONE;
}
