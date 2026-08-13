import { and, eq, gte, inArray, lte, sql } from "drizzle-orm";
import { orgPlans, projects, usageDaily, type Db } from "@kostlens/db";
import { PLANS, isPlanId, type PlanId } from "@kostlens/shared";

const CACHE_TTL_MS = 60_000;

export interface QuotaVerdict {
  allowed: boolean;
  plan: PlanId;
  /**
   * A DISK guard, not a billing ruler.
   *
   * Plans split by CAPACITY (people, projects, history), never by volume (see
   * PLANS, which records why every volume-based ruler was rejected). This cap
   * exists for a different problem: with no limit at all, a free account running
   * bulk classification on a cheap model writes about 5 GB a month, and that is
   * not even abuse. It protects the server for the other accounts, not the
   * revenue.
   */
  maxMonthlyEvents: number;
  eventsThisMonth: number;
}

/**
 * Rows written this month by the whole organization.
 *
 * Only `usage_daily`, which is where the SDK and OpenTelemetry write. What comes
 * in through an admin key already arrives aggregated per day in
 * `imported_usage_daily`: a few rows a month, so it is not what makes the table
 * grow, and counting it here would punish whoever connects more sources with no
 * gain in protection.
 */
async function eventsThisMonth(
  db: Db,
  projectIds: string[],
  monthStart: string,
  monthEnd: string,
): Promise<number> {
  const [row] = await db
    .select({ events: sql<string>`coalesce(sum(${usageDaily.events}), 0)` })
    .from(usageDaily)
    .where(
      and(
        inArray(usageDaily.projectId, projectIds),
        gte(usageDaily.day, monthStart),
        lte(usageDaily.day, monthEnd),
      ),
    );
  return Number(row?.events ?? 0);
}

/**
 * Per-organization volume guard, counted from the rollups (cheap).
 *
 * The check is cached for a minute to keep the hot path away from the database,
 * but the cached verdict is ADDED TO by every accepted batch
 * (`recordInserted`), otherwise a burst would slip through: 100 batches in under
 * 60s would all read "used=0" from the cache. This way the overshoot is limited
 * to a single batch in flight.
 *
 * A project with no organization (local development seed) is never limited.
 */
export class QuotaChecker {
  private cache = new Map<string, { verdict: QuotaVerdict; checkedAt: number }>();
  private projectOrg = new Map<string, string | null>();

  constructor(private readonly db: Db) {}

  private async orgOf(projectId: string): Promise<string | null> {
    const cached = this.projectOrg.get(projectId);
    if (cached !== undefined) return cached;
    const [project] = await this.db
      .select({ organizationId: projects.organizationId })
      .from(projects)
      .where(eq(projects.id, projectId));
    const organizationId = project?.organizationId ?? null;
    this.projectOrg.set(projectId, organizationId);
    return organizationId;
  }

  async check(projectId: string, now = new Date()): Promise<QuotaVerdict | null> {
    const organizationId = await this.orgOf(projectId);
    if (!organizationId) return null; // org-less project: unlimited (dev)

    const hit = this.cache.get(organizationId);
    if (hit && Date.now() - hit.checkedAt < CACHE_TTL_MS) return hit.verdict;

    const [planRow] = await this.db
      .select({ plan: orgPlans.plan })
      .from(orgPlans)
      .where(eq(orgPlans.organizationId, organizationId));
    const plan: PlanId = planRow && isPlanId(planRow.plan) ? planRow.plan : "free";
    const maxMonthlyEvents = PLANS[plan].maxMonthlyEvents;

    // Both ends bounded: without the upper bound a single row dated far in
    // the future would count against every month forever, locking the org
    // out permanently. Real last day: "-31" is an invalid date in 30-day
    // months and Postgres rejects it.
    const month = now.toISOString().slice(0, 7);
    const [year, monthNumber] = month.split("-").map(Number) as [number, number];
    const monthStart = `${month}-01`;
    const monthEnd = `${month}-${String(new Date(Date.UTC(year, monthNumber, 0)).getUTCDate()).padStart(2, "0")}`;

    const orgProjects = await this.db
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.organizationId, organizationId));

    const used =
      orgProjects.length === 0
        ? 0
        : await eventsThisMonth(
            this.db,
            orgProjects.map((p) => p.id),
            monthStart,
            monthEnd,
          );

    const verdict: QuotaVerdict = {
      allowed: used < maxMonthlyEvents,
      plan,
      maxMonthlyEvents,
      eventsThisMonth: used,
    };
    this.cache.set(organizationId, { verdict, checkedAt: Date.now() });
    return verdict;
  }

  /**
   * Adds the rows that just landed to the cached verdict, so repeated batches
   * inside one cache window see the total climb and get blocked when they cross
   * the cap, instead of all reading the same stale "used". The rollup in the
   * database only catches up after the insert, which is why the cache alone
   * undercounts a burst. Called after a successful insert.
   */
  recordInserted(projectId: string, events: number): void {
    if (events <= 0) return;
    const organizationId = this.projectOrg.get(projectId);
    if (!organizationId) return;
    const hit = this.cache.get(organizationId);
    if (!hit) return;
    const used = hit.verdict.eventsThisMonth + events;
    hit.verdict = {
      ...hit.verdict,
      eventsThisMonth: used,
      allowed: used < hit.verdict.maxMonthlyEvents,
    };
  }
}
