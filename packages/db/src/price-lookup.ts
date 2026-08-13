import { and, desc, eq, gt, isNull, lte, or, sql, type SQL } from "drizzle-orm";
import { modelPrices } from "./schema.js";
import type { Db } from "./client.js";
import type { ModelPriceRates } from "@kostlens/shared";

/**
 * Resolves the price row effective for (provider, model) at a moment in
 * time. Single implementation shared by ingest, backfill and connectors.
 *
 * Resolution order:
 * 1. The project's OWN rate, exact model match, when `projectId` is given.
 * 2. The project's own rate by alias.
 * 3. The public catalog, exact model match.
 * 4. The public catalog by alias.
 *
 * The alias fallback exists because providers return dated ids
 * (claude-haiku-4-5-20251001, gpt-5.4-2026-01-15). A catalog model matches
 * when the requested id is `<model>-<anything>`: the "-" boundary prevents
 * gpt-5 from matching gpt-5.4. Longest catalog model wins (...-flash-lite
 * beats ...-flash).
 *
 * A project rate beats the catalog even when the catalog match is more
 * specific. That is deliberate: the customer's contract is the truth about
 * what the customer pays, and no public list outranks it.
 */
export async function findPriceAt(
  db: Db,
  provider: string,
  model: string,
  ts: Date,
  projectId?: string | null,
): Promise<ModelPriceRates | null> {
  if (projectId) {
    const own = await lookup(db, provider, model, ts, eq(modelPrices.projectId, projectId));
    if (own) return own;
  }
  return lookup(db, provider, model, ts, isNull(modelPrices.projectId));
}

/** One audience (a project's own rows, or the shared catalog), exact then alias. */
async function lookup(
  db: Db,
  provider: string,
  model: string,
  ts: Date,
  audience: SQL,
): Promise<ModelPriceRates | null> {
  const window = and(
    audience,
    lte(modelPrices.effectiveFrom, ts),
    or(isNull(modelPrices.effectiveTo), gt(modelPrices.effectiveTo, ts)),
  );

  const exact = await db
    .select()
    .from(modelPrices)
    .where(and(eq(modelPrices.provider, provider), eq(modelPrices.model, model), window))
    .orderBy(desc(modelPrices.effectiveFrom))
    .limit(1);
  if (exact[0]) return toRates(exact[0]);

  const aliased = await db
    .select()
    .from(modelPrices)
    .where(
      and(
        eq(modelPrices.provider, provider),
        sql`${model} like ${modelPrices.model} || '-%'`,
        window,
      ),
    )
    .orderBy(desc(sql`length(${modelPrices.model})`), desc(modelPrices.effectiveFrom))
    .limit(1);
  return aliased[0] ? toRates(aliased[0]) : null;
}

function toRates(row: typeof modelPrices.$inferSelect): ModelPriceRates {
  return {
    inputPerMTok: Number(row.inputPerMTok),
    outputPerMTok: Number(row.outputPerMTok),
    cachedInputPerMTok:
      row.cachedInputPerMTok === null ? undefined : Number(row.cachedInputPerMTok),
    cacheWritePerMTok:
      row.cacheWritePerMTok === null ? undefined : Number(row.cacheWritePerMTok),
    cacheWrite1hPerMTok:
      row.cacheWrite1hPerMTok === null ? undefined : Number(row.cacheWrite1hPerMTok),
    reasoningPerMTok: row.reasoningPerMTok === null ? undefined : Number(row.reasoningPerMTok),
    longContext:
      row.longContextThreshold !== null &&
      row.longInputPerMTok !== null &&
      row.longOutputPerMTok !== null
        ? {
            threshold: row.longContextThreshold,
            inputPerMTok: Number(row.longInputPerMTok),
            outputPerMTok: Number(row.longOutputPerMTok),
            cachedInputPerMTok:
              row.longCachedInputPerMTok === null
                ? undefined
                : Number(row.longCachedInputPerMTok),
          }
        : undefined,
  };
}
