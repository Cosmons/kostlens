import { eq, isNull, lt, or } from "drizzle-orm";
import { providerConnections, type Db } from "@kostlens/db";
import { recordSyncOutcome, syncConnection } from "@kostlens/connectors";

/**
 * Keeps provider connections fresh on their own.
 *
 * Without this the admin-key import only ever ran when someone clicked the
 * button in Settings. A customer who connected once and walked away saw a
 * frozen number and no error, which is worse than no feature at all.
 *
 * The pass runs every 5 minutes with the rest of the jobs, so the throttle
 * lives in the data instead of a second timer: a connection is picked up only
 * when its `lastSyncedAt` is older than the window. Provider usage APIs
 * report by day and settle slowly, so twice a day is plenty and keeps us far
 * from anyone's rate limit.
 */
const DUE_AFTER_HOURS = 12;

export interface ConnectionSyncResult {
  synced: number;
  failed: number;
  rows: number;
  /** Connections that JUST crossed the threshold: those are what deserve a warning. */
  broken: { id: string; projectId: string; provider: string; error: string }[];
  /**
   * Connections whose provider HAS a cost report that we could not read.
   *
   * On the summary line rather than in an alert: it is a degraded column, not
   * a broken import, and the usual cause is a key created without the cost
   * scope. Silent it would look identical to a provider that has no cost
   * report at all, which is the state nobody could diagnose.
   */
  billedUnavailable: number;
}

export async function syncDueConnections(
  db: Db,
  options: {
    masterKey: string;
    now?: Date;
    dueAfterHours?: number;
    fetchFn?: typeof fetch;
  },
): Promise<ConnectionSyncResult> {
  const now = options.now ?? new Date();
  const dueBefore = new Date(
    now.getTime() - (options.dueAfterHours ?? DUE_AFTER_HOURS) * 60 * 60 * 1000,
  );

  const due = await db
    .select({
      id: providerConnections.id,
      projectId: providerConnections.projectId,
      provider: providerConnections.provider,
      failureCount: providerConnections.failureCount,
    })
    .from(providerConnections)
    .where(
      // By ATTEMPT, not by success: otherwise a failing connection never leaves
      // the queue and is retried on every 5-minute round.
      or(
        isNull(providerConnections.lastAttemptAt),
        lt(providerConnections.lastAttemptAt, dueBefore),
      ),
    );

  let synced = 0;
  let failed = 0;
  let rows = 0;
  let billedUnavailable = 0;
  const broken: ConnectionSyncResult["broken"] = [];

  for (const connection of due) {
    // Marked BEFORE trying. If the process dies mid-call, the connection still
    // waits for the next window instead of being retried forever by the timer.
    await db
      .update(providerConnections)
      .set({ lastAttemptAt: now })
      .where(eq(providerConnections.id, connection.id));

    // Isolated per connection: one customer's revoked key must not stop
    // every other customer's import for the rest of the day.
    try {
      const result = await syncConnection(db, connection.id, {
        masterKey: options.masterKey,
        fetchFn: options.fetchFn,
        now,
      });
      synced += 1;
      rows += result.rows;
      if (result.billedUnavailable) billedUnavailable += 1;
      await recordSyncOutcome(db, connection.id, {});
    } catch (error) {
      failed += 1;
      const { justBroke } = await recordSyncOutcome(db, connection.id, { error });

      // Warns on the transition, not on every round: twice a day forever trains
      // anyone to ignore the warning.
      if (justBroke) {
        broken.push({
          id: connection.id,
          projectId: connection.projectId,
          provider: connection.provider,
          error: (error instanceof Error ? error.message : "sync failed").slice(0, 300),
        });
      }
      console.error(`connection sync failed for ${connection.id}:`, error);
    }
  }

  return { synced, failed, rows, broken, billedUnavailable };
}
