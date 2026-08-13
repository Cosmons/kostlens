import "dotenv/config";
import { createDb } from "@kostlens/db";
import { ConsoleNotifier, type Notifier } from "./notifier.js";
import { CompositeNotifier, ResendNotifier, SlackNotifier } from "./channels.js";
import { watchPriceSync } from "./price-sync-watch.js";
import { recordJobRun } from "./heartbeat.js";

/**
 * Daily entry point: checks community price sources against the catalog
 * and notifies when there is anything to approve in /admin/price-sync.
 * Cron: once a day (e.g. 09:00), via `yarn workspace @kostlens/jobs watch-prices`.
 */
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}

const db = createDb(databaseUrl);

const channels: Notifier[] = [];
if (process.env.SLACK_WEBHOOK_URL) channels.push(new SlackNotifier(process.env.SLACK_WEBHOOK_URL));
if (process.env.RESEND_API_KEY && process.env.ALERT_EMAIL_FROM && process.env.ALERT_EMAIL_TO) {
  channels.push(
    new ResendNotifier({
      apiKey: process.env.RESEND_API_KEY,
      from: process.env.ALERT_EMAIL_FROM,
      to: process.env.ALERT_EMAIL_TO,
    }),
  );
}
const notifier = channels.length > 0 ? new CompositeNotifier(channels) : new ConsoleNotifier();

try {
  const result = await watchPriceSync(db, notifier, {
    // Escape hatches: PRICE_REVIEW_ABOVE sets the "large move" threshold,
    // PRICE_SETTLE_DAYS how long a large move must hold before applying.
    reviewAboveRatio: process.env.PRICE_REVIEW_ABOVE
      ? Number(process.env.PRICE_REVIEW_ABOVE)
      : undefined,
    settleDays: process.env.PRICE_SETTLE_DAYS
      ? Number(process.env.PRICE_SETTLE_DAYS)
      : undefined,
  });
  // `rejected` and `expired` are here because they are what the log did NOT say:
  // on the first production run the line printed "22 new applied" and nothing
  // about the 14 absurd rates closed out on the same pass. Finding out what had
  // happened meant going and querying the catalog from outside.
  console.log(
    result
      ? `price watch: ${result.addedApplied} new applied, ${result.changedApplied} changes applied, ` +
          `${result.changedHeld} settling, ${result.ambiguous} ambiguous, ` +
          `${result.rejected} rejected as implausible, ${result.expired} expired (source: ${result.source})`
      : "price watch: catalog is up to date",
  );
  /**
   * Recorded even when the catalog needed no change, because "no change" and
   * "did not run" produce the exact same absence of new rows in model_prices.
   * Without this beat there is no way to tell a quiet week in AI pricing from a
   * sync that died on Monday, and the second one poisons every cost in the
   * product without touching a single screen.
   */
  await recordJobRun(db, "price-watch", { ok: true, at: new Date() });
  process.exit(0);
} catch (error) {
  console.error("price watch failed (both sources unreachable?)", error);
  await recordJobRun(db, "price-watch", { ok: false, at: new Date(), error });
  process.exit(1);
}
