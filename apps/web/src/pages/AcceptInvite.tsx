import { useEffect, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { authClient } from "../lib/auth.js";
import { api } from "../lib/api.js";
import type { Project } from "../App.js";
import { Wordmark } from "../components/Wordmark.js";

/**
 * Landing page for an invitation link.
 *
 * The invitation is tied to an email address, so the visitor has to be
 * signed in as that person for the accept to succeed. Someone arriving from
 * a colleague's message usually has no account yet, which is why a failure
 * here points at sign-up instead of just saying no.
 */
export function AcceptInvite() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const invitationId = params.get("id") ?? "";
  const session = authClient.useSession();
  const [state, setState] = useState<"working" | "needs-account" | "error">("working");
  const [message, setMessage] = useState("");

  useEffect(() => {
    if (!invitationId) {
      setState("error");
      setMessage("This invitation link is incomplete.");
      return;
    }
    // Wait for the session check before deciding anything: acting on a
    // not-yet-loaded session would bounce a signed-in user to sign-up.
    if (session.isPending) return;
    if (!session.data) {
      setState("needs-account");
      return;
    }

    let alive = true;
    authClient.organization
      .acceptInvitation({ invitationId })
      .then(async ({ data, error }) => {
        if (!alive) return;
        if (error) {
          setState("error");
          setMessage(
            error.message ??
              "This invitation could not be accepted. It may have expired, or it was sent to a different email address.",
          );
          return;
        }
        /**
         * Open a project from the organization just joined, not the root.
         *
         * The root opens the person's FIRST project, which for anyone who
         * already had an account is their own old one. The invitation worked,
         * but the screen looked identical to the one before the click, and the
         * natural conclusion is that it did not work. They would go looking for
         * the team in a dashboard that was never going to show it.
         *
         * If anything here fails, the root is still a valid destination: the
         * person is already inside the team and the sidebar switcher reaches
         * the rest. Getting in was what mattered; picking the tab is comfort.
         */
        const joined = (data as unknown as { member?: { organizationId?: string } } | null)?.member
          ?.organizationId;
        if (joined) {
          try {
            const { projects } = await api<{ projects: Project[] }>("/v1/projects");
            const target = projects.find((p) => p.organizationId === joined);
            if (alive && target) {
              navigate(`/p/${target.id}`, { replace: true });
              return;
            }
          } catch {
            // Cai no destino padrao abaixo.
          }
        }
        if (alive) navigate("/", { replace: true });
      })
      .catch(() => {
        if (!alive) return;
        setState("error");
        setMessage("Couldn't reach the server. Try the link again in a moment.");
      });
    return () => {
      alive = false;
    };
  }, [invitationId, session.isPending, session.data, navigate]);

  return (
    <div className="center-page">
      <div className="auth-card">
        <Wordmark />
        {state === "working" && <h1>Joining the team...</h1>}
        {state === "needs-account" && (
          <>
            <h1>You've been invited</h1>
            <p className="auth-sub">
              Sign in with the email address the invitation was sent to, or create an account with
              it, and this link will add you to the team.
            </p>
            <button
              className="btn"
              onClick={() => {
                // A relative path, not `window.location.href`: login only
                // accepts an internal destination, so the absolute URL was
                // discarded and the person never came back here after signing
                // up.
                const back = `${window.location.pathname}${window.location.search}`;
                navigate(`/login?next=${encodeURIComponent(back)}`);
              }}
            >
              Sign in or create an account
            </button>
          </>
        )}
        {state === "error" && (
          <>
            <h1>Invitation not accepted</h1>
            <p className="auth-sub">{message}</p>
            <button className="btn ghost" onClick={() => navigate("/")}>
              Go to the dashboard
            </button>
          </>
        )}
      </div>
    </div>
  );
}
