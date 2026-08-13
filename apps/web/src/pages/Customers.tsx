import { Fragment, useEffect, useMemo, useState } from "react";
import { useOutletContext } from "react-router-dom";
import { api, usd, compact } from "../lib/api.js";
import { readGap, type AttributionGap } from "../lib/attribution.js";
import { csvName, downloadCsv } from "../lib/csv.js";
import { PeriodTabs, periodRange, type PeriodKey } from "../components/Period.js";
import type { ShellContext } from "../components/Shell.js";
import { SkeletonRows } from "../components/Skeleton.js";
import { LoadFailed, NoMatch } from "../components/Empty.js";
import { useToast } from "../components/Toast.js";

interface UserRow {
  endUserId: string;
  costUsd: number;
  events: number;
}

/**
 * The tag keys that DID arrive, printed back when none of them was `endUserId`.
 *
 * "Add the endUserId tag" is the right answer for somebody who tagged nothing,
 * and the wrong one for somebody who tagged `end_user_id`. That person knows
 * they added it, so the screen reads as broken rather than as instructive, and
 * there is nowhere for them to go. Seeing their own key printed back is the
 * whole fix.
 *
 * Renders inline, because NoMatch already wraps its children in a paragraph and
 * a paragraph inside a paragraph is not valid HTML. Renders nothing at all when
 * no tag arrived, since then the sentence above is already the full answer.
 */
function TagKeyList({ keys }: { keys: string[] }) {
  return (
    <>
      {keys.map((k, i) => (
        <Fragment key={k}>
          {i > 0 ? ", " : ""}
          <code>{k}</code>
        </Fragment>
      ))}
    </>
  );
}

function TagKeysSeen({ keys }: { keys: string[] }) {
  if (keys.length === 0) return null;
  return (
    <>
      {" "}
      Tags did arrive on those calls, under these keys: <TagKeyList keys={keys} />. Reserved keys
      are case sensitive, so <code>end_user_id</code> is kept as an ordinary custom tag and never
      reaches this page.
    </>
  );
}

