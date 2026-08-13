import { and, eq, gte, inArray, lt, sql } from "drizzle-orm";
import { importedUsageDaily, monthCloses, projects, usageDaily, type Db } from "@kostlens/db";
import { dispatchAlert, type AlertRouter } from "./notifier.js";

/**
 * Tells somebody when our number and the provider's stop agreeing.
 *
 * The card on the Overview answers the question for whoever opens it. Nobody in
 * finance opens it: they close a month, once, and they need to be told before
 * that, not to go looking. A drift that only exists on a screen is a drift
 * discovered by the customer, and by then it is not information, it is a
 * complaint.
 *
 * WHAT IS COMPARED. The closed month, per provider, on both sides: what we
 * counted from the SDK, telemetry and imports, against what the provider's own
 * usage API reported for the same days. Both are priced by the same catalog, so
 * a difference here is a difference in TOKEN COUNTS, never in rates.
 *
 * WHEN IT FIRES, and every rule below exists to keep it from crying wolf:
 *
 * - Only on a CLOSED month. The current one is still arriving on both sides and
 *   its gap changes by itself every hour, which is the definition of a number
 *   nobody should be woken up for.
 * - Both sides must exist. One alone is not a gap, it is a provider nobody
 *   connected.
 * - Relative AND absolute. A 40% gap on $3 is arithmetic, not money; a $50 gap
 *   on $10,000 is money even though it is half a percent. Requiring both keeps
 *   the first quiet and lets the second through.
 * - Once per month per provider, by dedupe key. This job runs every five
 *   minutes, and an alert that repeats for thirty days teaches people to
 *   filter the sender.
 */
const DRIFT_PCT = 5;
/** Below this the percentage is noise, whatever it says. */
const MIN_ABS_USD = 25;

