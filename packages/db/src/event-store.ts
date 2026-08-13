import { sql } from "drizzle-orm";
import type { KostLensEvent } from "@kostlens/shared";
import { roundUsd } from "@kostlens/shared";
import type { Db } from "./client.js";
import { events, usageDaily, userDaily } from "./schema.js";

/** An event whose cost has already been computed server-side. */
export interface PricedEvent extends KostLensEvent {
  costUsd: number;
  priceUnknown: boolean;
}

export interface InsertBatchResult {
  inserted: number;
  duplicates: number;
}

/**
 * Storage boundary for events. The rest of the codebase only talks to this
 * interface: swapping Postgres for ClickHouse later is a change inside
 * this package, not a rewrite.
 */
export interface EventStore {
  insertBatch(
    projectId: string,
    apiKeyId: string | null,
    batch: PricedEvent[],
  ): Promise<InsertBatchResult>;
}

export class PostgresEventStore implements EventStore {
  constructor(private readonly db: Db) {}

  async insertBatch(
    projectId: string,
    apiKeyId: string | null,
    batch: PricedEvent[],
  ): Promise<InsertBatchResult> {
    if (batch.length === 0) return { inserted: 0, duplicates: 0 };

    // The same id twice in ONE batch inserts a single row, but both copies
    // would match the inserted-id set below and get aggregated, causing double
    // counting the rollups. Collapse to the first occurrence up front.
    const unique: PricedEvent[] = [];
    const seen = new Set<string>();
    for (const event of batch) {
      if (seen.has(event.id)) continue;
      seen.add(event.id);
      unique.push(event);
    }

    return this.db.transaction(async (tx) => {
      // Idempotency: a retried batch reuses the same client-generated ids,
      // so conflicting rows are silently skipped and NOT re-aggregated.
      const insertedRows = await tx
        .insert(events)
        .values(
          unique.map((e) => ({
            id: e.id,
            projectId,
            apiKeyId,
            ts: e.ts,
            provider: e.provider,
            model: e.model,
            operation: e.operation,
            inputTokens: e.inputTokens,
            outputTokens: e.outputTokens,
            cachedTokens: e.cachedTokens,
            cacheWriteTokens: e.cacheWriteTokens,
            cacheWrite1hTokens: e.cacheWrite1hTokens,
            reasoningTokens: e.reasoningTokens,
            tier: e.tier,
            latencyMs: e.latencyMs,
            status: e.status,
            errorCode: e.errorCode,
            stream: e.stream,
            costUsd: e.costUsd.toFixed(8),
            priceUnknown: e.priceUnknown,
            endUserId: e.tags.endUserId ?? null,
            feature: e.tags.feature ?? null,
            tags: e.tags,
          })),
        )
        .onConflictDoNothing({ target: events.id })
        .returning({ id: events.id });

      const insertedIds = new Set(insertedRows.map((r) => r.id));
      const fresh = unique.filter((e) => insertedIds.has(e.id));

      if (fresh.length > 0) {
        await this.upsertRollups(tx, projectId, fresh);
      }

      // Counted against the ORIGINAL batch: in-batch repeats are duplicates
      // to the caller exactly like an already-stored id is.
      return { inserted: fresh.length, duplicates: batch.length - fresh.length };
    });
  }

