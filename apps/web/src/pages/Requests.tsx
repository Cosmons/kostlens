import { useCallback, useEffect, useState } from "react";
import { useOutletContext } from "react-router-dom";
import { api, usd, compact } from "../lib/api.js";
import type { ShellContext } from "../components/Shell.js";
import { SkeletonRows } from "../components/Skeleton.js";
import { ColdStart, LoadFailed, NoMatch } from "../components/Empty.js";

/**
 * Readable label for the statuses WE define. The filter values and the stored
 * rows keep the enum, because the API reads it; only what a person sees changes.
 *
 * `errorCode` is deliberately absent: that string comes from the customer's own
 * provider, and rewriting it would mean showing them something they cannot find
 * in the provider's console.
 */
const STATUS_LABEL: Record<string, string> = {
  ok: "OK",
  error: "Error",
  timeout: "Timeout",
  rate_limited: "Rate limited",
};

interface EventRow {
  id: string;
  ts: string;
  provider: string;
  model: string;
  operation: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  latencyMs: number | null;
  status: string;
  errorCode: string | null;
  costUsd: number;
  endUserId: string | null;
  feature: string | null;
  /**
   * We had no price for this model when the call arrived.
   *
   * The field already came from the API and the screen ignored it, so the row appeared
   * at $0.00 with nothing explaining why, which is the worst possible outcome in a cost
   * product: it is not an error, it is not a warning, it is a number smaller than the
   * truth. Whoever looks concludes the call was cheap.
   *
   * The event is repriced on its own once the price enters the catalog, and the person
   * can fix it right away in Settings, under Your rates.
   */
  priceUnknown?: boolean;
}

const dotColor = (provider: string) =>
  ({ openai: "var(--openai)", anthropic: "var(--anthropic)", google: "var(--google)" })[provider] ??
  "var(--other)";

