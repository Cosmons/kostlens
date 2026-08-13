import { and, eq, gte, inArray, lte, sql } from "drizzle-orm";
import { orgPlans, projects, usageDaily, type Db } from "@kostlens/db";
import { PLANS, isPlanId, type PlanId } from "@kostlens/shared";
import { dispatchAlert, type AlertRouter } from "./notifier.js";

/**
 * Warns before the monthly volume ceiling stops the data arriving.
 *
 * The ceiling itself already existed and was already enforced: past it, the
 * ingest endpoint answers 402 and the SDK drops the batch. What did NOT exist
 * was anyone finding out. The events stopped, no screen changed, no email went
 * out, and from that moment the dashboard under-reported the customer's spend
 * while looking exactly as healthy as before.
 *
 * That is the worst failure this product can have. Every other bug shows a
 * number that is wrong; this one shows a number that is LOW, on the screen
 * someone uses to decide they are under budget, and there was no way to tell it
 * apart from a genuinely quiet month.
 *
 * Deliberately built on the same rails as the budget alert instead of a new
 * mechanism: same alerts table, same per-project channel, same dedupe, so it
 * arrives by email and shows up in the Alerts card without either of those
 * learning about a new kind of thing.
 *
 * WHY 80% AND NOT ONLY 100%: at 100% the data has already stopped. The warning
 * that matters is the one that still leaves time to ask for a higher ceiling,
 * which is a conversation, since this is a disk guard rather than a plan cap
 * and upgrading may not even be the answer.
 */
export async function checkVolumeCeiling(db: Db, router: AlertRouter, now: Date): Promise<number> {
  const month = now.toISOString().slice(0, 7);
  const from = `${month}-01`;
  // Real last day: a literal "-31" is an invalid date in 30-day months and
  // Postgres rejects it. Same trap the budget job documents.
  const [y, m] = month.split("-").map(Number) as [number, number];
  const to = `${month}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, "0")}`;

  const rows = await db
    .select({
      projectId: projects.id,
      name: projects.name,
      organizationId: projects.organizationId,
    })
    .from(projects);
  const owned = rows.filter((r): r is typeof r & { organizationId: string } => !!r.organizationId);
  if (owned.length === 0) return 0;

  const plans = new Map(
    (await db.select({ organizationId: orgPlans.organizationId, plan: orgPlans.plan }).from(orgPlans))
      .map((p) => [p.organizationId, isPlanId(p.plan) ? p.plan : ("free" as PlanId)] as const),
  );

  /**
   * Events per project this month, from the rollups rather than from `events`.
   *
   * The rollup is the only table that still holds the whole month once raw
   * events start ageing out, and on the free plan they age out at seven days.
   * Counting the raw table would make a heavy account look lighter every day
   * and the ceiling would never be reached on the plan that has the lowest one.
   */
  const eventsByProject = new Map(
    (
      await db
        .select({
          projectId: usageDaily.projectId,
          events: sql<string>`coalesce(sum(${usageDaily.events}), 0)`,
        })
        .from(usageDaily)
        .where(
          and(
            inArray(
              usageDaily.projectId,
              owned.map((r) => r.projectId),
            ),
            gte(usageDaily.day, from),
            lte(usageDaily.day, to),
          ),
        )
        .groupBy(usageDaily.projectId)
    ).map((r) => [r.projectId, Number(r.events)] as const),
  );

  /**
   * The ceiling belongs to the ORGANIZATION, so the projects are summed per
   * organization, and the alert then goes to the busiest project of the ones
   * that fed the total.
   *
   * One alert and not one per project: the fact is a single fact, and an
   * organization with six projects would otherwise send six emails saying the
   * same thing, which is how people learn to filter our alerts. The busiest
   * project is the right destination twice over: its channel is the one being
   * watched by whoever cares about the volume, and naming it points at where
   * the events are actually coming from.
   */
  const byOrg = new Map<string, { plan: PlanId; events: number; top: { id: string; name: string; events: number } | null }>();
  for (const row of owned) {
    const events = eventsByProject.get(row.projectId) ?? 0;
    const entry = byOrg.get(row.organizationId) ?? {
      plan: plans.get(row.organizationId) ?? "free",
      events: 0,
      top: null,
    };
    entry.events += events;
    if (!entry.top || events > entry.top.events) {
      entry.top = { id: row.projectId, name: row.name, events };
    }
    byOrg.set(row.organizationId, entry);
  }

  let sent = 0;
  for (const [, org] of byOrg) {
    const ceiling = PLANS[org.plan].maxMonthlyEvents;
    if (!org.top || org.events === 0) continue;
    const pct = (org.events / ceiling) * 100;
    const count = org.events.toLocaleString("en-US");
    const max = ceiling.toLocaleString("en-US");

    if (pct >= 100) {
      const wentOut = await dispatchAlert(db, router, {
        projectId: org.top.id,
        kind: "volume_100",
        dedupeKey: `volume100:${month}`,
        title: "Events are no longer being recorded this month",
        body:
          `Your account reached ${count} events this month, which is the ${PLANS[org.plan].name} ` +
          `ceiling of ${max}. New events are being refused until the month turns over, so any ` +
          `spend from now on is missing from your dashboard.\n\n` +
          `This is a storage guard, not a plan feature, and upgrading is not automatically the ` +
          `answer. Reply to this email and we will raise it.`,
      });
      if (wentOut) sent += 1;
    } else if (pct >= 80) {
      const wentOut = await dispatchAlert(db, router, {
        projectId: org.top.id,
        kind: "volume_80",
        dedupeKey: `volume80:${month}`,
        title: `Approaching this month's event ceiling (${pct.toFixed(0)}%)`,
        body:
          `Your account is at ${count} of ${max} events this month, most of them from ` +
          `"${org.top.name}". Past the ceiling new events are refused and your dashboard would ` +
          `start under-reporting your real spend.\n\n` +
          `This is a storage guard, not a plan feature. Reply to this email and we will raise it.`,
      });
      if (wentOut) sent += 1;
    }
  }
  return sent;
}
