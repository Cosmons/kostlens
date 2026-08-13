import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import { shortenIp } from "@kostlens/shared";
import { authClient } from "../lib/auth.js";
import { useToast } from "../components/Toast.js";
import { ConfirmDialog, useConfirm } from "../components/Confirm.js";
import { PromptDialog, usePrompt } from "../components/Prompt.js";

interface SessionRow {
  id: string;
  ipAddress?: string | null;
  userAgent?: string | null;
  createdAt: string;
  expiresAt: string;
}

/**
 * Enough of the user-agent string to recognise your own laptop, and nothing
 * more. Parsing it properly is a losing game; the point is only "is one of
 * these not me".
 */
function describeAgent(ua?: string | null): string {
  if (!ua) return "Unknown device";
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /OPR\//.test(ua)
      ? "Opera"
      : /Chrome\//.test(ua)
        ? "Chrome"
        : /Safari\//.test(ua)
          ? "Safari"
          : /Firefox\//.test(ua)
            ? "Firefox"
            : "Browser";
  const os = /Windows/.test(ua)
    ? "Windows"
    : /Mac OS X|Macintosh/.test(ua)
      ? "macOS"
      : /Android/.test(ua)
        ? "Android"
        : /iPhone|iPad/.test(ua)
          ? "iOS"
          : /Linux/.test(ua)
            ? "Linux"
            : "";
  return os ? `${browser} on ${os}` : browser;
}

const fmtWhen = (iso: string) =>
  new Date(iso).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });


