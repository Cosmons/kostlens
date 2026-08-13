import { and, eq, gte, inArray, lte, sql } from "drizzle-orm";
import { budgets, projects, usageDaily, type Db } from "@kostlens/db";
import { dispatchAlert, type AlertRouter } from "./notifier.js";

/**
 * Budget checks: warn at 80%, alert at 100% of the monthly limit.
 * One alert per threshold per month (dedupe budget80:<YYYY-MM> etc.).
 * When spend jumps past both thresholds between runs, only the 100% alert
 * goes out. Two messages about the same fact would be noise.
 */
export async function checkBudgets(db: Db, router: AlertRouter, now: Date): Promise<number> {
  const month = now.toISOString().slice(0, 7);
  const from = `${month}-01`;
  // Real last day of the month: a literal "-31" is an INVALID DATE in
  // 30-day months and Postgres rejects it (bug caught by the /daily test).
  const [y, m] = month.split("-").map(Number) as [number, number];
  const to = `${month}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, "0")}`;

  const rows = await db
    .select({
      projectId: budgets.projectId,
      name: projects.name,
      limitUsd: budgets.monthlyLimitUsd,
    })
    .from(budgets)
    .innerJoin(projects, eq(projects.id, budgets.projectId));
  if (rows.length === 0) return 0;

  // One grouped scan for every budgeted project's month-to-date spend,
  // instead of a query per budget. Scoped to the projects that actually have
  // a budget so it never sums the whole table.
  const spendByProject = new Map(
    (
      await db
        .select({
          projectId: usageDaily.projectId,
          costUsd: sql<string>`coalesce(sum(${usageDaily.costUsd}), 0)`,
        })
        .from(usageDaily)
        .where(
          and(
            inArray(
              usageDaily.projectId,
              rows.map((r) => r.projectId),
            ),
            gte(usageDaily.day, from),
            lte(usageDaily.day, to),
          ),
        )
        .groupBy(usageDaily.projectId)
    ).map((r) => [r.projectId, Number(r.costUsd)] as const),
  );

  let sent = 0;
  for (const row of rows) {
    const limitUsd = Number(row.limitUsd);
    if (limitUsd <= 0) continue;

    const spendUsd = spendByProject.get(row.projectId) ?? 0;
    const pct = (spendUsd / limitUsd) * 100;

    if (pct >= 100) {
      const wentOut = await dispatchAlert(db, router, {
        projectId: row.projectId,
        kind: "budget_100",
        dedupeKey: `budget100:${month}`,
        title: `Budget exceeded on ${row.name}`,
        body: `Spend this month: $${spendUsd.toFixed(2)}, or ${pct.toFixed(0)}% of your $${limitUsd.toFixed(2)} budget.`,
      });
      if (wentOut) sent += 1;
    } else if (pct >= 80) {
      const wentOut = await dispatchAlert(db, router, {
        projectId: row.projectId,
        kind: "budget_80",
        dedupeKey: `budget80:${month}`,
        title: `Budget at ${pct.toFixed(0)}% on ${row.name}`,
        body: `Spend this month: $${spendUsd.toFixed(2)} of your $${limitUsd.toFixed(2)} budget.`,
      });
      if (wentOut) sent += 1;
    }
  }
  return sent;
}
