import { jobRuns, type Db } from "@kostlens/db";
import { sql } from "drizzle-orm";

/**
 * Records that a job ran, so that a job which STOPS running is visible.
 *
 * The failure this exists for is not a crash, it is silence. Every periodic job
 * reported itself to stdout and nothing else, so a job that started failing
 * every five minutes looked exactly like a job that was working: no error on
 * any screen, no failed request, nothing for a customer to notice until a
 * number was wrong enough to argue about.
 *
 * Deliberately never throws. A heartbeat that can break the job it measures is
 * worse than no heartbeat: it would take the retention purge down with it the
 * first time the database was busy. Losing a beat costs a stale timestamp on
 * one admin screen.
 */
export async function recordJobRun(
  db: Db,
  name: string,
  outcome: { ok: true; at: Date } | { ok: false; at: Date; error: unknown },
): Promise<void> {
  try {
    if (outcome.ok) {
      await db
        .insert(jobRuns)
        .values({ name, lastSuccessAt: outcome.at, consecutiveFailures: 0 })
        .onConflictDoUpdate({
          target: jobRuns.name,
          // lastError and lastFailureAt survive a success on purpose: after a
          // job recovers, "it broke at 04:10 with this message" is the only
          // trail left of what happened overnight. The counter going back to
          // zero is what says it is healthy now.
          set: { lastSuccessAt: outcome.at, consecutiveFailures: 0 },
        });
      return;
    }

    const message = outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
    await db
      .insert(jobRuns)
      .values({
        name,
        lastFailureAt: outcome.at,
        // Truncated: a driver can throw a stack trace with a whole query in it,
        // and this column is read on a screen, not by a debugger.
        lastError: message.slice(0, 500),
        consecutiveFailures: 1,
      })
      .onConflictDoUpdate({
        target: jobRuns.name,
        set: {
          lastFailureAt: outcome.at,
          lastError: message.slice(0, 500),
          // Incremented in SQL rather than read-then-written: two passes
          // overlapping (a slow run still going when the timer fires again)
          // would otherwise both read the same value and count one failure.
          consecutiveFailures: sql`${jobRuns.consecutiveFailures} + 1`,
        },
      });
  } catch {
    // See above: measuring must not be able to break what it measures.
  }
}
