import { useCallback, useEffect, useState } from "react";
import { api, usd } from "../lib/api.js";
import { csvName, downloadCsv } from "../lib/csv.js";

/**
 * Our total against the provider's own, and the gap between them, out loud.
 *
 * Cost tools are judged on one question in the first minute: does your number
 * match what I was billed. The honest answer is "close, not equal", because
 * provider usage endpoints lag, aggregate and round differently from billing.
 *
 * Showing that gap ourselves is the entire point of the card. Hiding it until
 * it is zero means the person holding the card finds it on their own, and from
 * that moment they do not believe any other number on the screen either.
 *
 * WHY THE LISTS MATTER MORE THAN THE NUMBER. A difference with no explanation
 * is an accusation. So the card separates what we CHECKED and can rule out
 * from what could still account for it, and never invents a cause to look
 * thorough.
 *
 * WHAT THIS GAP IS NOT MADE OF, and the first version got this wrong: prices.
 * The connector brings the provider's TOKEN COUNTS and we price them with the
 * same catalog we price our own, project rate overrides included. So both
 * columns move together when a rate changes, and a negotiated discount cannot
 * open a gap between them. Naming discounts and credits here sent people
 * looking in the one place the answer could not be. Discounts and credits
 * explain the distance to the INVOICE, which is the footer's job, not this
 * list's.
 */
interface ProviderRow {
  provider: string;
  trackedUsd: number;
  reportedUsd: number;
  deltaUsd: number;
  deltaPct: number;
  lastSyncedAt: string | null;
  unpricedEvents: number;
  unpricedImportedRows: number;
  daysTracked: number;
  daysReported: number;
  events: number;
  /**
   * Null when the provider does not publish what it charged apart from the
   * token counts, which is every source except OpenAI today. Optional as well
   * as nullable: the browser keeps running the previous bundle through a
   * deploy, and this field did not exist in it.
   */
  billedUsd?: number | null;
  billedDeltaUsd?: number | null;
  /** False while their cost report still lags their usage report. */
  billedComplete?: boolean | null;
}

const LABEL: Record<string, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  claude_code: "Claude Code",
  cursor: "Cursor",
  github: "GitHub Copilot",
  google: "Google",
};

/**
 * "4 hours ago", because a reconcile with no age is not a reconcile.
 *
 * No timestamp does NOT mean "never synced". Removing a connection keeps the
 * history it already imported, on purpose, and a usage file dropped by hand
 * never had a connection at all. In both cases the number on the left is real
 * and simply has nobody left to refresh it, which is a different warning.
 */
