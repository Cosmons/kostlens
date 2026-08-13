import "dotenv/config";
import { createDb } from "@kostlens/db";
import type { JobName } from "@kostlens/shared";
import { checkAnomalies } from "./anomaly.js";
import { checkClosedMonthsMoved, checkReconcileDrift } from "./reconcile-drift.js";
import { checkBudgets } from "./budgets.js";
import { checkVolumeCeiling } from "./volume-ceiling.js";
import { backfillUnknownPrices } from "./backfill.js";
import { purgeExpiredAudit, purgeExpiredEvents } from "./retention.js";
import { purgeExpiredAuthRows } from "./auth-cleanup.js";
import { warnExpiringGrace } from "./grace-warning.js";
import { syncDueConnections } from "./connection-sync.js";
import { alertUnknownMetrics } from "./unknown-metrics.js";
import { recordJobRun } from "./heartbeat.js";
import { ProjectAlertRouter, ResendNotifier } from "./channels.js";

/**
 * Single pass of all periodic jobs. In production this runs every 5 minutes
 * (systemd timer); locally: `yarn workspace @kostlens/jobs run-once`.
 */
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}

const db = createDb(databaseUrl);

// Alerts go to the destination configured on each project, never to one
// shared inbox, which would mail every tenant's spend to the operator.
// Resend (when configured) is only the transport for those per-project
// addresses.
const resend =
  process.env.RESEND_API_KEY && process.env.ALERT_EMAIL_FROM
    ? { apiKey: process.env.RESEND_API_KEY, from: process.env.ALERT_EMAIL_FROM }
    : undefined;
const router = new ProjectAlertRouter(db, { resend });
const now = new Date();

/**
 * Each job is isolated: one failing project or a transient DB error must not
 * stop the retention purge or the price backfill from running this pass.
 */
async function step<T>(name: JobName, run: () => Promise<T>): Promise<T | null> {
  try {
    const result = await run();
    // The heartbeat is written HERE, around every job at once, and not inside
    // each one. Nine jobs remembering to report themselves is nine chances to
    // forget, and the one that forgets is the one whose silence nobody notices.
    await recordJobRun(db, name, { ok: true, at: new Date() });
    return result;
  } catch (error) {
    failures.push(name);
    console.error(`job "${name}" failed:`, error);
    await recordJobRun(db, name, { ok: false, at: new Date(), error });
    return null;
  }
}

const failures: string[] = [];

const anomalies = await step("anomalies", () => checkAnomalies(db, router, now));
// Same promise as the two below, one month out instead of one day: say it
// before the person has to explain it to somebody else.
const driftAlerts = await step("reconcile-drift", () => checkReconcileDrift(db, router, now));
// Deliberately AFTER the backfill runs below is impossible: this pass reports
// what the previous pass's backfill changed, which is a pass of delay on an
// e-mail about last month. Ordering it before keeps the reads consistent with
// the figure the screen showed all along.
const movedAlerts = await step("closed-months-moved", () => checkClosedMonthsMoved(db, router));
const budgetAlerts = await step("budgets", () => checkBudgets(db, router, now));
// Next to the budget check because it is the same shape of promise: tell the
// customer BEFORE the number on their screen stops being true.
const volumeAlerts = await step("volume-ceiling", () => checkVolumeCeiling(db, router, now));
const backfill = await step("backfill", () => backfillUnknownPrices(db));
// The ORDER matters: warn before deleting. If the purge ran first, the "you have
// 7 days" email would go out after the data had already gone.
const graceWarnings = resend
  ? await step("grace-warning", () =>
      warnExpiringGrace(
        db,
        {
          send: (to, title, body) =>
            new ResendNotifier({ apiKey: resend.apiKey, from: resend.from, to }).send({
              title,
              body,
            }),
        },
        now,
      ),
    )
  : null;

// Without the master key there is no way to even decrypt the stored keys, so the
// step is explicitly "off" in the log instead of failing every pass.
const connectionsMasterKey = process.env.CONNECTIONS_MASTER_KEY;
const connectionSync = connectionsMasterKey
  ? await step("connection-sync", () =>
      syncDueConnections(db, { masterKey: connectionsMasterKey, now }),
    )
  : null;

