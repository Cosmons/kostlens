import { eq } from "drizzle-orm";
import { projects, type Db } from "@kostlens/db";
import { renderEmail } from "@kostlens/shared";
import {
  ConsoleNotifier,
  type AlertKind,
  type AlertPayload,
  type AlertRouter,
  type MailPayload,
  type Notifier,
} from "./notifier.js";

/**
 * Delivery channels. Both are plain HTTPS with an injectable fetch -
 * accounts/keys arrive later via env, code is done and tested now.
 */

export class SlackNotifier implements Notifier {
  constructor(
    private readonly webhookUrl: string,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  async send(alert: AlertPayload): Promise<void> {
    const res = await this.fetchFn(this.webhookUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: `*${alert.title}*\n${alert.body}` }),
    });
    if (!res.ok) throw new Error(`Slack webhook failed: HTTP ${res.status}`);
  }
}

export interface ResendOptions {
  apiKey: string;
  from: string;
  to: string;
  fetchFn?: typeof fetch;
}

export class ResendNotifier implements Notifier {
  constructor(private readonly options: ResendOptions) {}

  // MailPayload, not AlertPayload: this channel only uses subject and body, so it
  // also accepts messages that do not belong to a project.
  async send(alert: MailPayload): Promise<void> {
    const res = await (this.options.fetchFn ?? fetch)("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.options.apiKey}`,
        "content-type": "application/json",
      },
      // The same template as the account emails. Here the brand matters MORE,
      // not less: "your spend passed $2,000" with no recognisable sender is
      // exactly the shape of a scam, and a warning people ignore is a warning
      // that does not exist. The text version still goes along with it.
      //
      // The body arrives already split into lines by the jobs; each one becomes a
      // paragraph so it does not turn into one airless block of HTML.
      body: JSON.stringify({
        from: this.options.from,
        to: [this.options.to],
        subject: alert.title,
        ...renderEmail({
          heading: alert.title,
          paragraphs: alert.body.split("\n\n").filter((p) => p.trim().length > 0),
        }),
      }),
    });
    if (!res.ok) throw new Error(`Resend failed: HTTP ${res.status}`);
  }
}

/** Fans out to every configured channel; one failing channel never blocks another. */
export class CompositeNotifier implements Notifier {
  constructor(private readonly notifiers: Notifier[]) {}

  async send(alert: AlertPayload): Promise<void> {
    const results = await Promise.allSettled(this.notifiers.map((n) => n.send(alert)));
    for (const result of results) {
      if (result.status === "rejected") console.error("notifier failed", result.reason);
    }
  }
}

/**
 * Wraps a channel so it only ever receives certain kinds of alert.
 *
 * This is how a second recipient gets ONE message instead of all of them,
 * without turning the router inside out: the destination stays a plain
 * Notifier, and what it is allowed to hear is decided here, in one place that
 * can be read in five seconds.
 *
 * The alternative was a `notifierFor(projectId, kind)` signature, which sounds
 * tidier and is worse: the router caches one notifier per project, and adding
 * the kind to that key rebuilds and re-reads the row for every kind of alert a
 * project gets in a pass.
 */
export class OnlyKinds implements Notifier {
  constructor(
    private readonly inner: Notifier,
    private readonly kinds: ReadonlySet<AlertKind>,
  ) {}

  async send(alert: AlertPayload): Promise<void> {
    if (!this.kinds.has(alert.kind)) return;
    await this.inner.send(alert);
  }
}

/**
 * What the finance address hears: the two alerts about closing a month, and
 * nothing else.
 *
 * Both are addressed to the same person for the same reason. One says the
 * month about to be signed does not agree with the provider; the other says a
 * month already signed has moved since. Every other alert here (a spike, a
 * budget, a broken key, a ceiling) is something an engineer acts on, and
 * finance can do nothing with it except learn to mute the sender.
 *
 * See projects.financeEmail in the schema for why this is a fixed rule rather
 * than something the customer configures. The field's label states this set
 * literally, so the person typing an address there already knows what arrives:
 * WIDENING THIS SET MEANS EDITING THAT LABEL TOO.
 */
export const FINANCE_ALERT_KINDS: ReadonlySet<AlertKind> = new Set<AlertKind>([
  "reconcile_drift",
  "month_moved",
]);

export interface ProjectAlertRouterOptions {
  /**
   * The Resend ACCOUNT is ours (operator-level); only the recipient comes
   * from the project. Absent = e-mail alerts stay off everywhere.
   */
  resend?: { apiKey: string; from: string };
  fetchFn?: typeof fetch;
}

/**
 * Routes each alert to the destination configured on ITS project
 * (projects.alert_email / projects.slack_webhook_url). Unset project =
 * console, never a shared inbox: with two customers a global fallback
 * leaks project names and spend across tenants.
 *
 * The per-run cache is deliberate: a job pass alerts a handful of
 * projects and must not re-read the row for each one.
 */
export class ProjectAlertRouter implements AlertRouter {
  private cache = new Map<string, Notifier>();

  constructor(
    private readonly db: Db,
    private readonly options: ProjectAlertRouterOptions = {},
  ) {}

  async notifierFor(projectId: string): Promise<Notifier> {
    const hit = this.cache.get(projectId);
    if (hit) return hit;

    const [row] = await this.db
      .select({
        alertEmail: projects.alertEmail,
        financeEmail: projects.financeEmail,
        slackWebhookUrl: projects.slackWebhookUrl,
      })
      .from(projects)
      .where(eq(projects.id, projectId));

    const channels: Notifier[] = [];
    if (row?.slackWebhookUrl) {
      channels.push(new SlackNotifier(row.slackWebhookUrl, this.options.fetchFn ?? fetch));
    }
    if (row?.alertEmail && this.options.resend) {
      channels.push(
        new ResendNotifier({
          apiKey: this.options.resend.apiKey,
          from: this.options.resend.from,
          to: row.alertEmail,
          fetchFn: this.options.fetchFn,
        }),
      );
    }
    // Added to the list, not swapped into it: whoever gets the engineering
    // alerts keeps getting this one too. A gap between our figure and the
    // provider's is usually missing instrumentation, and finance cannot fix
    // that. See FINANCE_ALERT_KINDS for what actually gets through.
    if (row?.financeEmail && this.options.resend) {
      channels.push(
        new OnlyKinds(
          new ResendNotifier({
            apiKey: this.options.resend.apiKey,
            from: this.options.resend.from,
            to: row.financeEmail,
            fetchFn: this.options.fetchFn,
          }),
          FINANCE_ALERT_KINDS,
        ),
      );
    }

    const notifier = channels.length > 0 ? new CompositeNotifier(channels) : new ConsoleNotifier();
    this.cache.set(projectId, notifier);
    return notifier;
  }
}
