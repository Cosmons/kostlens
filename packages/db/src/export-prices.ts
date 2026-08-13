import { isNull, or, gt, and, lte, asc } from "drizzle-orm";
import { createDb } from "./client.js";
import { modelPrices } from "./schema.js";

/**
 * Dumps the prices in force to JSON so the static marketing site can list
 * the whole catalog without talking to a database at request time.
 *
 * Run before `astro build` (deploy does this). When it has not run, the
 * landing falls back to the curated catalog in @kostlens/shared, which is a
 * smaller list, never a wrong one.
 *
 *   DATABASE_URL=... yarn workspace @kostlens/db export-prices > prices.json
 */
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}

const db = createDb(databaseUrl);
const now = new Date();

/**
 * A numeric column that is usually absent, as a number or null.
 *
 * Null and not zero. Zero would read as "this model charges nothing to write
 * to its cache", which is a claim, and on the marketing site a wrong claim
 * about a rate is the worst thing this file could produce.
 */
const num = (value: string | null) => (value === null ? null : Number(value));

const rows = await db
  .select({
    provider: modelPrices.provider,
    model: modelPrices.model,
    input: modelPrices.inputPerMTok,
    output: modelPrices.outputPerMTok,
    cached: modelPrices.cachedInputPerMTok,
    /**
     * The rates almost no public comparison carries, and the reason a page
     * per model is worth writing at all.
     *
     * Every LLM price table on the internet lists input and output. A cache
     * WRITE costs above the input rate and a one-hour entry costs more again,
     * which is where the bill of anybody reusing context is actually decided,
     * and it is published per model on 222 and 118 models respectively. Same
     * for a reasoning rate and for the long-context band, where crossing a
     * threshold reprices the whole call.
     *
     * They were already synced daily and already used for billing. They were
     * simply never exported, so the marketing site could only ever repeat what
     * everybody else says.
     */
    cacheWrite: modelPrices.cacheWritePerMTok,
    cacheWrite1h: modelPrices.cacheWrite1hPerMTok,
    reasoning: modelPrices.reasoningPerMTok,
    longThreshold: modelPrices.longContextThreshold,
    longInput: modelPrices.longInputPerMTok,
    longOutput: modelPrices.longOutputPerMTok,
    longCached: modelPrices.longCachedInputPerMTok,
  })
  .from(modelPrices)
  .where(
    and(
      // The PUBLIC catalog only. A project's own rate is a term of that
      // customer's contract; publishing it on the marketing site would be
      // a leak, and this file is served to the whole internet.
      isNull(modelPrices.projectId),
      lte(modelPrices.effectiveFrom, now),
      or(isNull(modelPrices.effectiveTo), gt(modelPrices.effectiveTo, now)),
    ),
  )
  .orderBy(asc(modelPrices.provider), asc(modelPrices.model));

process.stdout.write(
  JSON.stringify({
    generatedAt: now.toISOString().slice(0, 10),
    models: rows.map((r) => ({
      provider: r.provider,
      model: r.model,
      input: Number(r.input),
      output: Number(r.output),
      cached: num(r.cached),
      cacheWrite: num(r.cacheWrite),
      cacheWrite1h: num(r.cacheWrite1h),
      reasoning: num(r.reasoning),
      // An integer, not a rate: the token count where the long band starts.
      longThreshold: r.longThreshold === null ? null : Number(r.longThreshold),
      longInput: num(r.longInput),
      longOutput: num(r.longOutput),
      longCached: num(r.longCached),
    })),
  }),
);
process.exit(0);
