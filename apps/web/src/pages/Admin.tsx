import { useCallback, useEffect, useState } from "react";
import { JOB_STALE_AFTER_HOURS } from "@kostlens/shared";
import { api, ApiError, usd, compact } from "../lib/api.js";

/**
 * Operator god-view. Deliberately not a control panel: everything you DO to a
 * customer's subscription lives in Stripe (comps included, activated instantly
 * there), and self-service plan changes live in the customer's own dashboard.
 * This screen only watches: platform totals, plan mix, recent signups and a
 * price-health alarm. No money figures on purpose: revenue lives in Stripe,
 * which is the one source of truth for it.
 */

interface RecentOrg {
  id: string;
  name: string;
  plan: string;
  createdAt: string;
  source: string | null;
}

/** Bytes in a readable unit. One decimal: "1.4 GB" decides, "1.42 GB" does not. */
const bytes = (n: number) => {
  if (!n) return "0 B";
  const units = ["B", "kB", "MB", "GB", "TB"];
  const i = Math.min(Math.floor(Math.log(n) / Math.log(1024)), units.length - 1);
  const value = n / 1024 ** i;
  return `${value.toFixed(i === 0 || value >= 100 ? 0 : 1)} ${units[i]}`;
};

/** Signups in the last `days` entries of the series. */
const last = (series: { n: number }[], days: number) =>
  series.slice(-days).reduce((sum, d) => sum + d.n, 0);

/** Tallest bar, floored at 1 so an all-zero series does not divide by zero. */
const peak = (series: { n: number }[]) => Math.max(1, ...series.map((d) => d.n));

interface DayCount {
  day: string;
  n: number;
}

interface JobRun {
  name: string;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastError: string | null;
  consecutiveFailures: number;
}

/**
 * How long each job may stay quiet before its silence means something.
 *
 * The thresholds live in @kostlens/shared, next to the list of jobs, because
 * they used to live HERE and drifted: three jobs were running in production
 * and missing from this screen, judged on the fallback of a day instead of
 * their real cadence of five minutes.
 *
 * The fallback below still applies to a row in `job_runs` written by an older
 * build, which is the only way an unknown name can reach this screen now.
 */
const STALE_AFTER_HOURS = JOB_STALE_AFTER_HOURS as Record<string, number>;

const hoursSince = (iso: string) => (Date.now() - new Date(iso).getTime()) / 3_600_000;

const ago = (iso: string | null) => {
  if (!iso) return "never";
  const h = hoursSince(iso);
  if (h < 1) return `${Math.max(1, Math.round(h * 60))} min ago`;
  if (h < 48) return `${Math.round(h)}h ago`;
  return `${Math.round(h / 24)}d ago`;
};

/**
 * Three states and not two: a job that has failed a few times and recovered is
 * not the same as one that has not succeeded since yesterday. The second is an
 * outage; the first is a network having a bad afternoon.
 */
const jobState = (j: JobRun): "ok" | "late" | "failing" => {
  if (j.consecutiveFailures >= 3) return "failing";
  const limit = STALE_AFTER_HOURS[j.name] ?? 24;
  if (!j.lastSuccessAt || hoursSince(j.lastSuccessAt) > limit) return "late";
  return j.consecutiveFailures > 0 ? "late" : "ok";
};

interface Stats {
  signupsPerDay: DayCount[];
  signupSources: { source: string; n: number }[];
  users: number;
  organizations: number;
  projects: number;
  events: number;
  /** Above 5 million the total comes from the database's estimate, not from count(*). */
  eventsApproximate?: boolean;
  /** Total AI spend measured across all customers, all time. NOT our revenue. */
  trackedCostUsd: number;
  unpricedEvents: number;
  unpricedModels: { provider: string; model: string; events: number }[];
  planCounts: { free: number; pro: number; scale: number };
  /**
   * Where the disk is going. `events` has per-plan retention and levels off on its
   * own; the two rollup tables are kept forever, on purpose, because they are what
   * make the charts and the monthly totals outlive the per-call detail ageing out.
   *
   * The one that deserves an eye is `userDaily`: its grain is (project, day, end
   * customer), so its size does not depend on us, it depends on how many customers OUR
   * customer has.
   */
  storageBytes?: { database: number; events: number; usageDaily: number; userDaily: number };
  /** Absent from an API deployed before the heartbeat existed. */
  jobs?: JobRun[];
  recentOrgs: RecentOrg[];
}