export async function checkReconcileDrift(
  db: Db,
  router: AlertRouter,
  now: Date,
): Promise<number> {
  // The month that has just ended. Running on the 1st reports December; running
  // on the 20th still reports the previous month, and the dedupe key means the
  // person hears about it exactly once either way.
  const firstOfThisMonth = `${now.toISOString().slice(0, 7)}-01`;
  const previous = new Date(`${firstOfThisMonth}T00:00:00Z`);
  previous.setUTCMonth(previous.getUTCMonth() - 1);
  const month = previous.toISOString().slice(0, 7);
  const from = `${month}-01`;

  const [tracked, reported] = await Promise.all([
    db
      .select({
        projectId: usageDaily.projectId,
        provider: usageDaily.provider,
        costUsd: sql<string>`sum(${usageDaily.costUsd})`,
      })
      .from(usageDaily)
      .where(and(gte(usageDaily.day, from), lt(usageDaily.day, firstOfThisMonth)))
      .groupBy(usageDaily.projectId, usageDaily.provider),
    db
      .select({
        projectId: importedUsageDaily.projectId,
        provider: importedUsageDaily.provider,
        costUsd: sql<string>`sum(${importedUsageDaily.costUsd})`,
        /**
         * What the provider says it CHARGED, when it publishes that apart from
         * the token counts. NULL sums to NULL, so a provider with no cost
         * report comes back null instead of a confident zero.
         */
        billedUsd: sql<string | null>`sum(${importedUsageDaily.billedUsd})`,
        billedRows: sql<string>`count(${importedUsageDaily.billedUsd})`,
        rows: sql<string>`count(*)`,
      })
      .from(importedUsageDaily)
      .where(
        and(gte(importedUsageDaily.day, from), lt(importedUsageDaily.day, firstOfThisMonth)),
      )
      .groupBy(importedUsageDaily.projectId, importedUsageDaily.provider),
  ]);

  const pairs = new Map<
    string,
    {
      projectId: string;
      provider: string;
      ours: number;
      theirs: number;
      /** Null until a provider that publishes a cost report contributes one. */
      billed: number | null;
      billedRows: number;
      reportedRows: number;
    }
  >();
  const slot = (projectId: string, provider: string) => {
    const key = `${projectId}|${provider}`;
    const found = pairs.get(key);
    if (found) return found;
    const fresh = {
      projectId,
      provider,
      ours: 0,
      theirs: 0,
      billed: null as number | null,
      billedRows: 0,
      reportedRows: 0,
    };
    pairs.set(key, fresh);
    return fresh;
  };
  for (const t of tracked) slot(t.projectId, t.provider).ours += Number(t.costUsd);
  // Claude Code is billed by Anthropic and telemetry already files it there.
  for (const r of reported) {
    const s = slot(r.projectId, r.provider === "claude_code" ? "anthropic" : r.provider);
    s.theirs += Number(r.costUsd);
    s.reportedRows += Number(r.rows);
    if (r.billedUsd !== null) {
      s.billed = (s.billed ?? 0) + Number(r.billedUsd);
      s.billedRows += Number(r.billedRows);
    }
  }

  const drifting = [...pairs.values()].filter((p) => {
    if (p.ours <= 0 || p.theirs <= 0) return false;
    const gap = Math.abs(p.ours - p.theirs);
    return gap >= MIN_ABS_USD && (gap / p.theirs) * 100 >= DRIFT_PCT;
  });
  const nameOf = new Map<string, string>();
  // NOT an early return when this is empty, which is what the first version
  // did. Token counts agreeing exactly while the RATE is wrong is the whole
  // reason the billed check exists, and it is the likeliest shape of the
  // failure: both sides count the same tokens because both read the same
  // report. Returning here skipped the check in precisely that case.
  if (drifting.length === 0) return checkBilledDrift(db, router, pairs, month, nameOf);

  for (const p of await db
    .select({ id: projects.id, name: projects.name })
    .from(projects)
    .where(inArray(projects.id, [...new Set(drifting.map((d) => d.projectId))]))) {
    nameOf.set(p.id, p.name);
  }

  let sent = 0;
  for (const d of drifting) {
    const gap = d.ours - d.theirs;
    const pct = (Math.abs(gap) / d.theirs) * 100;
    const wentOut = await dispatchAlert(db, router, {
      projectId: d.projectId,
      kind: "reconcile_drift",
      dedupeKey: `reconcile:${month}:${d.provider}`,
      title: `${month} does not reconcile on ${nameOf.get(d.projectId) ?? "your project"}`,
      // The body names both numbers and the direction, the same way the
      // anomaly alert does: an alert that says "there is a problem" without
      // saying which two figures disagree makes someone go and find them.
      body:
        `For ${month} we counted $${d.ours.toFixed(2)} of ${d.provider} spend and their usage API ` +
        `reports $${d.theirs.toFixed(2)}. That is $${Math.abs(gap).toFixed(2)} ` +
        `${gap > 0 ? "more" : "less"} on our side, ${pct.toFixed(1)}% of theirs. ` +
        `Both figures use the same prices, so the difference is in the token counts, not the rates. ` +
        `The Overview shows what was already ruled out.`,
    });
    if (wentOut) sent += 1;
  }
  return sent + (await checkBilledDrift(db, router, pairs, month, nameOf));
}

/**
 * Our figure against what the provider says it CHARGED, which is the only
 * comparison in the product that can catch a wrong RATE.
 *
 * The alert above compares two numbers that are both priced by our catalog, and
 * it says so in its own body: the gap there is token counts, never rates. So
 * until today nothing anywhere could tell anyone that a rate was wrong. That
 * hole closed when the OpenAI cost report started being read.
 *
 * It gets an alert rather than only a screen for the reason this file already
 * gives about the other one: "a drift that only exists on a screen is a drift
 * discovered by the customer, and by then it is not information, it is a
 * complaint." A wrong rate is worse than a wrong token count, so it earns the
 * same treatment rather than less.
 *
 * The thresholds are the SAME two, deliberately. Inventing a second pair would
 * be guessing at a number nobody has measured, and a rate error large enough to
 * matter clears 5% easily.
 *
 * Skipped while the cost report still covers less of the month than the usage
 * report does. That lag is ours, not a discrepancy, and waking somebody over it
 * is how an alert stops being read.
 */