// The warning goes to the key's OWNER, on their project's channel. Only someone
// with access to the provider's console can issue another credential. An alert
// that reached only us would leave the customer with a frozen dashboard all the
// same, waiting for someone to guess.
if (connectionSync && connectionSync.broken.length > 0) {
  await step("connection-broken-alert", async () => {
    for (const conn of connectionSync.broken) {
      const notifier = await router.notifierFor(conn.projectId);
      await notifier.send({
        projectId: conn.projectId,
        kind: "connection_broken",
        title: `KostLens: the ${conn.provider} connection stopped importing`,
        body:
          `Two syncs in a row failed, so imported spend for ${conn.provider} is now frozen ` +
          `at its last successful day.\n\n${conn.error}\n\n` +
          `Most often the admin key was rotated or revoked. Replace it in Settings > ` +
          `Connections and the next sync backfills the days that were missed.`,
      });
    }
    return connectionSync.broken.length;
  });
}

// Goes to the OPERATOR (ALERT_EMAIL_TO), not to the project's channel: whoever
// fixes a renamed metric is whoever edits TOKEN_METRICS in here. Telling the
// customer would be handing them a problem they have no way to solve.
const operatorTo = process.env.ALERT_EMAIL_TO;

/**
 * There is deliberately NO copy of the broken-connection alert coming to us.
 *
 * It was built and then removed on 02/08/2026, and the reasoning is worth
 * keeping so it does not get rebuilt. The stated purpose was to learn that a
 * customer was stuck before they gave up in silence, which is a real problem.
 * It is just not this alert's problem to solve: a key that stops working is
 * their credential, on their provider's console, and the only thing an operator
 * could do with the news is write and ask what they already know.
 *
 * What was actually missing was proof that the connect path WORKS AT ALL, and
 * that question needs no customer: see connections-live.test.ts, which calls
 * every provider with a deliberately invalid key and checks that the refusal
 * comes back as a readable sentence. Watching real people fail was standing in
 * for a test we had not written.
 *
 * The line that decides it: a job that alerts an operator about the SERVICE
 * (see unknown metrics below, which only we can fix) is monitoring; one that
 * reports what a named customer just did is not, however well meant.
 */
const unknownMetricAlerts =
  resend && operatorTo
    ? await step("unknown-metrics", () =>
        alertUnknownMetrics(db, {
          send: (title, body) =>
            new ResendNotifier({
              apiKey: resend.apiKey,
              from: resend.from,
              to: operatorTo,
            }).send({ title, body }),
        }),
      )
    : null;

const retention = await step("retention", () => purgeExpiredEvents(db, now));
const auditPurge = await step("audit-retention", () => purgeExpiredAudit(db, now));
const authCleanup = await step("auth-cleanup", () => purgeExpiredAuthRows(db, now));

// Every step appears here, including when it did nothing. A step that runs
// without leaving a trace is a step nobody notices has stopped running: today's
// "0" is what makes visible the day it should have been "1".
console.log(
  `jobs done: ${anomalies ?? "-"} anomaly alert(s), ${driftAlerts ?? "-"} reconcile drift alert(s), ` +
    `${movedAlerts ?? "-"} closed month(s) moved, ` +
    `${budgetAlerts ?? "-"} budget alert(s), ` +
    `${volumeAlerts ?? "-"} volume ceiling alert(s), ` +
    `${backfill?.repriced ?? "-"} event(s) repriced (${backfill?.remaining ?? "-"} still unknown), ` +
    `${graceWarnings?.warned ?? (resend ? "-" : "off")} grace warning(s), ` +
    `${connectionSync ? `${connectionSync.synced} connection(s) synced (${connectionSync.failed} failed, ${connectionSync.broken.length} newly broken${connectionSync.billedUnavailable > 0 ? `, ${connectionSync.billedUnavailable} without a readable cost report` : ""})` : connectionsMasterKey ? "- connection sync" : "connection sync off"}, ` +
    `${unknownMetricAlerts?.alerted ?? (resend && operatorTo ? "-" : "off")} unknown metric alert(s), ` +
    `${retention?.deleted ?? "-"} expired event(s) purged, ` +
    `${auditPurge?.deleted ?? "-"} expired audit row(s) purged, ` +
    `${authCleanup?.sessions ?? "-"} expired session(s) and ${authCleanup?.tokens ?? "-"} token(s) purged` +
    (failures.length > 0 ? ` - FAILED: ${failures.join(", ")}` : ""),
);
// Non-zero tells the systemd unit (and its log) that this pass was partial.
process.exit(failures.length > 0 ? 1 : 0);