export function Admin() {
  const [stats, setStats] = useState<Stats | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setStats(await api<Stats>("/admin/stats"));
  }, []);

  useEffect(() => {
    load().catch((e) =>
      setError(e instanceof ApiError && e.status === 404 ? "Admin access only." : "Load failed."),
    );
  }, [load]);

  if (error && !stats) return <div className="content"><div className="err">{error}</div></div>;

  return (
    <div className="content">
      {error && <div className="err">{error}</div>}

      {stats && (
        <>
          <div className="kpis kpis-5">
            <div className="card kpi"><div className="lbl">Users</div><div className="val">{compact(stats.users)}</div></div>
            <div className="card kpi"><div className="lbl">Organizations</div><div className="val">{compact(stats.organizations)}</div></div>
            <div className="card kpi"><div className="lbl">Projects</div><div className="val">{compact(stats.projects)}</div></div>
            <div className="card kpi">
              <div className="lbl">Events</div>
              {/* The "≈" exists so this number is never read as exact when it is not. A
                  rounded number presented as exact is worse than a number that admits
                  it is approximate. */}
              <div
                className="val"
                title={
                  stats.eventsApproximate
                    ? "Estimate from the database planner: exact counting is a full scan at this size"
                    : undefined
                }
              >
                {stats.eventsApproximate ? "≈ " : ""}
                {compact(stats.events)}
              </div>
            </div>
            {/* Not revenue: it is the customers' own AI bills that we observe. */}
            <div className="card kpi"><div className="lbl">Tracked AI spend</div><div className="val">{usd(stats.trackedCostUsd)}</div></div>
          </div>

          {stats.storageBytes && (
            <>
              <div className="sub" style={{ margin: "6px 2px 0" }}>
                Storage · rollups are kept forever, raw events age out by plan
              </div>
              <div className="kpis" style={{ gridTemplateColumns: "repeat(4, 1fr)" }}>
                <div className="card kpi">
                  <div className="lbl">Database</div>
                  <div className="val">{bytes(stats.storageBytes.database)}</div>
                </div>
                <div className="card kpi">
                  <div className="lbl">Events (raw)</div>
                  <div className="val">{bytes(stats.storageBytes.events)}</div>
                </div>
                <div className="card kpi">
                  <div className="lbl">Daily rollups</div>
                  <div className="val">{bytes(stats.storageBytes.usageDaily)}</div>
                </div>
                <div
                  className="card kpi"
                  title="Grain is (project, day, end customer): this one grows with our customers' own user base, not with us. It is the one to watch."
                >
                  <div className="lbl">Per-customer rollups</div>
                  <div className="val">{bytes(stats.storageBytes.userDaily)}</div>
                </div>
              </div>
            </>
          )}

          {/*
            Background jobs, placed above the plan mix on purpose: it is the one
            panel that says whether everything else on this screen can be
            trusted. The price watch dying does not blank a screen or fail a
            request, it freezes the catalog and lets every cost in the product
            drift, and the first person to notice would otherwise be a customer
            arguing about their invoice.
          */}
          {stats.jobs && stats.jobs.length > 0 && (
            <div className="card">
              <div className="head">
                <div>
                  <h2>Background jobs</h2>
                  <div className="sub">
                    Last successful run of each. Nothing here is a request anyone makes, so a
                    job that stops has no symptom other than this line.
                  </div>
                </div>
                <div className="t-muted">
                  {(() => {
                    const bad = stats.jobs.filter((j) => jobState(j) !== "ok").length;
                    return bad === 0 ? "all healthy" : `${bad} need${bad === 1 ? "s" : ""} a look`;
                  })()}
                </div>
              </div>
              <div className="tbl-scroll">
                <table>
                  <thead>
                    <tr><th>Job</th><th>Last success</th><th>State</th><th>Last error</th></tr>
                  </thead>
                  <tbody>
                    {stats.jobs.map((j) => {
                      const state = jobState(j);
                      return (
                        <tr key={j.name}>
                          <td className="cust">{j.name}</td>
                          <td>{ago(j.lastSuccessAt)}</td>
                          <td>
                            {/* The same three-colour pill the price catalog and
                                the connections already use, so "green means
                                fine" is learned once for the whole product. */}
                            <span
                              className={`status ${state === "ok" ? "ok" : state === "failing" ? "bad" : "warn"}`}
                            >
                              {state === "ok"
                                ? "Healthy"
                                : state === "failing"
                                  ? `Failing (${j.consecutiveFailures}x)`
                                  : "Late"}
                            </span>
                          </td>
                          {/* The message, not a link to a log: whoever reads this
                              screen is the person who would have to go and find
                              the log, and they are already here. */}
                          <td className="t-muted">{j.lastError ?? "-"}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          <div className="sub" style={{ margin: "6px 2px 0" }}>Organizations by plan</div>
          <div className="kpis" style={{ gridTemplateColumns: "repeat(3, 1fr)" }}>
            <div className="card kpi"><div className="lbl">Free</div><div className="val">{compact(stats.planCounts.free)}</div></div>
            <div className="card kpi"><div className="lbl">Pro</div><div className="val">{compact(stats.planCounts.pro)}</div></div>
            <div className="card kpi"><div className="lbl">Scale</div><div className="val">{compact(stats.planCounts.scale)}</div></div>
          </div>

          {/*
            Signups per day, and where they came from.
            The only number on this screen that changes what to do next: everything
            else describes the platform, this one describes whether anybody wants it.
          */}
          <div className="card">
            <div className="head">
              <div>
                <h2>Signups</h2>
                <div className="sub">Last 30 days. A day with none shows as zero, not as a gap.</div>
              </div>
              <div className="kpi" style={{ textAlign: "right" }}>
                <div className="lbl">Today · 7 days · 30 days</div>
                <div className="val">
                  {last(stats.signupsPerDay, 1)} · {last(stats.signupsPerDay, 7)} ·{" "}
                  {last(stats.signupsPerDay, 30)}
                </div>
              </div>
            </div>
            <div className="spark">
              {stats.signupsPerDay.map((d) => (
                <div
                  key={d.day}
                  className="spark-bar"
                  title={`${d.day}: ${d.n}`}
                  style={{ height: `${d.n === 0 ? 2 : Math.max(4, (d.n / peak(stats.signupsPerDay)) * 60)}px` }}
                />
              ))}
            </div>
            {stats.signupSources.length > 0 && (
              <div className="sub" style={{ marginTop: 12 }}>
                {stats.signupSources.map((s) => `${s.source} ${s.n}`).join(" · ")}
              </div>
            )}
          </div>

          <div className="card">
            <div className="head">
              <div>
                <h2>Recent signups</h2>
                <div className="sub">Newest organizations first. Read-only.</div>
              </div>
            </div>
            <div className="tbl-scroll">
              <table>
                <thead>
                  <tr><th>Organization</th><th>Plan</th><th>From</th><th>Joined</th></tr>
                </thead>
                <tbody>
                  {stats.recentOrgs.map((o) => (
                    <tr key={o.id}>
                      <td className="cust">{o.name}</td>
                      <td>{o.plan}</td>
                      <td>{o.source ?? <span className="t-muted">direct</span>}</td>
                      <td>{new Date(o.createdAt).toLocaleDateString("en-US")}</td>
                    </tr>
                  ))}
                  {stats.recentOrgs.length === 0 && (
                    <tr><td colSpan={4} className="t-muted">No organizations yet.</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}

      {stats && stats.unpricedEvents > 0 && (
        <div className="card notice">
          <strong>
            {compact(stats.unpricedEvents)} event
            {stats.unpricedEvents === 1 ? " is" : "s are"} counted at $0
          </strong>
          <p>
            These models are not in the catalog, so every customer sending them sees an
            understated total. The daily sync picks up anything the source publishes and the
            backfill repairs the history on its own; a model that keeps showing up here is one no
            public source prices, and the customer can set the rate in their own project.
          </p>
          <ul>
            {stats.unpricedModels.map((u) => (
              <li key={`${u.provider}/${u.model}`}>
                <code>
                  {u.provider}/{u.model}
                </code>{" "}
                · {compact(u.events)} event{u.events === 1 ? "" : "s"}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
