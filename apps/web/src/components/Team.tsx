import { useCallback, useEffect, useState, type FormEvent } from "react";
import { authClient } from "../lib/auth.js";
import { useToast } from "./Toast.js";
import { ConfirmDialog, useConfirm } from "./Confirm.js";

/**
 * Organization membership: who is in, who was invited, and the name on the
 * account.
 *
 * The plumbing existed from day one (better-auth ships members and
 * invitations) but there was no screen for it, so an organization was
 * effectively single-player: no second person could ever get in. That is a
 * blocker for the first real customer, where several people need to see the
 * numbers.
 *
 * Invitations do not depend on email being configured. The link is shown
 * here to copy and send however you like; once a mail provider is wired the
 * same invite also arrives in the invitee's inbox.
 */

interface MemberRow {
  id: string;
  role: string;
  /** Compared against the session to find your own row. Id and not email: email changes. */
  userId?: string | null;
  user?: { name?: string | null; email?: string | null } | null;
}
interface InviteRow {
  id: string;
  email: string;
  role?: string | null;
  status: string;
  expiresAt: string;
}

const ROLES = ["member", "admin"] as const;

/**
 * The role travels in lower case through the API because it is a value, not a
 * piece of copy. On screen it is the name of a thing, and a table column in
 * lower case looks like raw data escaping the database instead of a label
 * somebody chose.
 *
 * A map and not `text-transform: capitalize`: the same label appears inside an
 * <option>, where text transforms are not reliable across browsers, and the
 * value being sent has to stay lower case.
 */
const ROLE_LABEL: Record<string, string> = { member: "Member", admin: "Admin", owner: "Owner" };
const roleLabel = (role?: string | null): string => ROLE_LABEL[role ?? "member"] ?? role ?? "Member";

/**
 * What each role does, written where the choice is made.
 *
 * The invite selector showed "member" and "admin" in lower case and nothing
 * else, which means someone decided a colleague's access in the dark. That got
 * worse when budgets and alert delivery started requiring a role: the
 * difference between the two stopped being abstract.
 *
 * It gets worse again because of a good decision taken elsewhere: whoever is
 * not allowed gets a 404 and not a 403, so nobody can discover what exists.
 * The price of that is that picking the wrong role does not produce "you do
 * not have permission", it produces a screen that looks broken. Explaining
 * BEFOREHAND is what pays that price.
 */
const ROLE_DOES: Record<string, string> = {
  member:
    "Sees every cost, alert and report, creates projects and ingest keys. Cannot change budgets, alert delivery or negotiated rates.",
  admin:
    "Everything a member does, plus budgets, alert delivery, negotiated rates, revoking keys, deleting projects, the team and the subscription.",
  owner: "Same as an admin. Created the organization, and cannot be removed from it.",
};

