import { and, eq, gte, inArray, lte, sql } from "drizzle-orm";
import { projects, usageDaily, type Db } from "@kostlens/db";
import { dispatchAlert, type AlertRouter } from "./notifier.js";

/**
 * Spend anomaly detection, v1: today's spend vs the average of the days that
 * came before it. Deliberately explainable: the alert says exactly which two
 * numbers were compared (same philosophy as the invoice projection).
 *
 * Rules:
 * - baseline = avg over the days in the window that ACTUALLY had spend.
 * - fewer than MIN_BASELINE_DAYS of those → no alert.
 * - trigger: today > RATIO × baseline AND today ≥ MIN_TODAY_USD (noise floor).
 * - one alert per project per day (dedupe key anomaly:<day>).
 *
 * The divisor being the OBSERVED days rather than a fixed 7 is the fix for a
 * false alert that went out in production on the second day of use. The maths
 * was always `sum / 7`: with a single day of history ($11.62 the day before),
 * the "7-day average" came to $1.66 and the next day's $5.13 became "3.1x above
 * normal", on a day when the person spent LESS than the day before.
 *
 * The old header already promised "no baseline (new project) → no alert", and
 * the code only covered a project with ZERO days. One or two days produced an
 * invented average, which is the worst case: it looks like information. In a
 * cost tool, crying wolf in the first week teaches the customer to ignore the
 * next alert, including the true one.
 */
const RATIO = 3;
const MIN_TODAY_USD = 1;
/** Less than this is not an average, it is a lone point posing as a trend. */
const MIN_BASELINE_DAYS = 3;

export async function checkAnomalies(db: Db, router: AlertRouter, now: Date): Promise<number> {
  const today = now.toISOString().slice(0, 10);
  const baselineFrom = dayOffset(today, -7);
  const baselineTo = dayOffset(today, -1);

  let sent = 0;

  // Two grouped scans instead of two queries PER project: today's spend and
  // the baseline window, each summed per project in one pass. The per-project
  // loop below only reads these maps. Same numbers, same rules, but the DB
  // work no longer grows with the number of projects. The two scans are
  // independent, so they go out together (one round-trip, not two).
  const [todayRows, baselineRows] = await Promise.all([
    db
      .select({
        projectId: usageDaily.projectId,
        costUsd: sql<string>`coalesce(sum(${usageDaily.costUsd}), 0)`,
      })
      .from(usageDaily)
      .where(eq(usageDaily.day, today))
      .groupBy(usageDaily.projectId),
    db
      .select({
        projectId: usageDaily.projectId,
        costUsd: sql<string>`coalesce(sum(${usageDaily.costUsd}), 0)`,
        // Distinct days WITH spend. A project that runs Monday to Friday has
        // five days of history in a week, not seven, and dividing by seven would
        // push the average down far enough to make every working day an anomaly.
        days: sql<string>`count(distinct ${usageDaily.day}) filter (where ${usageDaily.costUsd} > 0)`,
      })
      .from(usageDaily)
      .where(and(gte(usageDaily.day, baselineFrom), lte(usageDaily.day, baselineTo)))
      .groupBy(usageDaily.projectId),
  ]);
  const todayByProject = new Map(
    todayRows.map((r) => [r.projectId, Number(r.costUsd)] as const),
  );
  const baselineByProject = new Map(
    baselineRows.map((r) => [r.projectId, { sum: Number(r.costUsd), days: Number(r.days) }] as const),
  );

  // Only projects that spent TODAY above the noise floor can produce an alert,
  // and the loop discarded the others on its first line anyway. So the name is
  // fetched only for those, instead of the whole `projects` table coming into
  // memory every 5 minutes, forever, just to throw 99% of it away. Same rule,
  // same numbers, work proportional to who is spending rather than to how many
  // customers exist.
  const candidateIds = [...todayByProject.entries()]
    .filter(([, usd]) => usd >= MIN_TODAY_USD)
    .map(([id]) => id);
  if (candidateIds.length === 0) return 0;

  const named = await db
    .select({ id: projects.id, name: projects.name })
    .from(projects)
    .where(inArray(projects.id, candidateIds));

  for (const project of named) {
    const todayUsd = todayByProject.get(project.id) ?? 0;
    if (todayUsd < MIN_TODAY_USD) continue;

    const baseline = baselineByProject.get(project.id);
    // One or two days do not support the word "normal": without enough history,
    // silence is the honest answer.
    if (!baseline || baseline.days < MIN_BASELINE_DAYS || baseline.sum <= 0) continue;

    const baselineAvg = baseline.sum / baseline.days;
    if (todayUsd > RATIO * baselineAvg) {
      const wentOut = await dispatchAlert(db, router, {
        projectId: project.id,
        kind: "anomaly",
        dedupeKey: `anomaly:${today}`,
        title: `Spend anomaly on ${project.name}`,
        body:
          `Today: $${todayUsd.toFixed(2)}. That is ${(todayUsd / baselineAvg).toFixed(1)}× your ` +
          `average of $${baselineAvg.toFixed(2)}/day over the previous ${baseline.days} ` +
          `day${baseline.days === 1 ? "" : "s"} you spent.`,
      });
      if (wentOut) sent += 1;
    }
  }
  return sent;
}

function dayOffset(day: string, offset: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
}