function ago(iso: string | null): string {
  if (!iso) return "no live connection";
  const minutes = Math.floor((Date.now() - new Date(iso).getTime()) / 60000);
  if (minutes < 2) return "just now";
  if (minutes < 60) return `${minutes} minutes ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}

/** One closed month, for the trend under the current comparison. */
interface HistoryRow {
  month: string;
  provider: string;
  trackedUsd: number;
  reportedUsd: number;
  deltaUsd: number;
  deltaPct: number;
  /**
   * What the figures read when somebody signed the month off, or null if
   * nobody has. `movedSinceUsd` is the whole reason this exists: history is
   * repriced on purpose here, so a figure that was booked can change, and the
   * person who booked it has to be told rather than to find out in an audit.
   */
  closed: {
    trackedUsd: number;
    reportedUsd: number;
    deltaUsd: number;
    closedAt: string;
    closedBy: string;
    movedSinceUsd: number;
  } | null;
}

export function Reconcile({ projectId, month }: { projectId: string; month: string }) {
  const [rows, setRows] = useState<ProviderRow[] | null>(null);
  const [history, setHistory] = useState<HistoryRow[]>([]);
  const [closing, setClosing] = useState<string | null>(null);

  const loadHistory = useCallback(
    () =>
      api<{ months: HistoryRow[] }>(`/v1/projects/${projectId}/reconcile/history`).then((r) =>
        setHistory(r.months),
      ),
    [projectId],
  );

  const closeMonth = useCallback(
    async (month: string) => {
      setClosing(month);
      try {
        await api(`/v1/projects/${projectId}/reconcile/close`, {
          method: "POST",
          body: JSON.stringify({ month }),
        });
        await loadHistory();
      } finally {
        setClosing(null);
      }
    },
    [projectId, loadHistory],
  );

  const load = useCallback(async () => {
    const r = await api<{ providers: ProviderRow[] }>(
      `/v1/projects/${projectId}/reconcile?month=${month}`,
    );
    setRows(r.providers);
  }, [projectId, month]);

  useEffect(() => {
    // An extra panel must never take the page down with it.
    load().catch(() => setRows(null));
  }, [load]);

  useEffect(() => {
    // Separate from the month above on purpose: the trend covers CLOSED months
    // and does not change with the month picker, so refetching it every time
    // somebody moves that control would be work for an identical answer.
    loadHistory().catch(() => setHistory([]));
  }, [loadHistory]);

  // Nothing to reconcile until BOTH sides exist. One alone is not a gap, it is
  // a provider nobody connected, and an empty box asking to be explained is
  // worse than no box.
  if (!rows || rows.length === 0) return null;

  return (
    <div className="card">
      <div className="head">
        <div>
          <h2>Against the provider's own numbers</h2>
          <div className="sub">
            What we counted, what the provider's usage API reports for the same days, and the
            difference. Not the invoice: see the note below.
          </div>
        </div>
      </div>

      {rows.map((r) => {
        const exact = r.deltaUsd === 0;
        const periodsMatch = r.daysTracked === r.daysReported;
        return (
          <div key={r.provider} className="recon">
            <div className="recon-nums">
              <div>
                <div className="sub2">We counted</div>
                <div className="val">{usd(r.trackedUsd)}</div>
              </div>
              <div>
                <div className="sub2">{LABEL[r.provider] ?? r.provider} reports</div>
                <div className="val">{usd(r.reportedUsd)}</div>
              </div>
              <div>
                <div className="sub2">Difference</div>
                <div className={exact ? "val" : "val warn"}>
                  {exact ? usd(0) : `${r.deltaUsd > 0 ? "+" : "-"}${usd(Math.abs(r.deltaUsd))}`}
                  {!exact && (
                    <small> {r.deltaPct > 0 ? "+" : ""}{r.deltaPct.toFixed(1)}%</small>
                  )}
                </div>
              </div>
              {/**
               * What they say they CHARGED, and it belongs beside the other two
               * rather than instead of them.
               *
               * The two columns to the left are both priced by our catalog, so
               * neither can ever disagree with us about a rate: that gap is
               * token counts. This one is the provider's own money, so it is
               * the only number on the screen that can catch a wrong rate.
               *
               * Hidden entirely when the provider does not publish it, because
               * an empty column reads as zero and zero reads as "they charged
               * nothing", which is a discrepancy invented out of a missing
               * feature.
               */}
              {r.billedUsd != null && (
                <div>
                  <div className="sub2">They billed</div>
                  <div className="val">{usd(r.billedUsd)}</div>
                </div>
              )}
              <div>
                <div className="sub2">Last reconciled</div>
                <div className="val small">{ago(r.lastSyncedAt)}</div>
              </div>
            </div>

            {r.billedUsd != null && (
              <div className="sub" style={{ marginTop: 10 }}>
                {r.billedComplete === false ? (
                  <>
                    Their cost report still covers less of the period than their usage
                    report does. It settles a few hours behind, so treat the billed column
                    as incomplete until both cover the same days.
                  </>
                ) : r.billedDeltaUsd === 0 ? (
                  <>
                    <b>Our figure matches what {LABEL[r.provider] ?? r.provider} billed, to
                    the cent.</b> This is the only comparison on the card that can catch a
                    wrong rate: the two columns on the left are both priced from the same
                    catalog, so a rate error would move them together and cancel out.
                  </>
                ) : (
                  <>
                    Our figure differs from what they billed by{" "}
                    <b>
                      {r.billedDeltaUsd! > 0 ? "+" : "-"}
                      {usd(Math.abs(r.billedDeltaUsd!))}
                    </b>
                    . Unlike the difference above, this one CAN be a rate: the billed column
                    is their money, not our catalog. Worth checking the models on this
                    account against the rate we hold for them.
                  </>
                )}
              </div>
            )}

            {exact ? (
              <div className="sub" style={{ marginTop: 10 }}>
                The two agree to the cent for these {r.daysReported} day
                {r.daysReported === 1 ? "" : "s"}. That is the best case, and it is not the
                normal one: an account with a negotiated discount or applied credits will
                differ, and that difference is not an error.
              </div>
            ) : (
              <div className="recon-why">
                <div>
                  <div className="sub2">Checked, and ruled out</div>
                  <ul>
                    <li>
                      {r.unpricedEvents === 0
                        ? `Every one of the ${r.events.toLocaleString("en-US")} calls we tracked has a price`
                        : `${r.unpricedEvents.toLocaleString("en-US")} calls have no published price yet and counted as $0, so our number is LOW by at least that much`}
                    </li>
                    <li>
                      {periodsMatch
                        ? `Both sides cover the same ${r.daysTracked} day${r.daysTracked === 1 ? "" : "s"}`
                        : `We have ${r.daysTracked} day${r.daysTracked === 1 ? "" : "s"} and they report ${r.daysReported}, so part of the gap is days one side has not seen`}
                    </li>
                    <li>
                      {r.unpricedImportedRows === 0
                        ? "Everything imported from them is priced"
                        : `${r.unpricedImportedRows} imported rows have no price in our catalog`}
                    </li>
                  </ul>
                </div>
                {/* Two of these three have an answer and one does not, and
                    saying which is which is the difference between a dead end
                    and a next step. A negotiated rate is a RATE, so there is a
                    field for it. A credit is a lump sum taken off the invoice,
                    not a price, so there is nothing to type and pretending
                    otherwise would be worse than admitting it. */}
                <div>
                  <div className="sub2">What can still explain it</div>
                  <ul>
                    <li>
                      Their usage endpoint settling. The most recent days keep moving after
                      they are first published, so a gap today can close on its own tomorrow.
                    </li>
                    <li>
                      Calls that reached us but not them under this name. An OpenAI-compatible
                      vendor tagged as <code>openai</code> in the SDK is billed by someone
                      else, and their report will never contain it.
                    </li>
                    <li>
                      Cached and written tokens landing on a different line on each side, which
                      moves the total even when the number of calls agrees.
                    </li>
                  </ul>
                  <div className="sub2" style={{ marginTop: 12 }}>Not the price</div>
                  <ul>
                    <li>
                      The first two columns are priced by the same catalog, and by your own
                      rates if you set any. A discount moves both by the same amount, so it
                      cannot open a gap here. What differs between them is the token counts
                      each side saw.
                    </li>
                    {r.billedUsd != null && (
                      <li>
                        The billed column is the exception, and the only figure here that does
                        not pass through our catalog. If our rate for a model were wrong, this
                        is the number that would say so.
                      </li>
                    )}
                  </ul>
                </div>
              </div>
            )}
          </div>
        );
      })}

      {/**
       * The trend, and the reason the card is worth more than a curiosity.
       *
       * One delta answers "is today right". A row of closed months answers "is
       * this drifting", which is the question somebody closing the books
       * actually has. It is not a paid feature and must never become one: the
       * pricing page promises plans buy capacity and history rather than
       * features, so what limits this is the plan's retention window. Free
       * reads a week, Pro three months, Scale thirteen. The rollups behind it
       * are kept forever for everyone, so a wider window shows history that was
       * already there instead of starting to collect.
       */}
      {history.length > 0 && (
        <>
          <div className="head" style={{ margin: "18px 2px 8px" }}>
            <div className="sub2">Closed months</div>
            {/* The last step of a cost tool's job is the number reaching the
                spreadsheet of whoever approves the budget, and for a
                reconciliation that person IS the audience: nobody closes a
                month inside somebody else's dashboard. Raw numbers, not the
                formatted strings on screen, because a spreadsheet has to be
                able to add them up. */}
            <button
              className="btn ghost small"
              onClick={() =>
                downloadCsv(
                  csvName("reconciliation"),
                  [
                    { header: "Month", value: (h: HistoryRow) => h.month },
                    { header: "Provider", value: (h: HistoryRow) => LABEL[h.provider] ?? h.provider },
                    { header: "We counted (USD)", value: (h: HistoryRow) => h.trackedUsd },
                    { header: "Provider reported (USD)", value: (h: HistoryRow) => h.reportedUsd },
                    { header: "Difference (USD)", value: (h: HistoryRow) => h.deltaUsd },
                    { header: "Difference (%)", value: (h: HistoryRow) => h.deltaPct },
                    // The sign-off travels with the figures: a spreadsheet
                    // that carries the numbers and not who approved them is
                    // the document an auditor cannot use.
                    { header: "Signed off at (USD)", value: (h: HistoryRow) => h.closed?.trackedUsd ?? "" },
                    { header: "Signed off on", value: (h: HistoryRow) => h.closed?.closedAt.slice(0, 10) ?? "" },
                    { header: "Signed off by", value: (h: HistoryRow) => h.closed?.closedBy ?? "" },
                    { header: "Moved since (USD)", value: (h: HistoryRow) => h.closed?.movedSinceUsd ?? "" },
                  ],
                  history,
                )
              }
            >
              Download CSV
            </button>
          </div>
          <div className="tbl-scroll">
            <table>
              <thead>
                <tr>
                  <th>Month</th>
                  <th>Provider</th>
                  <th>We counted</th>
                  <th>They reported</th>
                  <th>Difference</th>
                  <th>Signed off</th>
                </tr>
              </thead>
              <tbody>
                {history.map((h) => (
                  <tr key={`${h.month}/${h.provider}`}>
                    <td className="cust">{h.month}</td>
                    <td>{LABEL[h.provider] ?? h.provider}</td>
                    <td>{usd(h.trackedUsd)}</td>
                    <td>{usd(h.reportedUsd)}</td>
                    <td className={h.deltaUsd === 0 ? undefined : "warn"}>
                      {h.deltaUsd === 0
                        ? usd(0)
                        : `${h.deltaUsd > 0 ? "+" : "-"}${usd(Math.abs(h.deltaUsd))} · ${h.deltaPct > 0 ? "+" : ""}${h.deltaPct.toFixed(1)}%`}
                    </td>
                    <td>
                      {!h.closed ? (
                        <button
                          className="btn ghost small"
                          disabled={closing === h.month}
                          onClick={() => void closeMonth(h.month)}
                        >
                          {closing === h.month ? "Closing..." : "Close month"}
                        </button>
                      ) : h.closed.movedSinceUsd === 0 ? (
                        <span className="sub2">
                          {new Date(h.closed.closedAt).toLocaleDateString()} · {h.closed.closedBy}
                        </span>
                      ) : (
                        /* The one case this whole table exists for: a figure
                           that was already booked has changed since. Not an
                           error, and not something to hide either: the person
                           needs the exact amount to adjust in their own books. */
                        <span className="warn">
                          Moved {h.closed.movedSinceUsd > 0 ? "+" : "-"}
                          {usd(Math.abs(h.closed.movedSinceUsd))} since{" "}
                          {new Date(h.closed.closedAt).toLocaleDateString()}
                          <br />
                          <span className="sub2">
                            signed off at {usd(h.closed.trackedUsd)} by {h.closed.closedBy}
                          </span>
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="fine" style={{ marginTop: 8 }}>
            Closed months only: the current one is still moving on both sides. How far back this
            goes is your plan's history window, and the daily figures behind it are kept for every
            plan, so a longer window shows months that are already recorded.
          </div>
        </>
      )}

      <div className="fine" style={{ marginTop: 12 }}>
        Both figures above describe <b>usage</b>. Your invoice describes what you owe, which is
        that usage minus whatever your contract and your credits take off it. So an invoice
        lower than both numbers here is normal and means neither of them is wrong. When the
        invoice disagrees with anything on this screen, the invoice is the one that counts.
      </div>
    </div>
  );
}
