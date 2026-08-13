import { useCallback, useEffect, useState } from "react";
import type { AuditAction, PlanId } from "@kostlens/shared";
import { api } from "../lib/api.js";

/**
 * Who changed what, inside the organization.
 *
 * This product's most expensive actions are silent. A negotiated rate saved
 * wrong changes the cost the whole company reads; a revoked key brings down a
 * colleague's pipeline; a loosened budget switches off the alert that existed
 * to warn them. None of them breaks anything at the time, so none of them
 * leaves another trace, and the question "who did this?" arrives weeks later.
 *
 * Shown only to owners and admins, and only on a paid plan: on the free plan
 * the account is one person, and every line would name whoever is reading it.
 */

interface Entry {
  id: string;
  actorEmail: string;
  action: string;
  target: string;
  details: Record<string, unknown> | null;
  ts: string;
}

interface Response {
  plan: string;
  retentionFloor: string | null;
  entries: Entry[];
}

/**
 * One sentence per action, written from the reader's side.
 *
 * The technical name ("price.overridden") is good for the database and awful
 * for the screen: whoever opens this wants to read what happened, not decode
 * an identifier.
 */
/**
 * `Record<AuditAction, ...>` and not `Record<string, ...>`, which is the whole
 * point of this type.
 *
 * With `string` the map was free to be incomplete, and it was: `month.closed`
 * was added to the writing side on 05/08/2026 and shipped with no entry here,
 * so the single most consequential row in the log (who signed a month off)
 * rendered as `month.closed 2026-07`, which reads like a row that escaped the
 * database rather than a sentence somebody wrote. The fallback below hid it.
 *
 * Now adding an action fails typecheck until somebody writes its sentence. The
 * fallback stays anyway, for rows written by a version older than this build.
 */
const SENTENCE: Record<AuditAction, (target: string) => string> = {
  "project.created": (t) => `created the project ${t}`,
  "project.renamed": (t) => `renamed a project to ${t}`,
  "project.deleted": (t) => `deleted the project ${t}`,
  "key.created": (t) => `created the API key ${t}`,
  // The NEW name, because that is what the reader is looking at in the table.
  // Renaming rewrites how past spend is explained, so it is not cosmetic.
  "key.renamed": (t) => `renamed an API key to ${t}`,
  "key.revoked": (t) => `revoked the API key ${t}`,
  "connection.created": (t) => `connected ${t}`,
  "connection.deleted": (t) => `removed the connection ${t}`,
  "budget.set": (t) => `changed the budget on ${t}`,
  "budget.removed": (t) => `removed the budget on ${t}`,
  "price.overridden": (t) => `set a negotiated rate for ${t}`,
  "price.override_removed": (t) => `removed the negotiated rate for ${t}`,
  "notifications.changed": (t) => `changed where alerts go for ${t}`,
  "usage.imported": (t) => `imported usage into ${t}`,
  // The detail line carries the range and the source, and it matters more here
  // than anywhere else: this is the one action that makes past spend smaller.
  "usage.removed": (t) => `removed usage from ${t}`,
  // Worth a line of its own: declaring a flat subscription changes how every
  // cost figure on the Overview should be read, so it belongs beside budgets
  // and negotiated rates rather than being filed as a settings tweak.
  "subscription.added": (t) => `declared the flat subscription ${t}`,
  "subscription.removed": (t) => `removed the flat subscription ${t}`,
  "member.invited": (t) => `invited ${t}`,
  "member.joined": (t) => `joined the organization`,
  "member.removed": (t) => `removed ${t} from the organization`,
  "member.role_changed": (t) => `changed the role of ${t}`,
  // No target: the author is the person themselves, and the line already shows
  // them in front. "left the organization" repeating the email would read as
  // two people.
  "member.left": () => `left the organization`,
  // The target is the month, and "signed off" is the deliberate wording: this
  // is not a setting somebody changed, it is a figure a person put their name
  // to. The detail line carries how many providers went with it.
  "month.closed": (t) => `signed off ${t}`,
};

