import { useCallback, useEffect, useMemo, useState } from "react";
import { Gauge, TriangleAlert } from "lucide-react";
import { Link, useOutletContext } from "react-router-dom";
import { api, usd, compact } from "../lib/api.js";
import { useRefreshOnFocus } from "../lib/useRefreshOnFocus.js";
import type { ShellContext } from "../components/Shell.js";
import { SkeletonOverview } from "../components/Skeleton.js";
import { ColdStart, LoadFailed } from "../components/Empty.js";
import { ImportedUsage } from "../components/ImportedUsage.js";
import { Reconcile } from "../components/Reconcile.js";

interface OverviewData {
  month: string;
  /** The oldest day the plan allows reading, or null when there is no limit. */
  retentionFloor: string | null;
  monthToDateUsd: number;
  /**
   * Spend over the SAME days of the previous month. Null when that month is
   * outside the plan's window, which is different from zero: zero is "they
   * spent nothing", null is "we are not allowed to look".
   */
  previousUsd: number | null;
  previousDays: number;
  /** Last month's whole total, shown when the same-days ratio is still noise. */
  previousFullUsd: number | null;
  previousMonth: string;
  /** What the declared flat seats cost per month. Zero when nothing is declared. */
  subscriptionMonthlyUsd: number;
  subscriptionSeats: number;
  /**
   * The same days twelve months back, and which month that was. Null unless the
   * plan's window reaches that far, which today means Scale only. No separate
   * gate: the retention floor already decides it.
   */
  yearAgoUsd: number | null;
  yearAgoMonth: string;
  projectedUsd: number;
  /**
   * False when fewer than two days of the month have finished, so the figure
   * above is noise and the screen says so instead of printing it.
   *
   * Optional, and defaulted to true when absent, so a bundle newer than the API
   * behaves too. The reverse case is what took the dashboard down once: see
   * projection.ts.
   */
  projectedReady?: boolean;
  events: number;
  errors: number;
  topModels: { provider: string; model: string; costUsd: number }[];
  topFeatures: { feature: string | null; costUsd: number }[];
  /** Models with no price in the catalog: their spend is counted as $0. */
  unpricedModels?: { provider: string; model: string; events: number }[];
  /**
   * When an event last ARRIVED. Null on a project that never received one.
   *
   * Different from the header's "updated 12s ago", which only says the browser
   * asked again: that stays reassuring while an SDK has been silent for days.
   */
  lastEventAt?: string | null;
}
interface DailyRow { day: string; provider: string; costUsd: number; }
interface DeployRow { id: string; ts: string; sha: string; label: string; day: string; }
interface UserRow { endUserId: string; costUsd: number; events: number; }
interface AlertRow { id: string; kind: string; title: string; body: string; sentAt: string; }
interface BudgetData { budget: { monthlyLimitUsd: number } | null; }

const PROVIDERS = [
  { key: "openai", name: "OpenAI", cssVar: "var(--openai)" },
  { key: "anthropic", name: "Anthropic", cssVar: "var(--anthropic)" },
  { key: "google", name: "Google", cssVar: "var(--google)" },
  { key: "other", name: "Other", cssVar: "var(--other)" },
] as const;

const providerColor = (key: string) =>
  PROVIDERS.find((p) => p.key === key)?.cssVar ?? "var(--other)";

const daysInMonth = (month: string) => {
  const [y, m] = month.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
};

/**
 * The top of the Y axis: the smallest "round" number that still covers the biggest day.
 *
 * It used to be `Math.ceil(max / 50) * 50` with a floor of 50, so a project spending
 * $0.30 a day got an axis of $50 and ALL the bars collapsed to the 2px minimum, a
 * straight line. Which means the chart only worked above $25/day: useless on every
 * customer's first day and across the whole free plan.
 */
const niceMax = (v: number): number => {
  if (!(v > 0)) return 1;
  const mag = 10 ** Math.floor(Math.log10(v));
  for (const step of [1, 2, 2.5, 5]) {
    if (v <= step * mag) return step * mag;
  }
  return 10 * mag;
};

/** $50 · $2.50 · $0.05, with cents appearing once the scale gets small. */
/**
 * Chart axis ticks. Whole dollars stay bare so the axis stays narrow; anything
 * smaller goes through usd(), which is what stops a tick reading $0.00 twice in
 * a row on an account whose whole month is worth a fraction of a cent.
 */
const axisLabel = (v: number): string => (v >= 10 || v === 0 ? `$${v}` : usd(v));