async function checkBilledDrift(
  db: Db,
  router: AlertRouter,
  pairs: Map<
    string,
    {
      projectId: string;
      provider: string;
      ours: number;
      billed: number | null;
      billedRows: number;
      reportedRows: number;
    }
  >,
  month: string,
  nameOf: Map<string, string>,
): Promise<number> {
  const off = [...pairs.values()].filter((p) => {
    if (p.billed === null || p.billed <= 0 || p.ours <= 0) return false;
    if (p.billedRows < p.reportedRows) return false;
    const gap = Math.abs(p.ours - p.billed);
    return gap >= MIN_ABS_USD && (gap / p.billed) * 100 >= DRIFT_PCT;
  });
  if (off.length === 0) return 0;

  // Only fetched when there is something to say, and only for names the caller
  // did not already look up.
  const missing = [...new Set(off.map((d) => d.projectId))].filter((id) => !nameOf.has(id));
  if (missing.length > 0) {
    for (const p of await db
      .select({ id: projects.id, name: projects.name })
      .from(projects)
      .where(inArray(projects.id, missing))) {
      nameOf.set(p.id, p.name);
    }
  }

  let sent = 0;
  for (const d of off) {
    const billed = d.billed!;
    const gap = d.ours - billed;
    const pct = (Math.abs(gap) / billed) * 100;
    const wentOut = await dispatchAlert(db, router, {
      projectId: d.projectId,
      kind: "reconcile_drift",
      // Its own key, so it never silences or is silenced by the token-count
      // alert for the same month and provider. They can both be true.
      dedupeKey: `billed:${month}:${d.provider}`,
      title: `${month} does not match what ${d.provider} billed on ${nameOf.get(d.projectId) ?? "your project"}`,
      body:
        `For ${month} we counted $${d.ours.toFixed(2)} of ${d.provider} spend and ${d.provider} ` +
        `billed $${billed.toFixed(2)}. That is $${Math.abs(gap).toFixed(2)} ` +
        `${gap > 0 ? "more" : "less"} on our side, ${pct.toFixed(1)}% of theirs. ` +
        `Unlike the token-count alert, this one CAN be a rate: their billed figure is the only ` +
        `number here that does not come from our price catalog. Worth checking the models on ` +
        `this account against the rates we hold, and setting your own under Your rates if you ` +
        `have negotiated terms. It is still not the invoice: a discount or an applied credit ` +
        `lands on the bill and not in their cost report.`,
    });
    if (wentOut) sent += 1;
  }
  return sent;
}

/**
 * Below this a signed figure has not really moved. Deliberately far lower than
 * DRIFT_PCT above, and with no percentage test at all, because the two are not
 * the same question.
 *
 * The drift check asks "is this signal or noise", so it needs a floor big
 * enough to stay quiet. This one asks "does the ledger still match", about a
 * number that is ALREADY in the company's books with somebody's name on it.
 * There is no percentage of a reported figure that is acceptably wrong; there
 * is only an amount too small to be worth an e-mail, and this is it.
 */
const MOVED_MIN_USD = 5;

/**
 * Tells whoever signed a month off that the figure they signed has changed.
 *
 * Closing a month deliberately does NOT freeze it: the price backfill keeps
 * repricing old events as the catalog corrects a rate, and a late import still
 * lands. That is right, and it is exactly why this job has to exist. The whole
 * purpose of signing off is that nobody looks at that month again, so a screen
 * saying "moved +$140 since you closed it" is read by no one.
 *
 * The dedupe key carries the SIGNATURE, not just the month. One alert per
 * sign-off: if the person looks, agrees and closes the month again, closedAt
 * changes and the next move is worth telling them about too. Without that, a
 * month could only ever surprise somebody once in its life.
 *
 * It reads `usage_daily`, which is kept forever on every plan, so this keeps
 * working on months whose raw events have long since been purged.
 */
