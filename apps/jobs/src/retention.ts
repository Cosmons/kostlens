import { and, eq, inArray, isNotNull, lt, sql } from "drizzle-orm";
import { auditLog, events, orgPlans, projects, type Db } from "@kostlens/db";
import { DOWNGRADE_GRACE_DAYS, PLANS, isPlanId, retentionDaysFor } from "@kostlens/shared";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * How long the activity log stays in the database.
 *
 * It does not follow each organization's plan, it follows the CEILING of all
 * of them, because subscribing hands the history back immediately: cutting by
 * today's plan would delete what the company would recover tomorrow by moving
 * up to Scale.
 *
 * Past that ceiling the row is invisible to any plan that exists, so keeping
 * more is paying for disk holding data nobody can open. The grace period is
 * part of the sum because during it the window is the PREVIOUS plan's, which
 * can be the largest of all.
 *
 * It derives from PLANS on purpose: a new plan with a bigger window tomorrow
 * fixes this number by itself, instead of quietly starting to delete data the
 * customer paid to see.
 */
export const AUDIT_KEEP_DAYS =
  Math.max(...Object.values(PLANS).map((p) => p.retentionDays)) + DOWNGRADE_GRACE_DAYS;

/**
 * Rows deleted per statement, and statements per project on each pass.
 *
 * The DELETE used to be a single one, uncapped, returning the id of EVERY
 * deleted row to Node. Day to day that is invisible, one day of events goes
 * away. The problem is the day the window SHRINKS: when the grace period of a
 * downgrade from Scale (395 days) to Free (7 days) expires, the cutoff jumps
 * 388 days at once. On a high-volume customer that is tens of millions of rows
 * in ONE statement, with every id loaded into memory: the process dies out of
 * memory and the transaction holds the whole database's WAL meanwhile.
 *
 * With a cap, the pass deletes a chunk, hands control back, and the 5-minute
 * timer finishes the job over the following hours. A purge is allowed to take
 * its time; what it is not allowed to do is bring down the process that does
 * everything else.
 */
const PURGE_BATCH = 5_000;
const MAX_BATCHES_PER_PROJECT = 20;

/**
 * Retention purge: deletes RAW events older than the org's plan window.
 * Rollups are kept forever: charts and monthly totals survive; only the
 * per-request drill-down ages out. Org-less projects (local dev) are
 * never purged.
 */
export async function purgeExpiredEvents(
  db: Db,
  now = new Date(),
  /** Injectable only so tests can force more than one batch without 5k rows. */
  limits: { batchSize?: number; maxBatches?: number } = {},
): Promise<{ deleted: number }> {
  const batchSize = limits.batchSize ?? PURGE_BATCH;
  const maxBatches = limits.maxBatches ?? MAX_BATCHES_PER_PROJECT;
  const rows = await db
    .select({
      projectId: projects.id,
      organizationId: projects.organizationId,
      plan: orgPlans.plan,
      previousPlan: orgPlans.previousPlan,
      downgradedAt: orgPlans.downgradedAt,
    })
    .from(projects)
    .leftJoin(orgPlans, eq(orgPlans.organizationId, projects.organizationId))
    .where(isNotNull(projects.organizationId));

  let deleted = 0;
  for (const row of rows) {
    const plan = row.plan && isPlanId(row.plan) ? row.plan : "free";
    const window = retentionDaysFor(plan, row.previousPlan, row.downgradedAt, now);
    const cutoff = new Date(now.getTime() - window * DAY_MS);

    // In chunks: each statement picks at most PURGE_BATCH expired ids and
    // deletes only those. It stops when a chunk comes back short (nothing left)
    // or when the pass ceiling is reached. The rest goes on the next pass.
    for (let batch = 0; batch < maxBatches; batch += 1) {
      const doomed = db
        .select({ id: events.id })
        .from(events)
        .where(and(eq(events.projectId, row.projectId), lt(events.ts, cutoff)))
        .limit(batchSize);

      const result = await db
        .delete(events)
        .where(inArray(events.id, doomed))
        .returning({ id: events.id });
      deleted += result.length;
      if (result.length < batchSize) break;
    }
  }
  return { deleted };
}

/**
 * Deletes activity log rows no plan can open any more.
 *
 * The volume here is human, not machine: an active company writes a few dozen
 * rows a month, against millions of events. This is not what fills the disk.
 * What it must not do is grow FOREVER, which was the case: the only thing that
 * deleted a row was deleting the whole organization.
 *
 * Batched for the same reason as the event purge, and not because the volume
 * demands it: the first run after a long stretch without cleanup is the only
 * one that can be large, and it must not bring down the pass that does
 * everything else.
 */
export async function purgeExpiredAudit(
  db: Db,
  now = new Date(),
  limits: { batchSize?: number; maxBatches?: number } = {},
): Promise<{ deleted: number }> {
  const batchSize = limits.batchSize ?? PURGE_BATCH;
  const maxBatches = limits.maxBatches ?? MAX_BATCHES_PER_PROJECT;
  const cutoff = new Date(now.getTime() - AUDIT_KEEP_DAYS * DAY_MS);

  let deleted = 0;
  for (let batch = 0; batch < maxBatches; batch += 1) {
    const doomed = db
      .select({ id: auditLog.id })
      .from(auditLog)
      .where(lt(auditLog.ts, cutoff))
      .limit(batchSize);

    const result = await db
      .delete(auditLog)
      .where(inArray(auditLog.id, doomed))
      .returning({ id: auditLog.id });
    deleted += result.length;
    if (result.length < batchSize) break;
  }
  return { deleted };
}

// countEvents used to live here, exported and used by nobody: the admin screen
// always had its own count inline. Dead code that looks alive costs the next
// person who touches it: they read it, assume something depends on it, and
// maintain it. The real count (with an estimate above a threshold) lives in
// apps/api/src/app.ts, in the one place that uses it.