/** User-scoped account management: profile, email, password, deletion. */
export function Account() {
  const navigate = useNavigate();
  const toast = useToast();
  const { confirm, request: confirmRequest, close: closeConfirm } = useConfirm();
  const { prompt, request: promptRequest, close: closePrompt } = usePrompt();
  const session = authClient.useSession();
  const user = session.data?.user;
  const currentSessionId = session.data?.session.id;

  /**
   * Is email confirmation switched on in this environment?
   *
   * It depends on an email provider being configured, and without that answer the
   * screen would say "not confirmed" to EVERYONE in an environment that sends no
   * email, with a button that only returns an error. It starts at `false`, which is
   * silence: warning wrongly is worse than not warning.
   */
  const [emailVerificationOn, setEmailVerificationOn] = useState(false);
  useEffect(() => {
    fetch("/v1/auth/providers")
      .then((r) => (r.ok ? r.json() : { emailVerification: false }))
      .then((p: { emailVerification?: boolean }) => setEmailVerificationOn(!!p.emailVerification))
      .catch(() => {});
  }, []);

  // Active sessions. Best-effort: if the endpoint is unavailable the card
  // just says "only this browser" rather than breaking the page.
  const [sessions, setSessions] = useState<SessionRow[]>([]);
  /**
   * Failing and "only this browser" are NOT the same thing, and the screen said both
   * with the same sentence.
   *
   * The CURRENT session always exists: whoever is reading this page is signed in on
   * it. So an empty list is never a normal state: it is the call that did not come
   * back. By falling into the same "only this browser" text, the card announced
   * security ("no other access") from a response that never arrived. On a screen whose
   * only question is "is any of these not me?", that is the worst way to be wrong.
   */
  const [sessionsState, setSessionsState] = useState<"loading" | "ready" | "error">("loading");
  const loadSessions = useCallback(async () => {
    setSessionsState("loading");
    try {
      const { data, error } = await authClient.listSessions();
      if (error || !Array.isArray(data)) {
        // To the console because it is the only trace available: the endpoint answers
        // 401 to anyone without a cookie, so this cannot be reproduced from outside.
        console.error("listSessions failed", error ?? data);
        setSessionsState("error");
        return;
      }
      setSessions(data as unknown as SessionRow[]);
      setSessionsState("ready");
    } catch (error) {
      console.error("listSessions threw", error);
      setSessionsState("error");
    }
  }, []);

  /**
   * What the list shows, and in what order.
   *
   * This screen exists for one question: "is any of these not me?". Everything here
   * serves that.
   *
   * EXPIRED ones are out. An expired session grants access to nothing, so listing it
   * only increases the number of rows the person has to recognise, and the more rows
   * there are, the smaller the chance they notice the one that matters. It also
   * frightens people for nothing: "five browsers signed in" when there are really two.
   *
   * The CURRENT one first. It is the only one they can identify with certainty, so it
   * becomes the ruler for judging the others: lost in the middle of the list, the
   * comparison starts from zero. After it, most recent first, because an unauthorised
   * access is almost always recent.
   */
  const now = Date.now();
  const ordered = sessions
    .filter((s) => new Date(s.expiresAt).getTime() > now)
    .sort((a, b) => {
      if (a.id === currentSessionId) return -1;
      if (b.id === currentSessionId) return 1;
      return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
    });
  useEffect(() => {
    void loadSessions();
  }, [loadSessions]);

  // Google-only users have no password: hide credential cards and allow
  // deletion via fresh session instead of password confirmation.
  // `null` = not known yet. Guessing on failure is what broke this before:
  // defaulting to true showed a Google-only user password fields that can
  // never work, and defaulting to false hides them from password users.
  const [hasPassword, setHasPassword] = useState<boolean | null>(null);
  const [accountsFailed, setAccountsFailed] = useState(false);
  useEffect(() => {
    let alive = true;
    authClient
      .listAccounts()
      .then(({ data, error: err }) => {
        if (!alive) return;
        if (err || !data) {
          setAccountsFailed(true);
          return;
        }
        const accounts = data as { provider?: string; providerId?: string }[];
        setHasPassword(accounts.some((a) => (a.provider ?? a.providerId) === "credential"));
      })
      .catch(() => {
        if (alive) setAccountsFailed(true);
      });
    return () => {
      alive = false;
    };
  }, []);

  const [name, setName] = useState<string | null>(null);
  const [newEmail, setNewEmail] = useState("");
  const [currentPw, setCurrentPw] = useState("");
  const [newPw, setNewPw] = useState("");
  const [confirmPw, setConfirmPw] = useState("");

  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // better-auth resolves to { error } for API failures but THROWS on network
  // ones. Uncaught, that left busy=true and every button dead until reload.
  const OFFLINE = "Couldn't reach the server. Check your connection and try again.";

  const run = async (fn: () => Promise<{ error?: { message?: string } | null }>, ok: string) => {
    setBusy(true);
    setError(null);
    try {
      const { error: err } = await fn();
      if (err) setError(err.message ?? "Something went wrong.");
      else toast.success(ok);
    } catch {
      setError(OFFLINE);
    } finally {
      setBusy(false);
    }
  };

  async function saveName(e: FormEvent) {
    e.preventDefault();
    const value = (name ?? user?.name ?? "").trim();
    if (!value) return;
    await run(() => authClient.updateUser({ name: value }), "Name updated.");
  }

  async function saveEmail(e: FormEvent) {
    e.preventDefault();
    if (!newEmail.trim()) return;
    await run(() => authClient.changeEmail({ newEmail: newEmail.trim() }), "Email updated.");
    setNewEmail("");
  }

  async function savePassword(e: FormEvent) {
    e.preventDefault();
    if (newPw !== confirmPw) {
      setError("New passwords don't match.");
      return;
    }
    if (newPw.length < 8) {
      setError("New password must have at least 8 characters.");
      return;
    }
    await run(
      () =>
        authClient.changePassword({
          currentPassword: currentPw,
          newPassword: newPw,
          revokeOtherSessions: true,
        }),
      "Password changed. Other sessions were signed out.",
    );
    setCurrentPw("");
    setNewPw("");
    setConfirmPw("");
  }

  async function deleteAccount(e: FormEvent) {
    e.preventDefault();
    /**
     * ONE proof per person, and which proof depends on how they sign in.
     *
     * This is the most destructive action in the product and the only one that also
     * deletes whole organizations.
     *
     * Whoever has a password types the password: it is already the identity and
     * already the deliberate gesture, and asking for a word ON TOP of it was charging
     * twice for the same thing. Whoever signs in with Google has no password at all,
     * and there the word is the only barrier there is: without it, two clicks and the
     * account was gone.
     *
     * The deliberation the word used to provide for everyone now lives in the dialog
     * itself, which says what is going to happen and has the red button. We do not use
     * email confirmation: whoever got this far is signed in, and sending them out of
     * the screen, into their inbox and back is more of a chance to abandon it halfway
     * with the account in an undefined state than it is real protection.
     */
    // Unknown sign-in method: we'd have to guess whether a password is
    // required, and guessing wrong deletes nothing while looking broken.
    if (hasPassword === null) return;
    const answer = await prompt({
      title: "Delete your account permanently?",
      body: "Organizations where you are the only member go with it: projects, keys and all usage data. Organizations with other people stay, and you just leave them. This cannot be undone.",
      action: "Delete everything",
      danger: true,
      ...(hasPassword
        ? { secret: { placeholder: "Your password", label: "Password" } }
        : { placeholder: "DELETE", confirmText: "DELETE" }),
    });
    if (!answer) return;
    setBusy(true);
    setError(null);
    try {
      const { error: err } = hasPassword
        ? await authClient.deleteUser({ password: answer.secret })
        : await authClient.deleteUser({});
      if (err) {
        setError(err.message ?? "Couldn't delete the account.");
        return;
      }
      // A full load, like the sidebar's sign out and for a stronger reason: the
      // account no longer exists, so every request still in the air is about to
      // come back 401 and redirect on its own. Leaving a deleted person's data
      // sitting in memory is the one thing this button must not do.
      window.location.replace("/login");
    } catch {
      setError(OFFLINE);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="content">
      <ConfirmDialog request={confirmRequest} onClose={closeConfirm} />
      <PromptDialog request={promptRequest} onClose={closePrompt} />
      {error && <div className="err">{error}</div>}

      <div className="card">
        <h2>Profile</h2>
        <div className="sub">How your name appears in the dashboard.</div>
        <form onSubmit={saveName} className="inline-form">
          <input
            value={name ?? user?.name ?? ""}
            onChange={(e) => setName(e.target.value)}
            placeholder="Your name"
            aria-label="Name"
          />
          <button className="btn" disabled={busy}>
            Save
          </button>
        </form>
      </div>

      {hasPassword === null && (
        <div className="card">
          <h2>Email &amp; password</h2>
          <div className="sub">
            {accountsFailed
              ? "We couldn't check which sign-in methods this account uses, so the email and password forms are hidden. Reload the page to try again."
              : "Checking your sign-in methods..."}
          </div>
        </div>
      )}

      {hasPassword === false && (
        <div className="card">
          <h2>Email</h2>
          <div className="sub">
            Signed in with Google as <strong>{user?.email ?? "..."}</strong>.
          </div>
        </div>
      )}

      {hasPassword === true && (
      <div className="card">
        <h2>Email</h2>
        <div className="sub">
          Signed in as <strong>{user?.email ?? "..."}</strong>. Changing it updates your login.
        </div>

        {/* The confirmation state, and a way to ask for it again.
            Nothing here blocks the product, on purpose, but there was NOWHERE the
            person could see that confirmation was still pending, nor any way to get
            the link again: whoever lost the first day's email had no idea anything was
            missing and no path to fixing it. It appears only while confirmation is
            pending; once confirmed there is nothing to say. */}
        {emailVerificationOn && user && user.emailVerified === false && (
          <div className="sub t-muted" style={{ marginBottom: 12 }}>
            This address is not confirmed yet.{" "}
            <button
              type="button"
              className="linklike"
              disabled={busy}
              onClick={() =>
                void run(
                  () =>
                    authClient.sendVerificationEmail({
                      email: user.email,
                      callbackURL: "/",
                    }),
                  "Confirmation link sent.",
                )
              }
            >
              Send the link again
            </button>
          </div>
        )}

        <form onSubmit={saveEmail} className="inline-form">
          <input
            type="email"
            value={newEmail}
            onChange={(e) => setNewEmail(e.target.value)}
            placeholder="new-email@example.com"
            aria-label="New email"
          />
          <button className="btn" disabled={busy || !newEmail.trim()}>
            Change email
          </button>
        </form>
      </div>
      )}

      {hasPassword === true && (
      <div className="card">
        <h2>Password</h2>
        <div className="sub">Changing the password signs out every other session.</div>
        <form onSubmit={savePassword} className="stack-form">
          <input
            type="password"
            value={currentPw}
            onChange={(e) => setCurrentPw(e.target.value)}
            placeholder="Current password"
            autoComplete="current-password"
            aria-label="Current password"
          />
          <input
            type="password"
            value={newPw}
            onChange={(e) => setNewPw(e.target.value)}
            placeholder="New password (min. 8 characters)"
            autoComplete="new-password"
            aria-label="New password"
          />
          <input
            type="password"
            value={confirmPw}
            onChange={(e) => setConfirmPw(e.target.value)}
            placeholder="Repeat new password"
            autoComplete="new-password"
            aria-label="Repeat new password"
          />
          <div>
            <button className="btn" disabled={busy || !currentPw || !newPw}>
              Change password
            </button>
          </div>
        </form>
      </div>
      )}

      <div className="card">
        <h2>Active sessions</h2>
        {/* Saying the IP is approximate is the difference between the column helping
            and frightening. We keep the network, not the device: on IPv6 the
            provider's /64, which means two connections from the same home look
            identical and a "different" IP is almost always just another carrier, not
            an intrusion. Without that sentence, someone who uses 4G and Wi-Fi sees two
            addresses and changes their password for nothing. */}
        <div className="sub">
          Every browser currently signed in as you. If one of these is not yours, sign the others
          out and change your password. The address is the network you connected from, not the
          device, so the same home shows the same value and a different one usually just means a
          different connection.
        </div>
        {ordered.length > 0 ? (
          <div className="tbl-scroll">
            <table>
              <thead>
                <tr><th>Browser</th><th>IP</th><th>Signed in</th><th>Expires</th></tr>
              </thead>
              <tbody>
                {ordered.map((s) => (
                  <tr key={s.id}>
                    <td>
                      {describeAgent(s.userAgent)}
                      {s.id === currentSessionId && <span className="badge-now">this device</span>}
                    </td>
                    <td className="cust" title={s.ipAddress ?? undefined}>
                      {shortenIp(s.ipAddress)}
                    </td>
                    <td>{fmtWhen(s.createdAt)}</td>
                    <td>{fmtWhen(s.expiresAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : sessionsState === "loading" ? (
          <div className="sub">Loading...</div>
        ) : sessionsState === "error" ? (
          <div className="sub">
            Couldn&rsquo;t load your sessions.{" "}
            <button className="btn ghost" onClick={() => void loadSessions()}>
              Try again
            </button>
          </div>
        ) : (
          <div className="sub">Only this browser.</div>
        )}
        {ordered.length > 1 && (
          <button
            className="btn ghost"
            style={{ marginTop: 12 }}
            disabled={busy}
            onClick={async () => {
              // A confirmation here, even though it destroys no data.
              //
              // The reason is not severity, it is REACH: it drops the phone, the
              // laptop at home and the colleague who had the screen open, and the
              // button sits next to a list the person came only to check. It is
              // recoverable (everyone signs in again), but saying how many sessions
              // will fall is what turns the click into a decision instead of a fright.
              const ok = await confirm({
                title: `Sign out ${ordered.length - 1} other session${ordered.length > 2 ? "s" : ""}?`,
                body: "Those devices will have to sign in again. This browser stays signed in.",
                action: "Sign them out",
              });
              if (!ok) return;
              await run(
                () => authClient.revokeOtherSessions(),
                "Other sessions signed out.",
              );
              await loadSessions();
            }}
          >
            Sign out every other session
          </button>
        )}
        {/**
         * No "sign out of this browser" here, on purpose, and it took two goes
         * to land on that.
         *
         * It used to live in a card of its own directly below, titled "Session":
         * two adjacent cards with near-identical names and near-identical
         * buttons. Moving it up beside "every other session" fixed the
         * adjacency and left a worse problem, which is that they are not a pair.
         * One ends YOUR visit; the other is device management, an action you
         * take about machines that are not in front of you.
         *
         * Signing out belongs where someone looks when they want to leave,
         * which is the sidebar, on every screen. A second copy was never a
         * convenience: it was a second place to fix, and it is exactly where
         * the double-load bug survived after the sidebar's copy was repaired.
         */}
      </div>

      <div className="card danger">
        <h2>Delete account</h2>
        <div className="sub">
          {/* This says what happens to the SUBSCRIPTION because it is the first
              question a paying customer has, and the wrong answer costs real
              money. It also says what does NOT go away: the invoice stays with
              the payment processor because tax law requires it, and promising
              otherwise here would be a promise we cannot keep.

              And it says which organizations SURVIVE. Without that line the
              paragraph reads as "everything you have is destroyed", so the
              person with a team hesitates over a button that would not have
              touched their company at all. Fear of an action that is safe is
              still a defect. */}
          Permanently deletes your account. Organizations where you are the only member are
          deleted with everything in them: projects, API keys and usage data. Organizations with
          other people in them stay exactly as they are, and you simply leave; if you were the
          owner, an admin takes over. Any active subscription is cancelled first, so nothing is
          charged again. Backups age out within 7 days on the server and 90 days offsite. Past
          invoices stay with our payment processor, which tax law requires. This cannot be undone.
        </div>
        <form onSubmit={deleteAccount} className="inline-form">
          <button className="btn danger-btn" disabled={busy || hasPassword === null}>
            Delete my account
          </button>
        </form>
        {hasPassword === null && (
          <div className="sub" style={{ marginTop: 8 }}>
            Available once we know whether your account uses a password.
          </div>
        )}
      </div>
    </div>
  );
}
