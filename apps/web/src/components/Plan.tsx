import { useCallback, useEffect, useState } from "react";
import { PLANS, PLAN_ORDER, type PlanId } from "@kostlens/shared";
import { api } from "../lib/api.js";
import { useToast } from "./Toast.js";

/**
 * Subscription self-service.
 *
 * Upgrading sends you to Stripe Checkout; everything after that (changing
 * tier, changing card, cancelling, downloading invoices) sends you to
 * Stripe's billing portal. None of it is rebuilt here on purpose: proration,
 * tax and dunning are easy to get subtly wrong, and wrong means charging
 * someone the wrong amount. The webhook keeps our plan row in step with
 * whatever happens over there.
 *
 * Until Stripe keys exist the whole card degrades to what is true today:
 * the current plan and its limits, with no buttons that would 503.
 */

interface Billing {
  plan: PlanId;
  status: string;
  billingEnabled: boolean;
  canManage: boolean;
  /** Already has a live subscription: plan changes go through the portal, not checkout. */
  hasSubscription: boolean;
}

/**
 * What subscribing changes, one line per plan.
 *
 * The button used to say only the price, and whoever arrived here after
 * hitting a limit was left not knowing whether paying solves their problem.
 * The answer lived on the landing page, that is, OUTSIDE the product, at the
 * exact moment of the decision.
 *
 * And it is the DELTA, not the whole table: the full comparison between the
 * three plans is the sales page's job, and repeating it here would mean
 * maintaining the same list in two places. It derives from PLANS, so a new
 * limit shows up here on its own instead of becoming copy that ages.
 */
function gainOf(p: PlanId): string {
  const { maxMembers, maxProjects, retentionDays } = PLANS[p];
  const capacity =
    maxMembers === Infinity && maxProjects === Infinity
      ? "Unlimited people and projects"
      : `${maxMembers} people · ${maxProjects} projects`;
  // Past a year the number of days is not what matters, being able to compare
  // with the same month last year is. It is the one thing Scale does and Pro
  // does not.
  const history =
    retentionDays >= 365
      ? `${retentionDays} days of history, enough to compare with last year`
      : `${retentionDays} days of history`;
  return `${capacity} · ${history}`;
}

export function Plan({ organizationId }: { organizationId: string }) {
  const toast = useToast();
  const [info, setInfo] = useState<Billing | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const res = await api<Billing>(`/v1/orgs/${organizationId}/billing`);
    setInfo(res);
  }, [organizationId]);

  useEffect(() => {
    load().catch(() => setInfo(null));
  }, [load]);

  async function go(path: string, body?: unknown) {
    setBusy(true);
    try {
      const res = await api<{ url: string }>(path, {
        method: "POST",
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      window.location.href = res.url;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't reach billing.");
      setBusy(false);
    }
  }

  const plan = info?.plan ?? "free";
  const current = PLANS[plan];
  const upgrades = PLAN_ORDER.filter((p) => p !== "free" && PLANS[p].priceUsd > current.priceUsd);

  return (
    <div className="card">
      <div className="head">
        <div>
          <h2>Plan</h2>
          <div className="sub">
            {current.name} · {current.maxMembers === Infinity ? "unlimited" : current.maxMembers}{" "}
            {current.maxMembers === 1 ? "person" : "people"} ·{" "}
            {current.maxProjects === Infinity ? "unlimited" : current.maxProjects}{" "}
            {current.maxProjects === 1 ? "project" : "projects"} · {current.retentionDays}-day history
            {current.priceUsd > 0 && ` · $${current.priceUsd}/month`}
            {info && info.status !== "active" && ` · ${info.status}`}
          </div>
        </div>
        {info?.canManage && (
          <button
            className="btn ghost"
            disabled={busy}
            onClick={() => go(`/v1/orgs/${organizationId}/billing/portal`)}
          >
            Manage subscription
          </button>
        )}
      </div>

      {info?.billingEnabled && upgrades.length > 0 && (
        <div className="plan-opts">
          {upgrades.map((p) => (
            <div className="plan-opt" key={p}>
              <button
                className="btn"
                disabled={busy}
                onClick={() =>
                  // With a live subscription the path is the portal: a second
                  // checkout would create a second subscription and the
                  // customer would pay for both plans. The API refuses that
                  // with a 409, but a button that only ever errors is not an
                  // interface.
                  info.hasSubscription
                    ? go(`/v1/orgs/${organizationId}/billing/portal`)
                    : go(`/v1/orgs/${organizationId}/billing/checkout`, { plan: p })
                }
              >
                Upgrade to {PLANS[p].name} · ${PLANS[p].priceUsd}/mo
              </button>
              <span className="gain">{gainOf(p)}</span>
            </div>
          ))}
        </div>
      )}

      {info && !info.billingEnabled && (
        <div className="sub" style={{ marginTop: 10 }}>
          Need a longer history than {current.retentionDays} days, or something this page does not
          cover? Write to <a href="mailto:support@kostlens.com">support@kostlens.com</a> and we
          will sort it out the same day.
        </div>
      )}

      {info?.canManage && (
        <div className="sub" style={{ marginTop: 10 }}>
          Changing tier, updating the card, invoices and cancelling all live under Manage
          subscription.
        </div>
      )}
    </div>
  );
}