export async function checkClosedMonthsMoved(db: Db, router: AlertRouter): Promise<number> {
  const closed = await db
    .select({
      projectId: monthCloses.projectId,
      month: monthCloses.month,
      provider: monthCloses.provider,
      trackedUsd: monthCloses.trackedUsd,
      closedAt: monthCloses.closedAt,
      closedBy: monthCloses.closedBy,
    })
    .from(monthCloses);
  if (closed.length === 0) return 0;

  // One query for every closed month rather than one per row: a customer with
  // thirteen months times four providers is fifty-two round trips otherwise,
  // every pass, to learn that nothing changed.
  const months = [...new Set(closed.map((c) => c.month))].sort();
  const earliest = `${months[0]!}-01`;
  // The first day of the month AFTER the newest closed one, exclusive. Not
  // "-31": the column is a real Postgres date and '2026-02-31' is not one, so
  // that comparison is an error at query time, not a row that fails to match.
  const afterLatest = new Date(`${months[months.length - 1]!}-01T00:00:00Z`);
  afterLatest.setUTCMonth(afterLatest.getUTCMonth() + 1);

  const current = await db
    .select({
      projectId: usageDaily.projectId,
      month: sql<string>`to_char(${usageDaily.day}, 'YYYY-MM')`,
      provider: usageDaily.provider,
      costUsd: sql<string>`sum(${usageDaily.costUsd})`,
    })
    .from(usageDaily)
    .where(
      and(
        inArray(usageDaily.projectId, [...new Set(closed.map((c) => c.projectId))]),
        gte(usageDaily.day, earliest),
        lt(usageDaily.day, afterLatest.toISOString().slice(0, 10)),
      ),
    )
    .groupBy(usageDaily.projectId, sql`to_char(${usageDaily.day}, 'YYYY-MM')`, usageDaily.provider);

  const nowByKey = new Map<string, number>();
  for (const row of current) {
    nowByKey.set(`${row.projectId}|${row.month}|${row.provider}`, Number(row.costUsd));
  }

  const moved = closed
    .map((c) => ({
      ...c,
      signed: Number(c.trackedUsd),
      reads: nowByKey.get(`${c.projectId}|${c.month}|${c.provider}`) ?? 0,
    }))
    .filter((c) => Math.abs(c.reads - c.signed) >= MOVED_MIN_USD);
  if (moved.length === 0) return 0;

  const named = await db
    .select({ id: projects.id, name: projects.name })
    .from(projects)
    .where(inArray(projects.id, [...new Set(moved.map((m) => m.projectId))]));
  const nameOf = new Map(named.map((p) => [p.id, p.name]));

  let sent = 0;
  for (const m of moved) {
    const gap = m.reads - m.signed;
    const wentOut = await dispatchAlert(db, router, {
      projectId: m.projectId,
      kind: "month_moved",
      dedupeKey: `close-moved:${m.month}:${m.provider}:${m.closedAt.toISOString()}`,
      title: `${m.month} moved after it was signed off on ${nameOf.get(m.projectId) ?? "your project"}`,
      body:
        `${m.closedBy} signed off ${m.month} for ${m.provider} at $${m.signed.toFixed(2)}. ` +
        `It now reads $${m.reads.toFixed(2)}, ${gap > 0 ? "up" : "down"} $${Math.abs(gap).toFixed(2)}.\n\n` +
        `Nothing is broken. Closing a month records the figure, it does not freeze it, so ` +
        `repricing an old event against a corrected rate or a late import from the provider ` +
        `both move it. This exists so the change reaches whoever reported the first number, ` +
        `instead of waiting on the screen for somebody to go back and look.\n\n` +
        `Closing ${m.month} again signs off the new figure and arms this for the next move.`,
    });
    if (wentOut) sent += 1;
  }
  return sent;
}
