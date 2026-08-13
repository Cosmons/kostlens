/**
 * Every periodic job, and how long its silence is allowed to last.
 *
 * TWO SIDES have to agree here and they live in different bundles: the jobs
 * process, which runs them, and the admin screen, which decides whether one
 * has gone quiet. They used to agree by being typed twice, and by 06/08/2026
 * they no longer did: `volume-ceiling`, `reconcile-drift` and
 * `closed-months-moved` were running in production and absent from the screen.
 *
 * Nothing broke, because a job the screen has never heard of falls back to a
 * day. That IS the bug: three jobs that run every five minutes were being
 * judged on a 24-hour threshold, so the panel would have stayed green for a
 * whole day after any of them stopped. On a screen whose entire purpose is
 * noticing silence, being wrong in the quiet direction is the worst way to be
 * wrong.
 *
 * The union is what fixes it for good. `step()` in the jobs runner takes a
 * JobName, so a new job cannot be started without being added here, and this
 * record is exhaustive, so it cannot be added here without a threshold. The
 * two sides now fail to compile instead of failing to agree.
 *
 * The numbers are the CADENCE, not a preference. Most of these run on the
 * five-minute pass, so an hour of silence is already fifteen missed runs. The
 * ones set to 24 or 30 genuinely do nothing most of the time, and an hourly
 * threshold on those would cry wolf until nobody read the screen.
 */
export type JobName =
  | "anomalies"
  | "reconcile-drift"
  | "closed-months-moved"
  | "budgets"
  | "volume-ceiling"
  | "backfill"
  | "grace-warning"
  | "connection-sync"
  | "connection-broken-alert"
  | "unknown-metrics"
  | "retention"
  | "audit-retention"
  | "auth-cleanup"
  /** Not on the five-minute pass: its own daily timer. */
  | "price-watch";

export const JOB_STALE_AFTER_HOURS: Record<JobName, number> = {
  anomalies: 1,
  "reconcile-drift": 1,
  "closed-months-moved": 1,
  budgets: 1,
  "volume-ceiling": 1,
  backfill: 1,
  "grace-warning": 1,
  "connection-sync": 1,
  // Only runs when a connection has just broken, which is rare and must not
  // read as a fault when nothing is broken.
  "connection-broken-alert": 24,
  "unknown-metrics": 24,
  retention: 1,
  "audit-retention": 1,
  "auth-cleanup": 1,
  // Daily timer plus room for a late run, so an ordinary day never shows red.
  "price-watch": 30,
};