  private async upsertRollups(
    tx: Parameters<Parameters<Db["transaction"]>[0]>[0],
    projectId: string,
    fresh: PricedEvent[],
  ): Promise<void> {
    // Aggregate in memory first: one upsert per (day, provider, model, feature).
    const usage = new Map<
      string,
      {
        day: string;
        provider: string;
        model: string;
        feature: string;
        events: number;
        errors: number;
        inputTokens: number;
        outputTokens: number;
        cachedTokens: number;
        cacheWriteTokens: number;
        costUsd: number;
        unpricedEvents: number;
      }
    >();
    const users = new Map<string, { day: string; endUserId: string; events: number; costUsd: number }>();

    for (const e of fresh) {
      const day = e.ts.toISOString().slice(0, 10);
      const feature = e.tags.feature ?? "";

      const uKey = `${day}|${e.provider}|${e.model}|${feature}`;
      const u = usage.get(uKey) ?? {
        day,
        provider: e.provider,
        model: e.model,
        feature,
        events: 0,
        errors: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        unpricedEvents: 0,
      };
      u.events += 1;
      u.errors += e.status === "ok" ? 0 : 1;
      u.inputTokens += e.inputTokens;
      u.outputTokens += e.outputTokens;
      u.cachedTokens += e.cachedTokens;
      // Both lifetimes land in the ONE rollup column. They are priced apart on
      // the event, where money is decided; the rollup feeds the Simulator,
      // which compares models and only needs to know a write happened.
      u.cacheWriteTokens += e.cacheWriteTokens + e.cacheWrite1hTokens;
      u.costUsd = roundUsd(u.costUsd + e.costUsd);
      // Count the unpriced ones here, in the same pass: this is the only place
      // that knows, event by event, whether it came in with a rate or without.
      u.unpricedEvents += e.priceUnknown ? 1 : 0;
      usage.set(uKey, u);

      const endUserId = e.tags.endUserId;
      if (endUserId) {
        const cKey = `${day}|${endUserId}`;
        const c = users.get(cKey) ?? { day, endUserId, events: 0, costUsd: 0 };
        c.events += 1;
        c.costUsd = roundUsd(c.costUsd + e.costUsd);
        users.set(cKey, c);
      }
    }

    // A FIXED ORDER, not the order the events happened to arrive in.
    //
    // Every upsert locks the rollup row until the transaction ends. Two batches
    // from the same project arriving together, which is normal when the
    // customer's application runs in several processes, touch the same rows in
    // different orders: one holds (day, gpt-5) and asks for (day, claude) while
    // the other did the opposite, and both sit waiting for each other. Postgres
    // detects it and KILLS one of them, so the customer gets a 500 on a batch
    // that had nothing wrong with it.
    //
    // Sorting by the key makes everyone take the locks in the same sequence,
    // which makes the deadlock impossible instead of rare. Costs one sort per
    // batch.
    const ordered = <T>(m: Map<string, T>): T[] =>
      [...m.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, v]) => v);

    for (const u of ordered(usage)) {
      await tx
        .insert(usageDaily)
        .values({
          projectId,
          day: u.day,
          provider: u.provider,
          model: u.model,
          feature: u.feature,
          events: u.events,
          errors: u.errors,
          inputTokens: u.inputTokens,
          outputTokens: u.outputTokens,
          cachedTokens: u.cachedTokens,
          cacheWriteTokens: u.cacheWriteTokens,
          costUsd: u.costUsd.toFixed(8),
          unpricedEvents: u.unpricedEvents,
        })
        .onConflictDoUpdate({
          target: [
            usageDaily.projectId,
            usageDaily.day,
            usageDaily.provider,
            usageDaily.model,
            usageDaily.feature,
          ],
          set: {
            events: sql`${usageDaily.events} + excluded.events`,
            errors: sql`${usageDaily.errors} + excluded.errors`,
            inputTokens: sql`${usageDaily.inputTokens} + excluded.input_tokens`,
            outputTokens: sql`${usageDaily.outputTokens} + excluded.output_tokens`,
            cachedTokens: sql`${usageDaily.cachedTokens} + excluded.cached_tokens`,
            cacheWriteTokens: sql`${usageDaily.cacheWriteTokens} + excluded.cache_write_tokens`,
            costUsd: sql`${usageDaily.costUsd} + excluded.cost_usd`,
            unpricedEvents: sql`${usageDaily.unpricedEvents} + excluded.unpriced_events`,
          },
        });
    }

    for (const c of ordered(users)) {
      await tx
        .insert(userDaily)
        .values({
          projectId,
          day: c.day,
          endUserId: c.endUserId,
          events: c.events,
          costUsd: c.costUsd.toFixed(8),
        })
        .onConflictDoUpdate({
          target: [userDaily.projectId, userDaily.day, userDaily.endUserId],
          set: {
            events: sql`${userDaily.events} + excluded.events`,
            costUsd: sql`${userDaily.costUsd} + excluded.cost_usd`,
          },
        });
    }
  }
}