export function Customers() {
  const { projectId, reportLoaded } = useOutletContext<ShellContext>();
  const toast = useToast();
  const [period, setPeriod] = useState<PeriodKey>("month");
  const [rows, setRows] = useState<UserRow[]>([]);
  const [gap, setGap] = useState<AttributionGap>({
    total: 0,
    unattributed: 0,
    previousTotal: null,
    previousUnattributed: null,
  });
  const [search, setSearch] = useState("");
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const [nonce, setNonce] = useState(0);
  /**
   * Tag keys that DID arrive, sent only when the ranking is empty.
   *
   * Empty for anyone whose ranking has rows, and empty for an old API that
   * does not send the field, which is why it defaults rather than being
   * required: the browser keeps running the previous bundle through a deploy.
   */
  const [tagKeys, setTagKeys] = useState<string[]>([]);

  useEffect(() => {
    let alive = true;
    setState("loading");
    const { from, to } = periodRange(period);
    const params = new URLSearchParams({ limit: "200" });
    if (from) params.set("from", from);
    if (to) params.set("to", to);
    api<{
      users: UserRow[];
      totalUsd: number;
      unattributedUsd: number;
      tagKeysSeen?: string[];
      previousTotalUsd?: number | null;
      previousUnattributedUsd?: number | null;
    }>(`/v1/projects/${projectId}/users?${params}`)
      .then((r) => {
        if (!alive) return;
        setRows(r.users);
        setGap({
          total: r.totalUsd,
          unattributed: r.unattributedUsd,
          previousTotal: r.previousTotalUsd ?? null,
          previousUnattributed: r.previousUnattributedUsd ?? null,
        });
        setTagKeys(r.tagKeysSeen ?? []);
        setState("ready");
        reportLoaded();
      })
      .catch(() => alive && setState("error"));
    return () => {
      alive = false;
    };
  }, [projectId, period, nonce, reportLoaded]);

  /**
   * The search predicate, built FROM `search` rather than closing over it.
   *
   * It used to be a plain function declared in the component body and passed to
   * `useMemo`, whose dependency array then listed `search` instead of the
   * function. That happened to behave correctly, and it is not something a
   * reader or a linter can verify without following the closure by hand: the
   * memo's stated dependencies did not match what it actually used. Written
   * this way the chain is visible, and the CSV export below shares the same
   * predicate instead of keeping a second copy of the rule.
   */
  const matches = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return (r: UserRow) => !needle || r.endUserId.toLowerCase().includes(needle);
  }, [search]);
  const filtered = useMemo(() => rows.filter(matches), [rows, matches]);

  /** The server's ceiling. Hitting it is the only case where the file comes out short. */
  const EXPORT_LIMIT = 5000;
  const [exporting, setExporting] = useState(false);

  async function exportCsv() {
    setExporting(true);
    try {
      const { from, to } = periodRange(period);
      const params = new URLSearchParams({ limit: String(EXPORT_LIMIT) });
      if (from) params.set("from", from);
      if (to) params.set("to", to);
      const { users } = await api<{ users: UserRow[] }>(
        `/v1/projects/${projectId}/users?${params}`,
      );
      const selected = users.filter(matches);
      downloadCsv(
        csvName("customers"),
        [
          { header: "Customer", value: (r: UserRow) => r.endUserId },
          { header: "Cost (USD)", value: (r: UserRow) => r.costUsd },
          { header: "Events", value: (r: UserRow) => r.events },
        ],
        selected,
      );
      // Say when the file is NOT the whole list. Silence here would mean the person's
      // spreadsheet closing on a total smaller than the invoice, with no clue why.
      if (users.length >= EXPORT_LIMIT) {
        toast.error(
          `Exported the top ${EXPORT_LIMIT.toLocaleString("en-US")} customers by cost. There are more in this period.`,
        );
      }
    } catch {
      toast.error("Couldn't build the file. Try again.");
    } finally {
      setExporting(false);
    }
  }
  const total = rows.reduce((s, r) => s + r.costUsd, 0);
  const max = Math.max(...rows.map((r) => r.costUsd), 0.000001);

  // Both rules for when this box speaks live in one tested function, because
  // the way they fail is by going quiet, which looks the same as good news.
  const { show: showGap, share, previousShare, moved } = readGap(gap);

  return (
    <div className="content">
      <div className="card">
        <div className="head">
          <div>
            <h2>Cost per customer</h2>
            <div className="sub">
              From SDK tags (endUserId) · the number no provider dashboard can show you
            </div>
          </div>
          <div className="head-actions">
            <input
              className="search"
              placeholder="Search customer..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            {/* The CSV fetches the WHOLE list, not the 200 the screen loaded. The
                screen is a ranking and 200 rows already answer "who costs me the
                most"; the file goes to a spreadsheet and to reconciliation against
                the invoice, and a CSV with 200 of 3,000 customers, without saying so,
                is this product's most expensive defect: a total smaller than the
                truth, with no error showing.

                The search still applies on top of the complete result, so filtering
                and exporting brings everything too. */}
            <button
              className="btn ghost"
              disabled={exporting || (state === "ready" && rows.length === 0)}
              onClick={exportCsv}
            >
              {exporting ? "Preparing..." : "Download CSV"}
            </button>
            <PeriodTabs value={period} onChange={setPeriod} />
          </div>
        </div>

        {state === "loading" && <SkeletonRows rows={8} label="Loading customers" />}
        {state === "error" && <LoadFailed what="customers" onRetry={() => setNonce((n) => n + 1)} />}
        {/* This screen has one MORE empty state than the others: there can be spend in
            the period and still no customers, because `endUserId` is an optional tag.
            Saying "no customers yet" to someone with recorded spend hides the real
            cause, which is the missing tag, not the period. */}
        {state === "ready" && rows.length === 0 && period === "all" && (
          <NoMatch title="No customer data yet">
            Cost per customer comes from the <code>endUserId</code> tag on your SDK calls. Add it
            once and every customer's cost appears here, including for calls already sent.
            <TagKeysSeen keys={tagKeys} />
          </NoMatch>
        )}
        {state === "ready" && rows.length === 0 && period !== "all" && (
          <NoMatch
            title="No customers in this period"
            action={{ label: "Look at all time", onClick: () => setPeriod("all") }}
          >
            Nobody was tagged with an <code>endUserId</code> in the window you picked.
            <TagKeysSeen keys={tagKeys} />
          </NoMatch>
        )}
        {state === "ready" && rows.length > 0 && filtered.length === 0 && (
          <NoMatch
            title="No customer matches that search"
            action={{ label: "Clear search", onClick: () => setSearch("") }}
          >
            {compact(rows.length)} customer{rows.length === 1 ? "" : "s"} in this period,
            none matching "{search.trim()}".
          </NoMatch>
        )}
        {/**
         * What this ranking does NOT account for, said before the table rather
         * than after it.
         *
         * Only a call that carried an `endUserId` can be attributed, so the
         * rows below always add up to less than the project's spend. The gap is
         * the work nobody triggered by hand: nightly jobs, retries, evaluation
         * runs, backfills. That spend is usually driven by particular
         * customers, so leaving it silent is what makes an expensive account
         * read as a cheap one.
         *
         * Shown once it is worth acting on, OR once it has grown by a point
         * since the window before: see the two rules above the return.
         */}
        {state === "ready" && showGap && (
          <div className="attribution-gap">
            <b>{usd(gap.unattributed)}</b> of {usd(gap.total)} in this period is not attributed to
            any customer, {(share * 100).toFixed(1)}% of the total.
            {moved && previousShare != null && (
              <>
                {" "}
                {share > previousShare ? "Up" : "Down"} from{" "}
                {(previousShare * 100).toFixed(1)}% in the period before this one.
              </>
            )}
            <div className="sub">
              Only a call that carried an <code>endUserId</code> appears below. What usually sits
              in this gap is the work nobody asked for directly: scheduled jobs, retries and
              evaluation runs. It is real spend, and it is normally caused by particular
              customers, so the ranking below reads low until it is tagged too.
            </div>
            {/* The QUIET version of the typo, and the reason this line exists at
                all. With the ranking empty the screen already explains itself.
                With most calls tagged correctly and a few carrying end_user_id,
                the table fills up, nothing looks wrong, and the total is just
                short. Same trigger, wider condition. */}
            {tagKeys.length > 0 && (
              <div className="sub">
                Some of those calls did carry tags, under these keys:{" "}
                <TagKeyList keys={tagKeys} />. If one of them was meant to be{" "}
                <code>endUserId</code>, the spelling is why that spend is here instead of in the
                ranking.
              </div>
            )}
          </div>
        )}
        {state === "ready" && filtered.length > 0 && (
          <div className="tbl-scroll">
            <table>
              <thead>
                <tr>
                  <th>Customer</th>
                  <th style={{ width: "26%" }}></th>
                  <th className="num">Cost</th>
                  <th className="num">%</th>
                  <th className="num">Events</th>
                  <th className="num">$ / event</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((r) => (
                  <tr key={r.endUserId}>
                    <td className="cust">{r.endUserId}</td>
                    <td>
                      <span className="track" style={{ display: "block" }}>
                        <i
                          style={{
                            display: "block",
                            height: "100%",
                            borderRadius: 3,
                            width: `${(r.costUsd / max) * 100}%`,
                            background: "var(--accent)",
                          }}
                        />
                      </span>
                    </td>
                    <td className="num">{usd(r.costUsd)}</td>
                    <td className="num t-muted">
                      {total ? Math.round((r.costUsd / total) * 100) : 0}%
                    </td>
                    <td className="num t-dim">{compact(r.events)}</td>
                    <td className="num t-dim">
                      {r.events ? usd(r.costUsd / r.events) : "-"}
                    </td>
                  </tr>
                ))}
                {filtered.length === 0 && (
                  <tr>
                    <td colSpan={6} className="t-muted">
                      No customer matches "{search}".
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
