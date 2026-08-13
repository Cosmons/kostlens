import { alerts, type Db } from "@kostlens/db";

export type AlertKind =
  | "anomaly"
  | "budget_80"
  | "budget_100"
  | "price_sync"
  /** A provider connection that failed twice in a row: the import stopped. */
  | "connection_broken"
  /**
   * The monthly volume ceiling. `volume_100` is the only alert here that means
   * the dashboard has stopped being true: past the ceiling the ingest refuses
   * events, so spend keeps happening and the screen stops counting it.
   */
  | "volume_80"
  | "volume_100"
  /**
   * A closed month where our total and the provider's own stopped agreeing.
   * Not a failure of anything: it is the number somebody has to explain before
   * they sign off the month, and nobody in finance opens a dashboard to find it.
   */
  | "reconcile_drift"
  /**
   * A month that was SIGNED OFF and has since moved.
   *
   * The one alert here that is about a figure which already left the product:
   * somebody put it in the company's books, and the backfill repricing an old
   * event or a late import has since changed it. The screen says so, but the
   * whole point of closing a month is that nobody looks at it again.
   */
  | "month_moved";

/**
 * The minimum a delivery channel needs to know. Kept separate from AlertPayload
 * because not every message leaving here is a PROJECT alert: the end-of-grace
 * warning is an organization matter and has no projectId at all. Without this
 * separation, sending that email would mean inventing an empty projectId, and a
 * lying field becomes someone's bug once they trust it.
 */
export interface MailPayload {
  title: string;
  body: string;
}

export interface AlertPayload extends MailPayload {
  projectId: string;
  kind: AlertKind;
}

/** Delivery boundary: console today, Resend/Slack tomorrow, same interface. */
export interface Notifier {
  send(alert: AlertPayload): Promise<void>;
}

export class ConsoleNotifier implements Notifier {
  async send(alert: AlertPayload): Promise<void> {
    console.log(`[ALERT:${alert.kind}] ${alert.title} - ${alert.body}`);
  }
}

/**
 * Picks the destination for a project's alerts. Alert bodies carry the
 * project name and its spend, so the destination MUST be per project. One
 * global inbox would mail every tenant's numbers to the operator (and to
 * whoever else reads that inbox).
 */
export interface AlertRouter {
  notifierFor(projectId: string): Promise<Notifier>;
}

/** One destination for everything: the console default, and tests. */
export function staticRouter(notifier: Notifier): AlertRouter {
  return { notifierFor: async () => notifier };
}

/**
 * Records the alert and delivers it, exactly once per dedupe key.
 * The unique index on (projectId, dedupeKey) makes this safe to call from
 * a job that runs every 5 minutes. Returns true when a new alert went out.
 */
export async function dispatchAlert(
  db: Db,
  router: AlertRouter,
  alert: AlertPayload & { dedupeKey: string },
): Promise<boolean> {
  const inserted = await db
    .insert(alerts)
    .values({
      projectId: alert.projectId,
      kind: alert.kind,
      dedupeKey: alert.dedupeKey,
      title: alert.title,
      body: alert.body,
    })
    .onConflictDoNothing()
    .returning({ id: alerts.id });

  if (inserted.length === 0) return false; // already sent for this key

  try {
    const notifier = await router.notifierFor(alert.projectId);
    await notifier.send(alert);
  } catch (error) {
    // The ledger row exists but delivery failed; v1 logs and moves on.
    // Retry-on-failed-delivery is deliberately not built yet.
    console.error("alert delivery failed", error);
  }
  return true;
}
