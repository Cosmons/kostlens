import { and, eq, gte, lt, lte, sql } from "drizzle-orm";
import type { Db } from "./client.js";
import { events, usageDaily, userDaily } from "./schema.js";

/**
 * Repair tool: recomputes usage_daily and user_daily for a project over a
 * day range, straight from the raw events, replacing whatever was there.
 *
 * Rollups are maintained incrementally at ingest and by the backfill, so
 * any bug on those paths (or a crash between the two writes) shows up as
 * drift the dashboard can't self-heal. This is the fix.
 *
 * IMPORTANT: raw events age out with the plan's retention window, so a
 * range whose events were already purged rebuilds to ZERO and destroys the
 * surviving rollup. Only ever run it inside the retention window.
 */
export interface RebuildResult {
  fromDay: string;
  toDay: string;
  usageRows: number;
  userRows: number;
  events: number;
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export async function rebuildRollups(
  db: Db,
  projectId: string,
  fromDay: string,
  toDay: string,
): Promise<RebuildResult> {
  if (!DAY_RE.test(fromDay) || !DAY_RE.test(toDay)) {
    throw new Error("rebuildRollups: fromDay/toDay must be YYYY-MM-DD");
  }
  if (fromDay > toDay) throw new Error("rebuildRollups: fromDay must be <= toDay");

  // Half-open [start, end) on ts so the events_project_ts_idx is usable,
  // instead of a per-row date() that would force a scan.
  const start = new Date(`${fromDay}T00:00:00.000Z`);
  const end = new Date(`${toDay}T00:00:00.000Z`);
  end.setUTCDate(end.getUTCDate() + 1);

  const day = sql<string>`to_char(${events.ts} at time zone 'utc', 'YYYY-MM-DD')`;
  const feature = sql<string>`coalesce(${events.feature}, '')`;
  const inRange = and(
    eq(events.projectId, projectId),
    gte(events.ts, start),
    lt(events.ts, end),
  );

  return db.transaction(async (tx) => {
    const usageRows = await tx
      .select({
        day,
        provider: events.provider,
        model: events.model,
        feature,
        events: sql<string>`count(*)`,
        errors: sql<string>`count(*) filter (where ${events.status} <> 'ok')`,
        inputTokens: sql<string>`coalesce(sum(${events.inputTokens}), 0)`,
        outputTokens: sql<string>`coalesce(sum(${events.outputTokens}), 0)`,
        cachedTokens: sql<string>`coalesce(sum(${events.cachedTokens}), 0)`,
        costUsd: sql<string>`coalesce(sum(${events.costUsd}), 0)`,
      })
      .from(events)
      .where(inRange)
      .groupBy(day, events.provider, events.model, feature);

    const userRows = await tx
      .select({
        day,
        endUserId: events.endUserId,
        events: sql<string>`count(*)`,
        costUsd: sql<string>`coalesce(sum(${events.costUsd}), 0)`,
      })
      .from(events)
      .where(and(inRange, sql`${events.endUserId} is not null`))
      .groupBy(day, events.endUserId);

    // Replace, don't merge: the whole point is to discard drifted values.
    await tx
      .delete(usageDaily)
      .where(
        and(
          eq(usageDaily.projectId, projectId),
          gte(usageDaily.day, fromDay),
          lte(usageDaily.day, toDay),
        ),
      );
    await tx
      .delete(userDaily)
      .where(
        and(
          eq(userDaily.projectId, projectId),
          gte(userDaily.day, fromDay),
          lte(userDaily.day, toDay),
        ),
      );

    if (usageRows.length > 0) {
      await tx.insert(usageDaily).values(
        usageRows.map((r) => ({
          projectId,
          day: r.day,
          provider: r.provider,
          model: r.model,
          feature: r.feature,
          events: Number(r.events),
          errors: Number(r.errors),
          inputTokens: Number(r.inputTokens),
          outputTokens: Number(r.outputTokens),
          cachedTokens: Number(r.cachedTokens),
          costUsd: Number(r.costUsd).toFixed(8),
        })),
      );
    }

    if (userRows.length > 0) {
      await tx.insert(userDaily).values(
        userRows.map((r) => ({
          projectId,
          day: r.day,
          endUserId: r.endUserId!,
          events: Number(r.events),
          costUsd: Number(r.costUsd).toFixed(8),
        })),
      );
    }

    return {
      fromDay,
      toDay,
      usageRows: usageRows.length,
      userRows: userRows.length,
      events: usageRows.reduce((sum, r) => sum + Number(r.events), 0),
    };
  });
}