const timeAgo = (iso: string) => {
  const mins = Math.max(1, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
};

export function Overview() {
  const { month, projectId, reportLoaded } = useOutletContext<ShellContext>();
  const [overview, setOverview] = useState<OverviewData | null>(null);
  const [daily, setDaily] = useState<DailyRow[]>([]);
  const [deploysList, setDeploysList] = useState<DeployRow[]>([]);
  const [users, setUsers] = useState<UserRow[]>([]);
  const [alerts, setAlerts] = useState<AlertRow[]>([]);
  const [budget, setBudget] = useState<BudgetData["budget"]>(null);
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const [seeding, setSeeding] = useState(false);
  const [tip, setTip] = useState<{ x: number; y: number; day: string; rows: DailyRow[] } | null>(null);

  // `alive` mirrors the guard in Costs/Customers/Simulator/Requests: six
  // requests fire per month, so switching months quickly could otherwise land
  // an older month's numbers under a newer month's header.
  const load = useCallback(async (alive: () => boolean = () => true, quiet = false) => {
    // `quiet` is for the refresh that happens when the tab comes back to the
    // front. Without it the screen would drop to the skeleton every time
    // someone alt-tabs back, and a skeleton where numbers used to be reads as
    // the product losing the data it had a second ago.
    if (!quiet) setState("loading");
    try {
      const last = `${month}-${String(daysInMonth(month)).padStart(2, "0")}`;
      const [ov, dl, dp, us, al, bg] = await Promise.all([
        api<OverviewData>(`/v1/projects/${projectId}/overview?month=${month}`),
        api<{ rows: DailyRow[] }>(`/v1/projects/${projectId}/daily?month=${month}`),
        api<{ deploys: DeployRow[] }>(`/v1/projects/${projectId}/deploys?month=${month}`),
        api<{ users: UserRow[] }>(`/v1/projects/${projectId}/users?from=${month}-01&to=${last}&limit=5`),
        api<{ alerts: AlertRow[] }>(`/v1/projects/${projectId}/alerts`),
        api<BudgetData>(`/v1/projects/${projectId}/budget`),
      ]);
      if (!alive()) return;
      setOverview(ov);
      setDaily(dl.rows);
      setDeploysList(dp.deploys);
      setUsers(us.users);
      setAlerts(al.alerts.slice(0, 5));
      setBudget(bg.budget);
      setState("ready");
      reportLoaded();
    } catch {
      if (alive()) setState("error");
    }
  }, [month, projectId, reportLoaded]);

  useEffect(() => {
    let alive = true;
    void load(() => alive);
    return () => {
      alive = false;
    };
  }, [load]);

  /**
   * The Overview is the screen people leave open all day, so it is the one
   * where a three-hour-old number is read as today's. The analysis screens are
   * opened, read and closed; they do not need it, and Settings must never have
   * it because a refetch would overwrite what someone is typing.
   */
  useRefreshOnFocus(useCallback(() => void load(undefined, true), [load]));

  const byDay = useMemo(() => {
    const map = new Map<string, DailyRow[]>();
    for (const row of daily) {
      const list = map.get(row.day) ?? [];
      list.push(row);
      map.set(row.day, list);
    }
    return map;
  }, [daily]);

  const deploysByDay = useMemo(() => {
    const map = new Map<string, DeployRow[]>();
    for (const d of deploysList) {
      const list = map.get(d.day) ?? [];
      list.push(d);
      map.set(d.day, list);
    }
    return map;
  }, [deploysList]);

  /**
   * The change against the same stretch of last month.
   *
   * Only computed when there is something to divide by. A month that starts
   * from zero produces an infinite percentage, and "+Infinity%" on a money
   * screen is worse than saying nothing: the screen falls back to naming the
   * situation in words instead.
   *
   * ABOVE the early returns, and that position is the whole point. This hook
   * was written below them, where `overview` is already known to exist and the
   * code reads better, and it took the entire dashboard down: React counts
   * hooks per render, the loading render returned before reaching it, and the
   * next render called one hook more than the previous one. The screen died on
   * an error boundary for every user at once, and nothing about the diff looked
   * dangerous. Hooks run unconditionally or they do not run at all.
   */
  const changeAgainst = useCallback(
    (base: number | null | undefined) => {
      if (!overview || base === null || base === undefined || base <= 0) return null;
      const change = ((overview.monthToDateUsd - base) / base) * 100;
      // Under half a percent reads as "+0%", which looks like a bug rather than
      // like a flat month.
      if (Math.abs(change) < 0.5) return { pct: "0", up: false };
      return { pct: Math.abs(change) < 10 ? change.toFixed(1) : change.toFixed(0), up: change > 0 };
    },
    [overview],
  );
  const trend = useMemo(
    () => changeAgainst(overview?.previousUsd),
    [changeAgainst, overview?.previousUsd],
  );
  const yearTrend = useMemo(
    () => changeAgainst(overview?.yearAgoUsd),
    [changeAgainst, overview?.yearAgoUsd],
  );

  if (state === "loading") return <SkeletonOverview />;
  if (state === "error" || !overview)
    return (
      <LoadFailed what="this project" onRetry={() => void load()} />
    );

  const totalDays = daysInMonth(month);
  /**
   * Did the whole month fall outside the plan's window?
   *
   * Without this distinction, last month on the free plan opens exactly like a project
   * that never received anything: a flat chart and "connect your first app". The person
   * concludes KostLens LOST their data, which is the worst possible reading, because it
   * is the accusation that the product does not keep what it promises. The data is
   * there and what is missing is the plan; saying so is more honest and, on top of
   * that, it is the one place on the screen where subscribing solves what they want now.
   */
  const outsideWindow =
    overview.retentionFloor !== null &&
    `${month}-${String(totalDays).padStart(2, "0")}` < overview.retentionFloor;
  // No `!outsideWindow` here: a month outside the window leaves earlier, through its
  // own return, so repeating the condition would suggest the two cases still coexist
  // on the same screen.
  const isEmpty = overview.events === 0 && daily.length === 0;
  const currentMonth = new Date().toISOString().slice(0, 7);
  const today = month === currentMonth ? new Date().getUTCDate() : totalDays;
  const dayTotals = [...byDay.entries()].map(([, rows]) => rows.reduce((s, r) => s + r.costUsd, 0));
  const yMax = niceMax(Math.max(0, ...dayTotals));
  const avg = dayTotals.length > 1 ? dayTotals.reduce((s, t) => s + t, 0) / dayTotals.length : 0;
  // Days that actually received something, which is not the same as days elapsed:
  // a quiet weekend is not a missing day, and saying "3 of 31 recorded" is honest
  // about how much the average and the projection are standing on.
  const daysWithData = dayTotals.filter((t) => t > 0).length;
  /**
   * Hours since the last event arrived, and only once it is worth saying.
   *
   * Under an hour there is nothing to report; a badge that is always on screen
   * gets ignored on the one day it means an integration died. Only for the
   * current month, because "last event 40 days ago" is the correct and useless
   * answer while reading a closed month.
   */
  const staleFor =
    month === currentMonth && overview.lastEventAt
      ? Math.floor((Date.now() - new Date(overview.lastEventAt).getTime()) / 3_600_000) || null
      : null;
  const dayAverage = daysWithData > 0 ? overview.monthToDateUsd / daysWithData : 0;
  /** Month total per provider, so the legend carries the number and not just the colour. */
  const providerTotals = new Map<string, number>();
  for (const r of daily) providerTotals.set(r.provider, (providerTotals.get(r.provider) ?? 0) + r.costUsd);
  // A zero (or absent) limit would divide into Infinity and render "Infinity%".
  const budgetPct =
    budget && budget.monthlyLimitUsd > 0
      ? Math.round((overview.monthToDateUsd / budget.monthlyLimitUsd) * 100)
      : null;
  const featureTotal = overview.topFeatures.reduce((s, f) => s + f.costUsd, 0);
  const modelTotal = overview.topModels.reduce((s, m) => s + m.costUsd, 0);
  const unpriced = overview.unpricedModels ?? [];
  const unpricedEvents = unpriced.reduce((s, u) => s + u.events, 0);
  const presentProviders = PROVIDERS.filter((p) => daily.some((r) => r.provider === p.key));

  async function seedDemo() {
    setSeeding(true);
    try {
      await api(`/dev/seed-demo/${projectId}`, { method: "POST" });
      await load();
    } finally {
      setSeeding(false);
    }
  }

  /**
   * A month outside the plan's window: the notice is ONLY the notice.
   *
   * It used to sit alongside the rest of the screen, and the rest kept saying $0.00
   * spent, 0 events, 0% of budget and a flat chart. Anyone scrolling reads "there was
   * no spend in May", which is false: the data is stored and what is missing is the
   * plan. In a cost product, showing zero where the answer is unknown is the worst
   * defect there is, because it looks like a cheap month instead of a screen with no
   * answer.
   *
   * An early return rather than a condition in every block: that way there is no path
   * where a new card lands on the screen without anyone remembering this.
   */
  if (outsideWindow) {
    return (
      <div className="content">
        <div className="card notice">
          <strong>{month} is outside your plan's history window.</strong>
          <p>
            Your data for this month is still stored. We keep the daily totals of every account,
            paid or not. Your plan reads back to {overview.retentionFloor}, so this month is not
            shown. Upgrading opens it again immediately, with nothing to re-send from your side.
          </p>
          <p>
            {/* The route WITH the project. "/settings" is not a route (the real one is
                "/p/:projectId/settings"), so it fell through to the catch-all and led
                to the root: the button offering to subscribe took the person off the
                screen without showing any plan. */}
            <Link className="btn" to={`/p/${projectId}/settings`}>
              See plans
            </Link>
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="content">
      {/* All three paths live in <ColdStart>, in a single file. They used to be
          written by hand here and nowhere on the other screens; now every screen uses
          the same copy, and it changes in one place when it changes. */}
      {isEmpty && (
        <div className="card">
          <ColdStart projectId={projectId} what="Your month lands here" />
          {import.meta.env.DEV && (
            <div style={{ textAlign: "center", paddingBottom: 24 }}>
              <button className="btn" onClick={seedDemo} disabled={seeding}>
                {seeding ? "Loading..." : "Load demo data"}
              </button>
            </div>
          )}
        </div>
      )}

      {unpriced.length > 0 && (
        <div className="card notice">
          <strong>Some spend is missing from these totals.</strong>
          {/* This used to end at "wait for us to add it", which left the
              customer with nothing to do but send an email. They can price
              it themselves now, and that path also repairs the history. */}
          <p>
            {compact(unpricedEvents)} request
            {unpricedEvents === 1 ? "" : "s"} used{" "}
            {unpriced.length === 1 ? "a model" : `${unpriced.length} models`} we have no published
            price for, so {unpriced.length === 1 ? "it counts" : "they count"} as $0 and everything
            below is understated. Our catalog updates itself daily, so this usually fixes itself
            within a day. If you already know your rate, enter it and these requests are repriced
            within minutes.
          </p>
          <ul>
            {unpriced.map((u) => (
              <li key={`${u.provider}/${u.model}`}>
                <code>
                  {u.provider}/{u.model}
                </code>{" "}
                · {compact(u.events)} request{u.events === 1 ? "" : "s"}
              </li>
            ))}
          </ul>
          <div className="notice-actions">
            <Link className="btn small" to={`/p/${projectId}/settings`}>
              Set your rate
            </Link>
            <a href="mailto:support@kostlens.com?subject=Missing%20model%20price">
              Or tell us and we'll add it for everyone
            </a>
          </div>
        </div>
      )}

      <div className="kpis">
        <div className="card kpi">
          <div className="lbl">Month to date</div>
          <div className="val">{usd(overview.monthToDateUsd)}</div>
          {/**
           * The comparison, and the basis for it, in the line that was already
           * there. It used to say only "through 2026-07-31", which is a fact
           * nobody needed: the person picked the month, they know which one it
           * is. What they cannot know is whether the number above is normal.
           *
           * Naming the days compared is not decoration. A bare "+38%" invites
           * "against what?", and the honest answer, the same 12 days of last
           * month, is what makes the number quotable.
           */}
          <div className="sub2">
            {trend ? (
              <>
                <b className={trend.up ? "t-worse" : "t-better"}>
                  {trend.up ? "+" : ""}
                  {trend.pct}%
                </b>{" "}
                vs {usd(overview.previousUsd!)} in the same {overview.previousDays} day
                {overview.previousDays === 1 ? "" : "s"} last month
                {/* The year comparison rides on the same line rather than
                    taking a card of its own. It answers a slower question and
                    is read second: whether the business grew into the spend, or
                    the spend ran away from it. Only Scale's window reaches back
                    far enough for it to exist at all. */}
                {yearTrend && (
                  <>
                    {" · "}
                    <b className={yearTrend.up ? "t-worse" : "t-better"}>
                      {yearTrend.up ? "+" : ""}
                      {yearTrend.pct}%
                    </b>{" "}
                    vs {overview.yearAgoMonth}
                  </>
                )}
              </>
            ) : overview.previousFullUsd ? (
              /**
               * The fallback that replaced a false sentence.
               *
               * It used to read "nothing recorded last month to compare with",
               * which on the 1st of a month was simply untrue: the ratio had no
               * base because it compares the same DAYS, so on day one it looks
               * at day one of last month alone. July had spent $444 and the
               * screen announced there was nothing there.
               *
               * A total is the right answer this early. It is a fact rather
               * than a trend, it cannot be misread, and on the 1st it is the
               * number a person actually wants.
               */
              <>
                {overview.previousMonth} came to <b>{usd(overview.previousFullUsd)}</b> in full
              </>
            ) : overview.previousUsd === 0 ? (
              // Genuinely nothing last month, now that the whole month has been
              // checked rather than one day of it.
              "nothing recorded last month to compare with"
            ) : month === currentMonth ? (
              `through ${month}-${String(today).padStart(2, "0")}`
            ) : (
              "full month"
            )}
          </div>
        </div>
        <div className="card kpi">
          <div className="lbl">Projected invoice</div>
          {/* A dash, not "$0.00". Zero is a statement about spending and this is
              a statement about knowing, and on the second day of the month those
              are opposite things. The same dash the Budget card uses for the
              same reason, so the screen has one way of saying "no answer". */}
          <div className="val">
            {overview.projectedReady === false ? "-" : usd(overview.projectedUsd)}
          </div>
          {/**
           * What this number ASSUMES, said out loud.
           *
           * It read "linear from daily average", which describes the arithmetic
           * and hides the assumption that matters: every call is priced at the
           * provider's published per-token rate. That is right for anyone paying
           * per token and wrong for anyone on a flat subscription, and the
           * OpenTelemetry door we recommend for Claude Code is used by both.
           *
           * Someone on a $200 Max plan sees a projected "invoice" of $716 and
           * either panics or stops trusting the number. Neither is recoverable
           * in a product whose only claim is that its numbers are right, and the
           * word "invoice" is what makes it a claim rather than an estimate.
           *
           * The full fix is letting an account declare a source as a flat
           * subscription and showing both figures. Until then the assumption is
           * at least visible, which is the difference between an estimate and a
           * wrong statement.
           */}
          <div
            className="sub2"
            title="Every call is priced at the provider's published per-token rate. If this project's usage comes from a flat subscription (Claude Max, ChatGPT Business, a Cursor seat), this is what the same usage would cost on the API, not what you will be charged."
          >
            {overview.projectedReady === false
              ? "too early · needs two full days"
              : "average of finished days · at per-token rates"}
          </div>
        </div>
        <div className="card kpi">
          <div className="lbl">Events</div>
          <div className="val">{compact(overview.events)}</div>
          <div className="sub2">
            errors <b>{overview.events ? ((overview.errors / overview.events) * 100).toFixed(1) : "0.0"}%</b>
            {overview.events > 0 && <> · <b>{usd(overview.monthToDateUsd / overview.events)}</b> avg / event</>}
          </div>
        </div>
        <div className="card kpi">
          <div className="lbl">Budget</div>
          {/* The number follows the bar's colour. A percentage on its own forces you to
              READ it to know whether it is good or bad; the colour answers first. */}
          <div
            className="val"
            style={
              budgetPct === null
                ? undefined
                : { color: budgetPct >= 100 ? "var(--critical-ink)" : budgetPct >= 80 ? "var(--warning)" : undefined }
            }
          >
            {budgetPct === null ? "-" : `${budgetPct}%`}
          </div>
          <div className="sub2" style={{ marginBottom: 8 }}>
            {budget === null
              ? "no budget set"
              : budgetPct !== null && budgetPct >= 100
                ? // What people want to know once they blow the budget is not the
                  // percentage, it is HOW MUCH over: that is the number they take
                  // into the conversation.
                  // Both numbers and the gap on one line: what you spent, what
                  // you allowed, and the difference. Split across two sentences
                  // it read as two separate facts to reconcile.
                  `${usd(overview.monthToDateUsd)} of ${usd(budget.monthlyLimitUsd)} · ${usd(overview.monthToDateUsd - budget.monthlyLimitUsd)} over`
                : `${usd(overview.monthToDateUsd)} of ${usd(budget.monthlyLimitUsd)} monthly budget`}
          </div>
          <div className="meter">
            <i
              className={
                budgetPct === null ? "" : budgetPct >= 100 ? "over" : budgetPct >= 80 ? "warn" : ""
              }
              style={{ width: `${Math.min(budgetPct ?? 0, 100)}%` }}
            />
          </div>
        </div>
      </div>

      {/**
       * The two numbers, side by side, for a project whose seats are billed flat.
       *
       * Everything above this card is priced at the provider's published
       * per-token rate. For a team on Claude Max or a Cursor seat that rate
       * describes usage and not money, and until this card existed the screen
       * presented one as the other: a $200 subscription rendered as a $716
       * "projected invoice".
       *
       * The ratio is the part worth reading, and it cuts both ways. Above 1x
       * the seats are earning their price, which is the sentence a buyer
       * repeats to whoever approves the spend. Below 1x they are not, and that
       * is an idle seat nobody could see before.
       *
       * Hidden entirely when nothing is declared: a card of zeros teaches
       * people to skip that part of the screen.
       */}
      {overview.subscriptionMonthlyUsd > 0 && (
        <div className="card">
          <div className="head">
            <div>
              <h2>Flat subscriptions</h2>
              <div className="sub">
                {overview.subscriptionSeats} seat
                {overview.subscriptionSeats === 1 ? "" : "s"} billed at a fixed price, whatever
                the usage
              </div>
            </div>
            <div className="t-muted">
              {usd(overview.subscriptionMonthlyUsd)} / month
            </div>
          </div>
          <p className="sub" style={{ marginTop: 4 }}>
            {(() => {
              const paid = overview.subscriptionMonthlyUsd;
              const tracked = overview.monthToDateUsd;
              const ratio = tracked / paid;
              const label = `${ratio < 10 ? ratio.toFixed(1) : ratio.toFixed(0)}x`;
              return ratio >= 1 ? (
                <>
                  This month's usage would have cost <b>{usd(tracked)}</b> at per-token rates,
                  which is <b className="t-better">{label}</b> what the seats cost. The seats are
                  paying for themselves.
                </>
              ) : (
                <>
                  This month's usage would have cost <b>{usd(tracked)}</b> at per-token rates,
                  or <b className="t-worse">{label}</b> what the seats cost. Paying per token
                  would be cheaper at this level of use, or some seats are idle.
                </>
              );
            })()}
          </p>
          <p className="sub t-muted" style={{ marginTop: 0 }}>
            The figures above this card, including the projected invoice, are per-token rates.
            What you are actually charged for these seats is the {usd(overview.subscriptionMonthlyUsd)} on
            the right.
          </p>
        </div>
      )}

      <div className="card">
        <div className="head">
          <div>
            <h2>Daily spend</h2>
            <div className="sub">
              {/* Days are UTC days, for the same reason months are: it is the
                  boundary the provider bills on. Stated here too because this
                  is where someone counts back to "yesterday" and can land on
                  the wrong bar. */}
              {/* Was "2026-08 · stacked by provider · days in UTC", which
                  describes the chart to someone already looking at it. How many
                  days actually carry data, and what a day costs on average, are
                  facts you cannot get by looking, and the first one also explains
                  on its own why the projection is still thin early in a month. */}
              {month} · {daysWithData} of {totalDays} day{totalDays === 1 ? "" : "s"} recorded
              {daysWithData > 0 && <> · {usd(dayAverage)}/day average</>} · UTC
              {deploysList.length > 0 && " · ▲ deploy"}
              {/* Quiet unless it has been quiet. Under an hour there is nothing
                  to report, and a line that always says something is a line
                  nobody reads on the day it matters. */}
              {staleFor !== null && (
                <>
                  {" · "}
                  <b className={staleFor >= 24 ? "t-worse" : undefined}>
                    last event {staleFor >= 24 ? `${Math.round(staleFor / 24)}d` : `${staleFor}h`} ago
                  </b>
                </>
              )}
            </div>
          </div>
          {presentProviders.length > 0 && (
            <div className="legend" role="list">
              {/* The legend already occupied this space saying only which colour
                  is which. Adding the month total per provider costs no room and
                  answers "who is the expensive one?" without opening Costs. */}
              {presentProviders.map((p) => (
                <span role="listitem" key={p.key}>
                  <i style={{ background: p.cssVar }} />
                  {p.name} <b className="t-dim">{usd(providerTotals.get(p.key) ?? 0)}</b>
                </span>
              ))}
            </div>
          )}
        </div>
        <div className="chart-wrap">
          <div className="gridlines">
            {[yMax, yMax / 2, 0].map((v) => (
              <div className="gl" key={v}>
                <span>{axisLabel(v)}</span>
              </div>
            ))}
          </div>
          <div className="bars">
            {Array.from({ length: totalDays }, (_, i) => {
              const dayNum = i + 1;
              const dayKey = `${month}-${String(dayNum).padStart(2, "0")}`;
              const rows = byDay.get(dayKey) ?? [];
              const total = rows.reduce((s, r) => s + r.costUsd, 0);
              const isFuture = dayNum > today;
              const isSpike = avg > 0 && total > 3 * avg;
              const ordered = PROVIDERS.filter((p) => rows.some((r) => r.provider === p.key));
              return (
                <div
                  className={`day${isFuture ? " future" : ""}`}
                  key={dayKey}
                  onMouseMove={(e) =>
                    !isFuture && total > 0 && setTip({ x: e.clientX, y: e.clientY, day: dayKey, rows })
                  }
                  onMouseLeave={() => setTip(null)}
                >
                  {isSpike && (
                    <span className="spike-dot" aria-label="spend anomaly">
                      <TriangleAlert size={10} strokeWidth={2.25} aria-hidden />
                    </span>
                  )}
                  {deploysByDay.has(dayKey) && (
                    <span className="deploy-dot" aria-label="deploy">▲</span>
                  )}
                  {isFuture ? (
                    <div className="stub" />
                  ) : (
                    [...ordered].reverse().map((p, idx) => {
                      const cost = rows.filter((r) => r.provider === p.key).reduce((s, r) => s + r.costUsd, 0);
                      return (
                        <div
                          key={p.key}
                          className={`seg${idx === 0 ? " top" : ""}`}
                          style={{
                            background: p.cssVar,
                            height: Math.max(total > 0 ? 2 : 0, (cost / yMax) * 198),
                          }}
                        />
                      );
                    })
                  )}
                </div>
              );
            })}
          </div>
        </div>
        <div className="xrow" aria-hidden="true">
          {Array.from({ length: totalDays }, (_, i) => (
            <span key={i}>{(i + 1) % 2 === 1 ? i + 1 : ""}</span>
          ))}
        </div>
      </div>

      <div className="duo">
        <div className="card">
          <h2>Top models</h2>
          <div className="sub">By cost, month to date</div>
          {overview.topModels.map((m) => (
            <div className="rowline" key={m.model}>
              <span className="name" title={m.model}>{m.model}</span>
              <span className="track">
                <i
                  style={{
                    width: `${(m.costUsd / (overview.topModels[0]?.costUsd || 1)) * 100}%`,
                    background: providerColor(m.provider),
                  }}
                />
              </span>
              <span className="num">{usd(m.costUsd)}</span>
              <span className="share">{modelTotal ? Math.round((m.costUsd / modelTotal) * 100) : 0}%</span>
            </div>
          ))}
          {/* Same reason as "Everyone else" below: a top five with no remainder
              reads as the whole list. Here it also warns that the model actually
              driving a bill might not be on screen. */}
          {overview.topModels.length > 0 && modelTotal < overview.monthToDateUsd - 0.005 && (
            <div className="rowline t-muted">
              <span className="name">Other models</span>
              <span className="track" />
              <span className="num">{usd(overview.monthToDateUsd - modelTotal)}</span>
              <span className="share">
                {Math.round(((overview.monthToDateUsd - modelTotal) / overview.monthToDateUsd) * 100)}%
              </span>
            </div>
          )}
          {overview.topModels.length === 0 && <div className="sub">No data for this month.</div>}
        </div>
        <div className="card">
          <h2>Top features</h2>
          <div className="sub">From SDK tags · untagged = requests without a feature tag</div>
          {overview.topFeatures.map((f) => (
            <div className="rowline" key={f.feature ?? "untagged"}>
              <span className="name">{f.feature ?? "untagged"}</span>
              <span className="track">
                <i style={{ width: `${(f.costUsd / (overview.topFeatures[0]?.costUsd || 1)) * 100}%` }} />
              </span>
              <span className="num">{usd(f.costUsd)}</span>
              <span className="share">{featureTotal ? Math.round((f.costUsd / featureTotal) * 100) : 0}%</span>
            </div>
          ))}
          {overview.topFeatures.length === 0 && <div className="sub">No data for this month.</div>}
        </div>
      </div>

      <div className="duo2">
        <div className="card">
          <h2>Top customers</h2>
          <div className="sub">Cost per end user, month to date</div>
          <div className="tbl-scroll">
            <table>
              <thead>
                <tr>
                  <th>Customer</th>
                  <th className="num">Events</th>
                  <th className="num">Cost (MTD)</th>
                </tr>
              </thead>
              <tbody>
                {users.map((u) => (
                  <tr key={u.endUserId}>
                    <td className="cust">{u.endUserId}</td>
                    <td className="num t-dim">{compact(u.events)}</td>
                    <td className="num">{usd(u.costUsd)}</td>
                  </tr>
                ))}
                {/**
                 * What the top five are NOT, which is the more useful half.
                 *
                 * Five rows out of context invite the wrong conclusion: whoever
                 * reads them adds them up and believes that is the month. A bare
                 * total would fix that and stop there; naming the REMAINDER also
                 * answers whether the spend is concentrated in a few customers or
                 * spread across everyone, and those two situations call for
                 * opposite decisions.
                 */}
                {users.length > 0 &&
                  (() => {
                    const shown = users.reduce((s, u) => s + u.costUsd, 0);
                    const rest = overview.monthToDateUsd - shown;
                    if (rest <= 0.005) return null;
                    return (
                      <tr className="total-row">
                        <td className="t-muted">Everyone else</td>
                        <td className="num t-dim">-</td>
                        <td className="num t-muted">{usd(rest)}</td>
                      </tr>
                    );
                  })()}
                {users.length === 0 && (
                  <tr>
                    <td colSpan={3} className="t-muted">
                      Tag requests with an endUserId to see cost per customer.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
        <div className="card">
          <h2>Alerts</h2>
          <div className="sub">Most recent</div>
          {alerts.map((a) => (
            <div className="alert" key={a.id}>
              <div className={`ic ${a.kind === "anomaly" ? "warn" : "info"}`}>
                {a.kind === "anomaly" ? (
                  <TriangleAlert size={13} strokeWidth={2} aria-hidden />
                ) : (
                  <Gauge size={13} strokeWidth={2} aria-hidden />
                )}
              </div>
              <div>
                <div className="t">{a.title}</div>
                <div className="d">{a.body}</div>
              </div>
              <div className="when">{timeAgo(a.sentAt)}</div>
            </div>
          ))}
          {alerts.length === 0 && <div className="sub">All quiet. No alerts yet.</div>}
        </div>
      </div>

      {/* Renders itself only when an account connection actually imported
          something, so SDK-only projects never see an empty panel. */}
      {/* Directly above the imported panel: the gap is the question somebody
          asks the moment they see two sources of truth on one page. */}
      <Reconcile projectId={projectId} month={month} />
      <ImportedUsage projectId={projectId} month={month} />

      {tip && (
        <div
          className="tip"
          style={{ left: Math.min(tip.x + 14, window.innerWidth - 220), top: tip.y + 14 }}
        >
          <div className="t">{tip.day}</div>
          {PROVIDERS.filter((p) => tip.rows.some((r) => r.provider === p.key)).map((p) => (
            <div className="r" key={p.key}>
              <span><i style={{ background: p.cssVar }} />{p.name}</span>
              <span>{usd(tip.rows.filter((r) => r.provider === p.key).reduce((s, r) => s + r.costUsd, 0))}</span>
            </div>
          ))}
          <div className="r total">
            <span>Total</span>
            <span>{usd(tip.rows.reduce((s, r) => s + r.costUsd, 0))}</span>
          </div>
          {/* The triangle already marked the spike; it just did not say HOW MUCH. An
              alert icon with no number forces people to compare bars by eye to work
              out whether it was 3x or 30x, and it is the magnitude that decides
              whether it is worth interrupting the day to investigate. */}
          {(() => {
            const total = tip.rows.reduce((s, r) => s + r.costUsd, 0);
            if (!(avg > 0 && total > 3 * avg)) return null;
            // WHICH provider carried the spike, not just that there was one. The
            // magnitude decides whether to interrupt the day; the culprit decides
            // where to look first, and it is already in the rows behind the tooltip.
            const worst = [...tip.rows].sort((a, b) => b.costUsd - a.costUsd)[0];
            const name = PROVIDERS.find((p) => p.key === worst?.provider)?.name;
            return (
              <div className="r" style={{ color: "var(--warning)" }}>
                <span>
                  <TriangleAlert size={10} strokeWidth={2.25} aria-hidden /> Spike
                </span>
                <span>
                  {(total / avg).toFixed(1)}× average{name ? `, mostly ${name}` : ""}
                </span>
              </div>
            );
          })()}
          {(deploysByDay.get(tip.day) ?? []).map((d) => (
            <div className="r" key={d.id}>
              <span style={{ color: "var(--accent)" }}>▲ deploy</span>
              <span style={{ fontVariantNumeric: "normal" }}>
                {d.label || (d.sha ? d.sha.slice(0, 7) : "release")}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
