import { and, eq } from "drizzle-orm";
import { PRICE_CATALOG, type CatalogEntry } from "@kostlens/shared";
import { modelPrices } from "./schema.js";
import type { Db } from "./client.js";

/**
 * Seeding of the curated catalog. The data itself lives in
 * @kostlens/shared/price-catalog so the marketing site can render the very
 * numbers we bill with, without depending on the database.
 */
export { PRICE_CATALOG, effectiveCatalog, type CatalogEntry } from "@kostlens/shared";

/** Idempotent: inserts only missing (provider, model, effectiveFrom) rows. */
export async function seedPriceCatalog(db: Db): Promise<{ inserted: number; skipped: number }> {
  let inserted = 0;
  let skipped = 0;
  for (const entry of PRICE_CATALOG as CatalogEntry[]) {
    const effectiveFrom = new Date(entry.effectiveFrom);
    const existing = await db
      .select({ id: modelPrices.id })
      .from(modelPrices)
      .where(
        and(
          eq(modelPrices.provider, entry.provider),
          eq(modelPrices.model, entry.model),
          eq(modelPrices.effectiveFrom, effectiveFrom),
        ),
      )
      .limit(1);
    if (existing.length > 0) {
      skipped += 1;
      continue;
    }
    await db.insert(modelPrices).values({
      provider: entry.provider,
      model: entry.model,
      inputPerMTok: entry.inputPerMTok,
      outputPerMTok: entry.outputPerMTok,
      cachedInputPerMTok: entry.cachedInputPerMTok ?? null,
      longContextThreshold: entry.longContextThreshold ?? null,
      longInputPerMTok: entry.longInputPerMTok ?? null,
      longOutputPerMTok: entry.longOutputPerMTok ?? null,
      longCachedInputPerMTok: entry.longCachedInputPerMTok ?? null,
      effectiveFrom,
      effectiveTo: entry.effectiveTo ? new Date(entry.effectiveTo) : null,
    });
    inserted += 1;
  }
  return { inserted, skipped };
}