/** The values that changed, flattened onto one line: "input 0.3 - output 1". */
function detailLine(details: Record<string, unknown> | null): string {
  if (!details) return "";
  return Object.entries(details)
    .filter(([, v]) => v !== null && v !== undefined && v !== "")
    .map(([k, v]) => `${k}: ${String(v)}`)
    .join(" · ");
}

const when = (iso: string) =>
  new Date(iso).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });

export function ActivityLog({
  organizationId,
  plan,
}: {
  organizationId: string;
  plan: PlanId | null;
}) {
  const [state, setState] = useState<"loading" | "ready" | "locked" | "error">("loading");
  const [data, setData] = useState<Response | null>(null);

  const load = useCallback(async () => {
    /**
     * On Free the answer is known before asking, so do not ask.
     *
     * The card still renders, locked: it is the plan selling itself, and that
     * is the whole reason this component draws anything on a free account. What
     * goes away is a request whose only possible outcome is a 402, which every
     * Settings load printed in red in the browser console. To anyone who opens
     * devtools while evaluating the product, that reads as a broken screen.
     *
     * `null` is not free. It means the plan has not loaded, and then we ask, and
     * the 402 branch below still catches it.
     */
    if (plan === "free") {
      setState("locked");
      return;
    }
    setState("loading");
    try {
      setData(await api<Response>(`/v1/orgs/${organizationId}/audit`));
      setState("ready");
    } catch (err) {
      // A 402 is not a failure: it is the free account, which has its own answer.
      setState((err as { status?: number })?.status === 402 ? "locked" : "error");
    }
  }, [organizationId, plan]);

  useEffect(() => {
    void load();
  }, [load]);

  if (state === "loading") return null;

  return (
    <div className="card">
      <h2>Activity</h2>
      <div className="sub">Who changed what in this organization</div>

      {/* No link to plans: this card only appears in Settings, and the plan
          card with the upgrade buttons is at the top of the SAME page. The link
          that used to be here pointed at "/settings", which is not a route (the
          real one is "/p/:projectId/settings"), so it fell through to the
          catch-all and took the person to the Overview. */}
      {state === "locked" && (
        <p className="t-muted">
          The activity log needs a paid plan. On Free the account has a single person, so every
          line would name the person reading it.
        </p>
      )}

      {state === "error" && (
        <p className="t-muted">
          Could not load the activity log.{" "}
          <button className="btn ghost small" onClick={() => void load()}>
            Try again
          </button>
        </p>
      )}

      {state === "ready" && data!.entries.length === 0 && (
        <p className="t-muted">
          Nothing changed yet. Rates, budgets, keys, connections and projects show up here.
        </p>
      )}

      {state === "ready" && data!.entries.length > 0 && (
        <>
          <div className="tbl-scroll" style={{ marginTop: 14 }}>
            <table>
              <thead>
                <tr>
                  <th>When</th>
                  <th>Who</th>
                  <th>What</th>
                </tr>
              </thead>
              <tbody>
                {data!.entries.map((e) => (
                  <tr key={e.id}>
                    <td className="t-muted nowrap">{when(e.ts)}</td>
                    {/* "Someone" and not a blank space: on removing a member and
                        changing a role, better-auth hands over who the action
                        happened to, never who did it. The row still earns its
                        place through WHAT and WHEN, and an empty cell would read
                        as a defect in the screen. */}
                    <td className="cust">
                      {e.actorEmail || <span className="t-muted">Someone</span>}
                    </td>
                    <td>
                      {/* The cast is at the LOOKUP and not on the map, on
                          purpose. What arrives from the API is whatever string
                          is stored, including rows written by a build older
                          than this one, so the fallback has to stay reachable.
                          Widening the map instead would put the hole back. */}
                      {SENTENCE[e.action as AuditAction]?.(e.target) ??
                        `${e.action} ${e.target}`}
                      {detailLine(e.details) && (
                        <div className="sub">{detailLine(e.details)}</div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {data!.retentionFloor && (
            <div className="sub">
              Showing activity back to {data!.retentionFloor}, the history window of your plan.
            </div>
          )}
        </>
      )}
    </div>
  );
}