export function Team({
  organizationId,
  canManage,
}: {
  organizationId: string;
  /** Owner or admin. A plain member sees the list and not the controls. */
  canManage: boolean;
}) {
  const toast = useToast();
  const { confirm, request: confirmRequest, close: closeConfirm } = useConfirm();
  const [name, setName] = useState("");
  const [members, setMembers] = useState<MemberRow[]>([]);
  const [invites, setInvites] = useState<InviteRow[]>([]);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<(typeof ROLES)[number]>("member");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastLink, setLastLink] = useState<string | null>(null);
  const [unsupported, setUnsupported] = useState(false);
  const session = authClient.useSession();
  const myUserId = session.data?.user.id ?? null;

  const load = useCallback(async () => {
    try {
      const { data } = await authClient.organization.getFullOrganization({
        query: { organizationId },
      });
      const org = data as unknown as {
        name?: string;
        members?: MemberRow[];
        invitations?: InviteRow[];
      } | null;
      if (!org) {
        setUnsupported(true);
        return;
      }
      setName(org.name ?? "");
      setMembers(org.members ?? []);
      setInvites((org.invitations ?? []).filter((i) => i.status === "pending"));
    } catch {
      setUnsupported(true);
    }
  }, [organizationId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function run(fn: () => Promise<{ error?: { message?: string } | null }>, ok: string) {
    setBusy(true);
    setError(null);
    try {
      const { error: err } = await fn();
      if (err) {
        setError(err.message ?? "Something went wrong.");
        return false;
      }
      toast.success(ok);
      await load();
      return true;
    } catch {
      setError("Couldn't reach the server. Try again.");
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function rename(e: FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    await run(
      () =>
        authClient.organization.update({
          organizationId,
          data: { name: name.trim() },
        }),
      "Organization renamed.",
    );
  }

  async function invite(e: FormEvent) {
    e.preventDefault();
    if (!email.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const { data, error: err } = await authClient.organization.inviteMember({
        organizationId,
        email: email.trim(),
        role,
      });
      if (err) {
        setError(err.message ?? "Couldn't send the invitation.");
        return;
      }
      const id = (data as unknown as { id?: string } | null)?.id;
      if (id) setLastLink(`${window.location.origin}/accept-invite?id=${id}`);
      setEmail("");
      toast.success("Invitation created.");
      await load();
    } catch {
      setError("Couldn't reach the server. Try again.");
    } finally {
      setBusy(false);
    }
  }

  if (unsupported) return null;

  return (
    <>
      <ConfirmDialog request={confirmRequest} onClose={closeConfirm} />
      <div className="card">
        <h2>Organization</h2>
        <div className="sub">
          {canManage
            ? "The name your team sees. Projects and billing belong to it."
            : `${name}. Projects and billing belong to it.`}
        </div>
        {canManage && (
          <form onSubmit={rename} className="inline-form">
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Organization name"
              aria-label="Organization name"
            />
            <button className="btn" disabled={busy}>
              Save
            </button>
          </form>
        )}
      </div>

      <div className="card">
        <h2>Team</h2>
        {/* This used to say only that "admins invite and remove", which was the
            smallest part of what the role does and went stale when budgets,
            alerts and rates started requiring it. What the role does now lives
            in the list below the table, in full, instead of being summarised
            here by halves. */}
        <div className="sub">
          Everyone here sees this organization's projects, costs and alerts.
        </div>
        {error && <div className="err" style={{ marginBottom: 10 }}>{error}</div>}

        <div className="tbl-scroll">
          <table>
            <thead>
              <tr><th>Member</th><th>Email</th><th>Role</th><th></th></tr>
            </thead>
            <tbody>
              {members.map((m) => (
                <tr key={m.id}>
                  <td>{m.user?.name || "-"}</td>
                  <td className="cust">{m.user?.email || "-"}</td>
                  <td>{roleLabel(m.role)}</td>
                  <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                    {/* Promoting and demoting existed in the API and on no
                        screen. That became a dead end the day budgets and
                        alerts started requiring a role: an invitation arrives
                        as member (the selector's default), and without this
                        button the only way to grant the access would be to
                        remove the person and invite them again. The owner is
                        left out: demoting whoever answers for the account and
                        the billing is not a routine operation.

                        YOUR OWN row is left out too, and that is what prevents
                        a trap: an admin would see "Make member" next to their
                        own name, and one click would take away precisely the
                        permission to promote themselves back. They would be
                        left depending on the owner to undo it. */}
                    {canManage && m.role !== "owner" && m.userId !== myUserId && (
                      <>
                        <button
                          className="btn ghost small"
                          disabled={busy}
                          onClick={async () => {
                            const promoting = m.role !== "admin";
                            const who = m.user?.email || "This person";
                            const ok = await confirm({
                              title: promoting ? "Make an admin?" : "Make a member?",
                              body: promoting
                                ? `${who} will be able to change budgets, alert delivery and negotiated rates, revoke keys, delete projects, and manage the team and the subscription.`
                                : `${who} keeps full read access and can still create projects and keys, but stops being able to change budgets, rates and the team.`,
                              action: promoting ? "Make admin" : "Make member",
                            });
                            if (!ok) return;
                            await run(
                              () =>
                                authClient.organization.updateMemberRole({
                                  organizationId,
                                  memberId: m.id,
                                  role: promoting ? "admin" : "member",
                                }),
                              promoting ? "Now an admin." : "Now a member.",
                            );
                          }}
                        >
                          {m.role === "admin" ? "Make member" : "Make admin"}
                        </button>{" "}
                      </>
                    )}
                    {/* Leaving on your own has its own route, and using the
                        remove one instead would break two things: the dialog
                        would talk about you in the third person, and the
                        activity log would record "removed" when what happened
                        was "left". The distinction exists so whoever
                        investigates knows nobody on the inside decided
                        anything.

                        It does not appear for the owner: the route refuses to
                        let the only owner leave, and a button that only ever
                        errors is not an interface. */}
                    {m.userId === myUserId && m.role !== "owner" && members.length > 1 && (
                      <button
                        className="btn ghost small"
                        disabled={busy}
                        onClick={async () => {
                          const ok = await confirm({
                            title: "Leave this organization?",
                            body: "You lose access to its projects, costs and alerts. Only an owner or admin can let you back in.",
                            action: "Leave",
                          });
                          if (!ok) return;
                          const left = await run(
                            () => authClient.organization.leave({ organizationId }),
                            "You left the organization.",
                          );
                          // A real reload: the rest of the dashboard would keep
                          // showing projects this person just lost access to,
                          // until they happened to navigate somewhere.
                          //
                          // `replace` and not `href`: Back would otherwise
                          // return to the Team page of the organization they
                          // just left, which now answers 404 for them.
                          if (left) window.location.replace("/");
                        }}
                      >
                        Leave
                      </button>
                    )}
                    {/* An organization with nobody in it is unreachable
                        forever, so the last member can never be removed. */}
                    {canManage && m.role !== "owner" && m.userId !== myUserId && members.length > 1 && (
                      <button
                        className="btn ghost small"
                        disabled={busy}
                        onClick={async () => {
                          const ok = await confirm({
                            title: "Remove from the team?",
                            body: `${m.user?.email || "This person"} loses access to this organization's projects, costs and alerts.`,
                            action: "Remove",
                          });
                          if (!ok) return;
                          await run(
                            () =>
                              authClient.organization.removeMember({
                                organizationId,
                                memberIdOrEmail: m.id,
                              }),
                            "Member removed.",
                          );
                        }}
                      >
                        Remove
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {/* A pending invitation is the business of whoever invites. Without
            this guard a plain member saw who was being called into the company,
            and got a "Cancel" that would come back as an error. The link itself
            grants nobody access (accepting requires being signed in as the
            invited email), but who is joining is information for whoever looks
            after the team. */}
        {canManage && invites.length > 0 && (
          <>
            <div className="sub" style={{ marginTop: 18, marginBottom: 0 }}>Pending invitations</div>
            <div className="tbl-scroll">
              <table>
                <thead>
                  <tr><th>Email</th><th>Role</th><th>Expires</th><th></th></tr>
                </thead>
                <tbody>
                  {invites.map((i) => (
                    <tr key={i.id}>
                      <td className="cust">{i.email}</td>
                      <td>{roleLabel(i.role)}</td>
                      <td>{new Date(i.expiresAt).toLocaleDateString("en-US")}</td>
                      <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                        <button
                          className="btn ghost small"
                          onClick={() => {
                            const link = `${window.location.origin}/accept-invite?id=${i.id}`;
                            void navigator.clipboard
                              .writeText(link)
                              .then(() => toast.success("Invite link copied."))
                              .catch(() => setLastLink(link));
                          }}
                        >
                          Copy link
                        </button>{" "}
                        <button
                          className="btn ghost small"
                          disabled={busy}
                          onClick={() =>
                            void run(
                              () =>
                                authClient.organization.cancelInvitation({ invitationId: i.id }),
                              "Invitation cancelled.",
                            )
                          }
                        >
                          Cancel
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}

        {/* Between the table and the invite form on purpose: it explains the
            Role column above and informs the choice below, without saying the
            same thing in two places. Owner shows up because it is in the list,
            even though it cannot be picked when inviting. */}
        <dl className="roles">
          {Object.entries(ROLE_DOES)
            .filter(([r]) => r !== "owner" || members.some((m) => m.role === "owner"))
            .map(([r, does]) => (
              <div key={r}>
                <dt>{roleLabel(r)}</dt>
                <dd>{does}</dd>
              </div>
            ))}
        </dl>

        {canManage && (
          <form onSubmit={invite} className="inline-form" style={{ marginTop: 16 }}>
            <input
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="teammate@company.com"
              aria-label="Invite email"
            />
            <select
              value={role}
              aria-label="Role"
              onChange={(e) => setRole(e.target.value as (typeof ROLES)[number])}
            >
              {ROLES.map((r) => (
                <option key={r} value={r}>{roleLabel(r)}</option>
              ))}
            </select>
            <button className="btn" disabled={busy}>
              Invite
            </button>
          </form>
        )}

        {lastLink && (
          <div className="key-reveal" style={{ marginTop: 12 }}>
            <div className="sub" style={{ marginBottom: 6 }}>
              Send this link to your teammate. It also goes out by email once email is configured.
            </div>
            <code>{lastLink}</code>
          </div>
        )}
      </div>
    </>
  );
}
