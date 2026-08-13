import { useEffect, useState, type ReactNode } from "react";
import { Navigate, Route, Routes, useNavigate } from "react-router-dom";
import { authClient } from "./lib/auth.js";
import { api, ApiError } from "./lib/api.js";
import { Login } from "./pages/Login.js";
import { Onboarding } from "./pages/Onboarding.js";
import { Shell } from "./components/Shell.js";
import { Overview } from "./pages/Overview.js";
import { Requests } from "./pages/Requests.js";
import { Settings } from "./pages/Settings.js";
import { Costs } from "./pages/Costs.js";
import { Customers } from "./pages/Customers.js";
import { Simulator } from "./pages/Simulator.js";
import { Account } from "./pages/Account.js";
import { Admin } from "./pages/Admin.js";
import { ResetPassword } from "./pages/ResetPassword.js";
import { AcceptInvite } from "./pages/AcceptInvite.js";

export interface Project {
  /**
   * The public, twelve-character id. It is the only one the API knows: the
   * UUID is a join key inside the database and never leaves it.
   */
  id: string;
  name: string;
  organizationId: string | null;
  /** Name of the owning organization, so the switcher says WHOSE project it is. */
  organizationName?: string | null;
  /** Its unique slug. Only shows up when two organizations share a name. */
  organizationSlug?: string | null;
  /**
   * The signed-in person's role IN THIS PROJECT: "owner" | "admin" | "member".
   *
   * The screen uses this only to hide what the API already refuses, never as
   * security. The server decides; this exists so a member does not see a button
   * that returns 404 and conclude the product is broken.
   */
  role?: string | null;
}

/** Entry router: session → projects → first project (or onboarding). */
function Root() {
  const session = authClient.useSession();
  const navigate = useNavigate();
  const [checking, setChecking] = useState(false);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (session.isPending) return;
    if (!session.data) {
      navigate("/login", { replace: true });
      return;
    }
    setChecking(true);
    setFailed(false);
    api<{ projects: Project[] }>("/v1/projects")
      .then(({ projects }) => {
        navigate(projects[0] ? `/p/${projects[0].id}` : "/onboarding", { replace: true });
      })
      .catch((e: unknown) => {
        /**
         * Do NOT send people to /login on any error.
         *
         * This used to be `.catch(() => navigate("/login"))`, and it knocked
         * signed-in people out whenever this call failed for any reason at all.
         * The real case: `systemctl restart kostlens-api` during a deploy takes
         * the API down for ~10s, Caddy returns 502, and anyone with the
         * dashboard open was thrown onto the login screen, with a valid cookie
         * and a session alive in the database for another 7 days. They signed in
         * again, and the database gained one more session: this project owner's
         * session rows lined up, one by one, with the deploy times.
         *
         * A genuine 401 is already handled inside `api()`, which redirects on
         * its own. What is left here is the temporary kind, and temporary calls
         * for "try again", not "sign in".
         */
        if (e instanceof ApiError && e.status === 401) return;
        setChecking(false);
        setFailed(true);
      });
  }, [session.isPending, session.data, navigate, attempt]);

  if (failed) {
    return (
      <div className="loading">
        <p>Couldn&rsquo;t reach KostLens. It may be restarting.</p>
        <button className="btn" onClick={() => setAttempt((n) => n + 1)}>
          Try again
        </button>
      </div>
    );
  }

  return <div className="loading">{checking ? "Loading your projects..." : "Loading..."}</div>;
}

/**
 * Gate for routes that call authenticated endpoints directly. Without it an
 * anonymous visitor reached /onboarding, filled the form and got a raw
 * better-auth error instead of a sign-in prompt.
 */
function RequireSession({ children }: { children: ReactNode }) {
  const session = authClient.useSession();
  if (session.isPending) return <div className="loading">Loading...</div>;
  if (!session.data) return <Navigate to="/login" replace />;
  return <>{children}</>;
}

export function App() {
  return (
    <Routes>
      <Route path="/" element={<Root />} />
      <Route path="/login" element={<Login />} />
      <Route
        path="/onboarding"
        element={
          <RequireSession>
            <Onboarding />
          </RequireSession>
        }
      />
      <Route path="/reset-password" element={<ResetPassword />} />
      <Route path="/accept-invite" element={<AcceptInvite />} />
      <Route path="/p/:projectId" element={<Shell />}>
        <Route index element={<Overview />} />
        <Route path="costs" element={<Costs />} />
        <Route path="simulator" element={<Simulator />} />
        <Route path="customers" element={<Customers />} />
        <Route path="requests" element={<Requests />} />
        <Route path="settings" element={<Settings />} />
        <Route path="account" element={<Account />} />
        <Route path="admin" element={<Admin />} />
      </Route>
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}
