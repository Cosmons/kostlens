import { findPriceAt, type Db } from "@kostlens/db";
import type { ModelPriceRates } from "@kostlens/shared";

const CACHE_TTL_MS = 60_000;
/** Bounded so attacker-supplied model names can't grow the heap forever. */
const MAX_ENTRIES = 5_000;

interface CacheEntry {
  rates: ModelPriceRates | null;
  cachedAt: number;
}

/**
 * Caching wrapper around findPriceAt (which handles exact + alias matching).
 * Results (including misses) are cached for a minute. Prices change weekly,
 * not per request. Null → the event is stored with priceUnknown=true and
 * backfilled once the price is added.
 *
 * The key includes the event's DAY, not just (provider, model): the catalog
 * is versioned by effective date, and a batch that flushes seconds after a
 * price change carries events from both sides of the boundary. Keying only
 * by model would bill yesterday's tokens at today's price.
 *
 * It also includes the PROJECT, because a project can carry its own
 * negotiated rate. Leaving it out would let one customer's contract price
 * leak onto another customer's events for up to a minute, the worst class
 * of bug this product can have.
 */
export class PriceResolver {
  private cache = new Map<string, CacheEntry>();

  constructor(private readonly db: Db) {}

  async resolve(
    projectId: string,
    provider: string,
    model: string,
    ts: Date,
  ): Promise<ModelPriceRates | null> {
    const day = Number.isNaN(ts.getTime()) ? "invalid" : ts.toISOString().slice(0, 10);
    const key = `${projectId}|${provider}|${model}|${day}`;
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.cachedAt < CACHE_TTL_MS) return hit.rates;

    const rates = await findPriceAt(this.db, provider, model, ts, projectId);

    // Cheap eviction: drop the oldest inserted entries when the cap is hit.
    if (this.cache.size >= MAX_ENTRIES) {
      for (const staleKey of [...this.cache.keys()].slice(0, MAX_ENTRIES / 5)) {
        this.cache.delete(staleKey);
      }
    }
    this.cache.set(key, { rates, cachedAt: Date.now() });
    return rates;
  }
}
