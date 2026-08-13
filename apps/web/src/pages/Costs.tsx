import { useEffect, useMemo, useState } from "react";
import { useOutletContext } from "react-router-dom";
import { api, usd, compact } from "../lib/api.js";
import { csvName, downloadCsv } from "../lib/csv.js";
import { PeriodTabs, periodRange, type PeriodKey } from "../components/Period.js";
import type { ShellContext } from "../components/Shell.js";
import { SkeletonRows } from "../components/Skeleton.js";
import { ColdStart, LoadFailed, NoMatch } from "../components/Empty.js";

type Dimension = "model" | "provider" | "feature" | "day";

interface BreakdownRow {
  key: string | null;
  costUsd: number;
  events: number;
  inputTokens: number;
  outputTokens: number;
  /**
   * How many of this row's events came in UNPRICED, counted as $0.
   *
   * Without showing this, a model outside the catalog disappears inside the total: no
   * error appears, the number is simply smaller than the truth and the month looks
   * cheap. It is exactly what this product exists to prevent.
   */
  unpricedEvents?: number;
}

const DIMENSIONS: { key: Dimension; label: string }[] = [
  { key: "model", label: "Model" },
  { key: "provider", label: "Provider" },
  { key: "feature", label: "Feature" },
  { key: "day", label: "Day" },
];

const providerColor = (key: string | null) =>
  ({ openai: "var(--openai)", anthropic: "var(--anthropic)", google: "var(--google)" })[
    key ?? ""
  ] ?? "var(--accent)";

export function Costs() {
  const { projectId, reportLoaded } = useOutletContext<ShellContext>();
  const [by, setBy] = useState<Dimension>("model");
  const [period, setPeriod] = useState<PeriodKey>("month");
  const [rows, setRows] = useState<BreakdownRow[]>([]);
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  // A counter that exists only so the error's "Try again" can repeat the fetch without
  // reloading the page, which would lose the chosen period.
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    let alive = true;
    setState("loading");
    const { from, to } = periodRange(period);
    const params = new URLSearchParams({ by });
    if (from) params.set("from", from);
    if (to) params.set("to", to);
    api<{ rows: BreakdownRow[] }>(`/v1/projects/${projectId}/breakdown?${params}`)
      .then((r) => {
        if (!alive) return;
        setRows(r.rows);
        setState("ready");
        reportLoaded();
      })
      .catch(() => alive && setState("error"));
    return () => {
      alive = false;
    };
  }, [projectId, by, period, nonce, reportLoaded]);

  const ordered = useMemo(
    () => (by === "day" ? [...rows].sort((a, b) => (a.key ?? "").localeCompare(b.key ?? "")) : rows),
    [rows, by],
  );
  const total = rows.reduce((s, r) => s + r.costUsd, 0);
  const max = Math.max(...rows.map((r) => r.costUsd), 0.000001);

  return (
    <div className="content">
      <div className="card">
        <div className="head">
          <div>
            <h2>Cost breakdown</h2>
            <div className="sub">
              {total > 0 ? `${usd(total)} in the selected period` : "Where the money goes"}
            </div>
          </div>
          <div className="head-actions">
            <div className="tabs" role="tablist" aria-label="Dimension">
              {DIMENSIONS.map((d) => (
                <button
                  key={d.key}
                  role="tab"
                  aria-selected={by === d.key}
                  className={`tab${by === d.key ? " on" : ""}`}
                  onClick={() => setBy(d.key)}
                >
                  {d.label}
                </button>
              ))}
            </div>
            {/* The first column's header follows the chosen dimension: a spreadsheet
                with a column called "key" says nothing to whoever receives it, and
                whoever receives it is rarely whoever exported it. */}
            <button
              className="btn ghost"
              disabled={ordered.length === 0}
              onClick={() =>
                downloadCsv(
                  csvName(`costs-by-${by}`),
                  [
                    {
                      header: DIMENSIONS.find((d) => d.key === by)?.label ?? by,
                      value: (r: BreakdownRow) => r.key ?? "(untagged)",
                    },
                    { header: "Cost (USD)", value: (r: BreakdownRow) => r.costUsd },
                    { header: "Events", value: (r: BreakdownRow) => r.events },
                    { header: "Input tokens", value: (r: BreakdownRow) => r.inputTokens },
                    { header: "Output tokens", value: (r: BreakdownRow) => r.outputTokens },
                  ],
                  ordered,
                )
              }
            >
              Download CSV
            </button>
            <PeriodTabs value={period} onChange={setPeriod} />
          </div>
        </div>

        {state === "loading" && <SkeletonRows rows={8} label="Loading breakdown" />}
        {state === "error" && <LoadFailed what="the breakdown" onRetry={() => setNonce((n) => n + 1)} />}
        {/* Empty on "All time" means nothing ever arrived: there is no period to
            widen, so showing "widen the period" would send the person to a control
            that will not fix it. Empty on any other slice has a one-click solution,
            and the button gives that click. */}
        {state === "ready" && ordered.length === 0 && period === "all" && (
          <ColdStart projectId={projectId} what="Your spend breaks down by model, provider, feature and day" />
        )}
        {state === "ready" && ordered.length === 0 && period !== "all" && (
          <NoMatch
            title="Nothing in this period"
            action={{ label: "Look at all time", onClick: () => setPeriod("all") }}
          >
            This project has spend recorded, just not in the window you picked.
          </NoMatch>
        )}
        {state === "ready" && ordered.length > 0 && (
          <div className="tbl-scroll">
            <table>
              <thead>
                <tr>
                  <th>{by === "day" ? "Day" : by[0]!.toUpperCase() + by.slice(1)}</th>
                  <th style={{ width: "26%" }}></th>
                  <th className="num">Cost</th>
                  <th className="num">%</th>
                  <th className="num">Events</th>
                  <th className="num">Input tok</th>
                  <th className="num">Output tok</th>
                </tr>
              </thead>
              <tbody>
                {ordered.map((r) => (
                  <tr key={r.key ?? "untagged"}>
                    <td className="cust nowrap">
                      {by === "provider" && (
                        <i className="pdot" style={{ background: providerColor(r.key) }} />
                      )}
                      {r.key ?? "untagged"}
                    </td>
                    <td>
                      <span className="track" style={{ display: "block" }}>
                        <i
                          style={{
                            display: "block",
                            height: "100%",
                            borderRadius: 3,
                            width: `${(r.costUsd / max) * 100}%`,
                            background: by === "provider" ? providerColor(r.key) : "var(--accent)",
                          }}
                        />
                      </span>
                    </td>
                    <td className="num">
                      {usd(r.costUsd)}
                      {r.unpricedEvents ? (
                        <>
                          {" "}
                          <span
                            className="status warn"
                            title={`${compact(r.unpricedEvents)} of these calls have no published price yet, so they count as $0 and the real cost is higher. Set your rate in Settings → Your rates, or wait: they are repriced automatically once the price lands in the catalog.`}
                          >
                            +{compact(r.unpricedEvents)} unpriced
                          </span>
                        </>
                      ) : null}
                    </td>
                    <td className="num t-muted">
                      {total ? Math.round((r.costUsd / total) * 100) : 0}%
                    </td>
                    <td className="num t-dim">{compact(r.events)}</td>
                    <td className="num t-dim">{compact(r.inputTokens)}</td>
                    <td className="num t-dim">{compact(r.outputTokens)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
