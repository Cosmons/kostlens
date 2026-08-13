import { useEffect, useMemo, useState } from "react";
import { useOutletContext } from "react-router-dom";
import { api, usd, compact } from "../lib/api.js";
import { PeriodTabs, periodRange, type PeriodKey } from "../components/Period.js";
import type { ShellContext } from "../components/Shell.js";
import { SkeletonRows } from "../components/Skeleton.js";
import { ColdStart, LoadFailed, NoMatch } from "../components/Empty.js";

interface Alternative {
  provider: string;
  model: string;
  simUsd: number;
}

interface SimRow {
  provider: string;
  model: string;
  events: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  costUsd: number;
  /** Empty on the rows out of focus: the server only computes the asked-for model's. */
  alternatives: Alternative[];
}

const providerColor = (p: string) =>
  ({ openai: "var(--openai)", anthropic: "var(--anthropic)", google: "var(--google)" })[p] ??
  "var(--accent)";

const signedUsd = (n: number) => `${n < 0 ? "−" : "+"}${usd(Math.abs(n))}`;

export function Simulator() {
  const { projectId } = useOutletContext<ShellContext>();
  const [period, setPeriod] = useState<PeriodKey>("month");
  const [rows, setRows] = useState<SimRow[]>([]);
  /**
   * The person's EXPLICIT choice, not "the row in focus".
   *
   * The distinction matters because the server only computes alternatives for the
   * model asked for. Null means "use its default", which is the largest spend, the
   * same row the screen would open selected. Keeping the user's choice separately
   * avoids a duplicate fetch on first load: there is no new state for the server to
   * confirm.
   */
  const [picked, setPicked] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    let alive = true;
    setState("loading");
    const { from, to } = periodRange(period);
    const params = new URLSearchParams();
    if (from) params.set("from", from);
    if (to) params.set("to", to);
    if (picked) params.set("model", picked);
    api<{ rows: SimRow[] }>(`/v1/projects/${projectId}/simulate?${params}`)
      .then((r) => {
        if (!alive) return;
        setRows(r.rows);
        setState("ready");
      })
      .catch(() => alive && setState("error"));
    return () => {
      alive = false;
    };
  }, [projectId, period, nonce, picked]);

  // `rows` arrives sorted by cost, the same criterion the server uses for the default,
  // so both ends agree on which row is in focus.
  const selected = picked ?? rows[0]?.model ?? null;
  const row = useMemo(() => rows.find((r) => r.model === selected) ?? null, [rows, selected]);
  /**
   * The bar's scale: DOUBLE the current cost, not the largest value in the list.
   *
   * With the whole catalog, the biggest simulated figure is a top-end model costing
   * hundreds of times what you pay: on that ruler, the current cost's bar disappears
   * and everyone else's becomes a one-pixel line. Anchoring on your own cost makes the
   * bar answer the one thing it is good at answering: cheaper or more expensive than
   * today, and roughly by how much. The exact number is in the column beside it, so
   * anything that overflows the ruler hides nothing, it only saturates.
   */
  const maxSim = row ? Math.max(row.costUsd * 2, 1e-6) : 1;
  const barWidth = (value: number) => `${Math.min(100, (value / maxSim) * 100)}%`;

  /**
   * Model names that appear under more than one provider.
   *
   * `gpt-5-nano` exists on OpenAI and on Azure at the same rate: the list showed two
   * identical rows, same value, same saving, and the only difference was the colour of
   * the dot, which nobody decodes. Whoever saw it concluded the screen was repeating a
   * row.
   *
   * Only on the repeated ones: stamping the provider on every row would fatten the
   * column to resolve a tie that almost never happens.
   */
  const ambiguous = useMemo(() => {
    const names = row?.alternatives.map((a) => a.model) ?? [];
    return new Set(names.filter((name, i) => names.indexOf(name) !== i));
  }, [row]);

  /**
   * The search covers provider AND model, as on the public calculator: whoever types
   * "bedrock" wants to see what Amazon charges, and the provider is not in the name.
   */
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return row?.alternatives ?? [];
    return (row?.alternatives ?? []).filter((a) =>
      `${a.provider} ${a.model}`.toLowerCase().includes(q),
    );
  }, [row, query]);

  return (
    <div className="content">
      <div className="card">
        <div className="head">
          <div>
            <h2>Repricing simulator</h2>
            <div className="sub">
              Today's prices on your real token volumes · pick a model to re-price
            </div>
          </div>
          <PeriodTabs value={period} onChange={setPeriod} />
        </div>

        {state === "loading" && <SkeletonRows rows={8} label="Loading simulation" />}
        {state === "error" && <LoadFailed what="the simulator" onRetry={() => setNonce((n) => n + 1)} />}
        {state === "ready" && rows.length === 0 && period === "all" && (
          <ColdStart
            projectId={projectId}
            what="This page reprices your real token volumes on a different model"
          />
        )}
        {state === "ready" && rows.length === 0 && period !== "all" && (
          <NoMatch
            title="Nothing to simulate in this period"
            action={{ label: "Look at all time", onClick: () => setPeriod("all") }}
          >
            The simulator reprices calls that actually happened, and none fall in this window.
          </NoMatch>
        )}
        {state === "ready" && rows.length > 0 && (
          <div className="tbl-scroll">
            <table>
              <thead>
                <tr>
                  <th>Model</th>
                  <th className="num">Cost</th>
                  <th className="num">Events</th>
                  <th className="num">Input tok</th>
                  <th className="num">Cached</th>
                  <th className="num">Output tok</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr
                    key={r.model}
                    className={`rowbtn${r.model === selected ? " sel" : ""}`}
                    onClick={() => setPicked(r.model)}
                  >
                    <td className="cust nowrap">
                      <i className="pdot" style={{ background: providerColor(r.provider) }} />
                      {r.model}
                    </td>
                    <td className="num">{usd(r.costUsd)}</td>
                    <td className="num t-dim">{compact(r.events)}</td>
                    <td className="num t-dim">
                      {compact(r.inputTokens)}
                    </td>
                    <td className="num t-dim">
                      {compact(r.cachedTokens)}
                    </td>
                    <td className="num t-dim">
                      {compact(r.outputTokens)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {state === "ready" && row && (
        <div className="card">
          <div className="head">
            <div>
              <h2>If {row.model} traffic ran elsewhere</h2>
              <div className="sub">
                same tokens, same cache mix · quality, latency and context fit are your call
              </div>
              <div className="sub">
                {query
                  ? `${compact(shown.length)} of ${compact(row.alternatives.length)} priced models`
                  : `${compact(row.alternatives.length)} priced models, cheapest first`}
              </div>
            </div>
            <input
              type="search"
              className="sim-find"
              placeholder="sonnet, gpt-5, bedrock, gemini..."
              autoComplete="off"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              aria-label="Filter models"
            />
          </div>
          {shown.length === 0 && (
            <p className="t-muted">No model matches "{query}".</p>
          )}
          <div className="tbl-scroll sim-list">
            <table>
              <thead>
                <tr>
                  <th>Model</th>
                  <th style={{ width: "26%" }}></th>
                  <th className="num">Simulated</th>
                  <th className="num">Δ vs actual</th>
                  <th className="num">%</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td className="cust nowrap">
                    <i className="pdot" style={{ background: providerColor(row.provider) }} />
                    {row.model}
                    <span style={{ color: "var(--muted)", fontWeight: 400 }}> · current</span>
                  </td>
                  <td>
                    <span className="track" style={{ display: "block" }}>
                      <i
                        style={{
                          display: "block",
                          height: "100%",
                          borderRadius: 3,
                          width: barWidth(row.costUsd),
                          background: "var(--accent)",
                        }}
                      />
                    </span>
                  </td>
                  <td className="num">{usd(row.costUsd)}</td>
                  <td className="num t-muted">-</td>
                  <td className="num t-muted">-</td>
                </tr>
                {shown.map((a) => {
                  const delta = a.simUsd - row.costUsd;
                  const cheaper = delta < 0;
                  const color = cheaper ? "var(--good)" : "#e66767";
                  return (
                    <tr key={`${a.provider}/${a.model}`}>
                      <td className="cust nowrap">
                        <i className="pdot" style={{ background: providerColor(a.provider) }} />
                        {a.model}
                        {ambiguous.has(a.model) && (
                          <span style={{ color: "var(--muted)", fontWeight: 400 }}>
                            {" "}
                            · {a.provider}
                          </span>
                        )}
                      </td>
                      <td>
                        <span className="track" style={{ display: "block" }}>
                          <i
                            style={{
                              display: "block",
                              height: "100%",
                              borderRadius: 3,
                              width: barWidth(a.simUsd),
                              background: color,
                            }}
                          />
                        </span>
                      </td>
                      <td className="num">{usd(a.simUsd)}</td>
                      <td className="num" style={{ color }}>{signedUsd(delta)}</td>
                      <td className="num" style={{ color }}>
                        {row.costUsd > 0
                          ? `${delta < 0 ? "−" : "+"}${Math.abs(Math.round((delta / row.costUsd) * 100))}%`
                          : "-"}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
