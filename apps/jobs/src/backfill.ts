import { and, eq, inArray, sql } from "drizzle-orm";
import { events, findPriceAt, usageDaily, userDaily, type Db } from "@kostlens/db";
import { calculateCostUsd } from "@kostlens/shared";

/**
 * Reprices events that were ingested before their model had a price row
 * (priceUnknown = true). Runs after every price-table update: no event is
 * ever lost because a provider shipped a new model on a Friday night.
 *
 * For each repriced event the delta is also applied to the rollups, keeping
 * dashboard numbers consistent without a full rebuild.
 */
export async function backfillUnknownPrices(
  db: Db,
  batchLimit = 500,
): Promise<{ repriced: number; remaining: number }> {
  // Fewest attempts first, and among equals the oldest.
  //
  // `ts` alone was not enough, and the difference only shows up with volume. A
  // model nobody can price (the vendor launched it and the catalog source has
  // not published it yet) leaves its rows at priceUnknown forever. Being the
  // OLDEST, they took all 500 slots on every pass, forever: today's event, whose
  // price landed in the catalog this morning, was never reached. The customer's
  // dashboard kept a permanent hole because of a model that was not even theirs.
  //
  // `priceAttempts` counts the empty passes, so the unsolvable sinks to the back
  // of the queue on its own and never stops being tried, it just stops having
  // priority. The column and the index already existed for this; the code was
  // what was missing.
  const pending = await db
    .select()
    .from(events)
    .where(eq(events.priceUnknown, true))
    .orderBy(events.priceAttempts, events.ts)
    .limit(batchLimit);

  const unpriceable = new Set<string>();
  const missed: string[] = [];
  let repriced = 0;
  for (const event of pending) {
    // Scoped by project: a rate one customer set says nothing about whether
    // another customer's identical model is priceable.
    const modelKey = `${event.projectId}|${event.provider}|${event.model}`;
    if (unpriceable.has(modelKey)) {
      missed.push(event.id);
      continue;
    }

    const rates = await findPriceAt(db, event.provider, event.model, event.ts, event.projectId);
    if (!rates) {
      unpriceable.add(modelKey);
      missed.push(event.id);
      continue;
    }

    /**
     * The WHOLE event, not a hand-picked list of its fields.
     *
     * There used to be a list here, with a comment explaining which fields it
     * was careful to include. It was written after a repriced event silently
     * lost the cache-write premium and the tier multiplier, and it caught the
     * same bug twice more: `cacheWrite1hTokens` and `reasoningTokens` were
     * both added to pricing today and neither made it into the list, so a
     * backfill would have UNDONE the correction the ingest had just applied.
     *
     * A list that has to be updated every time the pricing engine learns a
     * field is a list that will be wrong again. The ingest passes the event
     * straight through (see apps/ingest/src/app.ts) and never had the problem;
     * this now does the same. Extra fields on the row are ignored by
     * calculateCostUsd, which is why passing them costs nothing.
     */
    const costUsd = calculateCostUsd(event, rates);
    const day = event.ts.toISOString().slice(0, 10);
    const cost = costUsd.toFixed(8);

    await db.transaction(async (tx) => {
      await tx
        .update(events)
        .set({ costUsd: cost, priceUnknown: false })
        .where(eq(events.id, event.id));

      // The rollup row already exists (created at ingest with cost 0):
      // only the cost delta needs applying.
      await tx
        .update(usageDaily)
        .set({
          costUsd: sql`${usageDaily.costUsd} + ${cost}`,
          // Without this decrement the "unpriced" warning would stay lit forever
          // on the customer's dashboard, even after everything had been rated,
          // and a warning that never clears is a warning people learn to ignore,
          // including next time, when it is true.
          //
          // GREATEST with zero because the column was born with DEFAULT 0 on the
          // rows that already existed: history from before the migration has
          // unpriced events that were never counted here, and without the floor
          // they would take the count negative as they got repriced.
          unpricedEvents: sql`GREATEST(${usageDaily.unpricedEvents} - 1, 0)`,
        })
        .where(
          and(
            eq(usageDaily.projectId, event.projectId),
            eq(usageDaily.day, day),
            eq(usageDaily.provider, event.provider),
            eq(usageDaily.model, event.model),
            eq(usageDaily.feature, event.feature ?? ""),
          ),
        );

      if (event.endUserId) {
        await tx
          .update(userDaily)
          .set({ costUsd: sql`${userDaily.costUsd} + ${cost}` })
          .where(
            and(
              eq(userDaily.projectId, event.projectId),
              eq(userDaily.day, day),
              eq(userDaily.endUserId, event.endUserId),
            ),
          );
      }
    });
    repriced += 1;
  }

  // One UPDATE for the whole batch. Without it the ordering above changes
  // nothing: the counter would stay at zero for everyone and the same queue
  // would come back identical.
  if (missed.length > 0) {
    await db
      .update(events)
      .set({ priceAttempts: sql`${events.priceAttempts} + 1` })
      .where(inArray(events.id, missed));
  }

  const [countRow] = await db
    .select({ count: sql<string>`count(*)` })
    .from(events)
    .where(eq(events.priceUnknown, true));

  return { repriced, remaining: Number(countRow?.count ?? 0) };
}