export function Requests() {
  const { projectId, reportLoaded } = useOutletContext<ShellContext>();
  const [rows, setRows] = useState<EventRow[]>([]);

  /**
   * The latency column only exists when someone filled it in.
   *
   * Whoever sends data through OpenTelemetry (Claude Code, Gemini CLI) exports a TOKEN
   * COUNTER, not a call duration: there is nowhere to read the time from, so the whole
   * column carried a dash on every row. The SDKs measure it, because they wrap the
   * real call.
   *
   * A permanently empty column is not neutral: it takes width, makes people look for
   * what went wrong, and suggests the product ought to know and does not. It disappears
   * when it has nothing to say and comes back on its own when it does.
   */
  const hasLatency = rows.some((r) => r.latencyMs !== null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [status, setStatus] = useState("");
  const [model, setModel] = useState("");
  const [endUserId, setEndUserId] = useState("");
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const hasFilter = Boolean(status || model.trim() || endUserId.trim());
  /**
   * "Which call cost me the most?"
   *
   * The product answered cost by month, by model, by feature and by customer, and
   * never by CALL. The screen was a journal, always newest to oldest, so the $4 call
   * was indistinguishable from the thousand $0.001 calls around it. It is the most
   * direct question anyone asks on opening a cost dashboard, and it was the only one
   * with no screen.
   */
  const [sort, setSort] = useState<"recent" | "cost">("recent");
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);

  const query = useCallback(
    (cur?: string | null) => {
      // "Most expensive" needs more rows than "Newest": a journal is read little by
      // little, a ranking is read at once, and with no pagination whatever does not
      // come in the first batch never comes.
      const params = new URLSearchParams({ limit: sort === "cost" ? "100" : "50" });
      if (sort === "cost") params.set("sort", "cost");
      if (status) params.set("status", status);
      if (model.trim()) params.set("model", model.trim());
      if (endUserId.trim()) params.set("endUserId", endUserId.trim());
      if (cur) params.set("cursor", cur);
      return api<{ events: EventRow[]; nextCursor: string | null }>(
        `/v1/projects/${projectId}/events?${params}`,
      );
    },
    [projectId, status, model, endUserId, sort],
  );

  useEffect(() => {
    let alive = true;
    setState("loading");
    query()
      .then((r) => {
        if (!alive) return;
        setRows(r.events);
        setCursor(r.nextCursor);
        setState("ready");
        reportLoaded();
      })
      .catch(() => alive && setState("error"));
    return () => {
      alive = false;
    };
  }, [query, reportLoaded]);

  async function loadMore() {
    if (!cursor) return;
    setLoadingMore(true);
    setMoreError(null);
    try {
      const r = await query(cursor);
      setRows((prev) => [...prev, ...r.events]);
      setCursor(r.nextCursor);
    } catch {
      // Previously the failure was swallowed: the spinner stopped and the page
      // looked identical, as if there were simply nothing more to load.
      setMoreError("Couldn't load older requests. Try again.");
    } finally {
      setLoadingMore(false);
    }
  }

  return (
    <div className="content">
      <div className="card">
        <div className="head">
          <div>
            <h2>Request log</h2>
            <div className="sub">
              {sort === "cost"
                ? "the 100 most expensive calls tracked"
                : "Every tracked LLM call, newest first"}
            </div>
          </div>
          <div className="filters">
            {/* The same tabs as the period selector and Costs: the choice is of the
                same kind, changing the slice of the same table. A new control here
                would make the screen look assembled by a different person. */}
            <div className="tabs" role="tablist" aria-label="Sort">
              <button
                role="tab"
                aria-selected={sort === "recent"}
                className={`tab${sort === "recent" ? " on" : ""}`}
                onClick={() => setSort("recent")}
              >
                Newest
              </button>
              <button
                role="tab"
                aria-selected={sort === "cost"}
                className={`tab${sort === "cost" ? " on" : ""}`}
                onClick={() => setSort("cost")}
              >
                Most expensive
              </button>
            </div>
            <select value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status">
              <option value="">All statuses</option>
              {Object.entries(STATUS_LABEL).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
            <input
              placeholder="Filter by model..."
              value={model}
              onChange={(e) => setModel(e.target.value)}
            />
            <input
              placeholder="Filter by customer..."
              value={endUserId}
              onChange={(e) => setEndUserId(e.target.value)}
            />
          </div>
        </div>

        {state === "loading" && <SkeletonRows rows={10} label="Loading requests" />}
        {state === "error" && <LoadFailed what="requests" onRetry={() => query()} />}
        {/* With a filter on, empty is almost always the filter, and the action is to
            clear it, not "send events with the SDK", which sends someone who already
            sent them hunting for a bug that is not there. With no filter at all, then
            it really is the beginning. */}
        {state === "ready" && rows.length === 0 && hasFilter && (
          <NoMatch
            title="No requests match these filters"
            action={{
              label: "Clear filters",
              onClick: () => {
                setStatus("");
                setModel("");
                setEndUserId("");
              },
            }}
          >
            Nothing recorded with this combination.
          </NoMatch>
        )}
        {state === "ready" && rows.length === 0 && !hasFilter && (
          <ColdStart projectId={projectId} what="Every tracked call shows up here, newest first" />
        )}
        {state === "ready" && rows.length > 0 && (
          <div className="tbl-scroll">
            <table>
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Model</th>
                  <th className="num">In</th>
                  <th className="num">Out</th>
                  {hasLatency && <th className="num">Latency</th>}
                  <th>Status</th>
                  <th>Feature</th>
                  <th>Customer</th>
                  <th className="num">Cost</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id}>
                    <td className="nowrap">
                      {new Date(r.ts).toLocaleString("en-US", {
                        month: "short",
                        day: "numeric",
                        hour: "2-digit",
                        minute: "2-digit",
                      })}
                    </td>
                    <td className="nowrap">
                      <i className="pdot" style={{ background: dotColor(r.provider) }} />
                      {r.model}
                    </td>
                    <td className="num t-dim">
                      {compact(r.inputTokens)}
                      {r.cachedTokens > 0 && <span className="cache-note"> ({compact(r.cachedTokens)} cached)</span>}
                    </td>
                    <td className="num t-dim">{compact(r.outputTokens)}</td>
                    {hasLatency && (
                      <td className="num t-dim">
                        {r.latencyMs === null ? "-" : `${compact(r.latencyMs)}ms`}
                      </td>
                    )}
                    <td>
                      <span className={`status ${r.status === "ok" ? "ok" : "bad"}`}>
                        {r.status === "ok" ? "OK" : (r.errorCode ?? STATUS_LABEL[r.status] ?? r.status)}
                      </span>
                    </td>
                    <td>{r.feature ?? <span className="t-muted">-</span>}</td>
                    <td>{r.endUserId ?? <span className="t-muted">-</span>}</td>
                    <td className="num">
                      {r.priceUnknown ? (
                        <span
                          className="status warn"
                          title="We have no published price for this model yet, so this call counts as $0. Add your rate in Settings → Your rates, or wait: it is repriced automatically once the price lands in the catalog."
                        >
                          no price
                        </span>
                      ) : (
                        usd(r.costUsd)
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {cursor && (
          <div style={{ textAlign: "center", marginTop: 12 }}>
            <button className="btn ghost" onClick={loadMore} disabled={loadingMore}>
              {loadingMore ? "Loading..." : "Load older requests"}
            </button>
            {moreError && <div className="err" style={{ marginTop: 8 }}>{moreError}</div>}
          </div>
        )}
      </div>
    </div>
  );
}
