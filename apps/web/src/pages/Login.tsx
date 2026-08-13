import { useEffect, useState, type FormEvent } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { safeRedirectPath } from "@kostlens/shared";
import { authClient } from "../lib/auth.js";
import { Wordmark } from "../components/Wordmark.js";

function GoogleG() {
  return (
    <svg viewBox="0 0 48 48" width="15" height="15" aria-hidden="true">
      <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
      <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
      <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
      <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
    </svg>
  );
}

type Mode = "signin" | "signup" | "forgot";

export function Login() {
  const [params] = useSearchParams();
  /**
   * "Start free" opens the form already in signup mode.
   *
   * The two buttons on the sales page land on the same screen, which is right:
   * one form with two modes, and the address bar has no reason to change. What
   * was wrong was the DEFAULT. Someone who clicked "Start free" was shown a
   * form asking for a password they have never chosen, and the way out was a
   * small link under the button. That is a lost signup on the one page whose
   * only job is signups.
   */
  const [mode, setMode] = useState<Mode>(params.get("mode") === "signup" ? "signup" : "signin");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [providers, setProviders] = useState({ google: false, passwordReset: false });
  const session = authClient.useSession();
  const navigate = useNavigate();
  const next = safeRedirectPath(params.get("next"));

  useEffect(() => {
    fetch("/v1/auth/providers")
      .then((r) => (r.ok ? r.json() : { google: false, passwordReset: false }))
      .then((p: { google: boolean; passwordReset: boolean }) => setProviders(p))
      .catch(() => {});
  }, []);

  /**
   * Whoever is already signed in never sees a login form.
   *
   * EVERY button on the sales page points here: "Start free", "Get Pro", "Get
   * Scale". Without this, a customer coming back through the site and clicking
   * any of them gets a screen asking for email and password, as if they had no
   * account. Anyone wanting to sign in as somebody else signs out first, which
   * is the explicit path; the default has to serve the person who just wants
   * their dashboard.
   */
  useEffect(() => {
    if (!session.isPending && session.data) navigate(next ?? "/", { replace: true });
  }, [session.isPending, session.data, navigate, next]);

  function switchMode(next: Mode) {
    setMode(next);
    setError(null);
    setInfo(null);
  }

  // better-auth resolves to { error } for API failures but THROWS on network
  // ones. Uncaught, that left busy=true and the button stuck on "..." forever.
  const OFFLINE = "Couldn't reach the server. Check your connection and try again.";

  async function google() {
    setBusy(true);
    setError(null);
    try {
      const { error: err } = await authClient.signIn.social({
        provider: "google",
        callbackURL: next ?? "/",
      });
      // On success the browser navigates away; reaching here means it failed.
      if (err) setError(err.message ?? "Google sign-in failed.");
    } catch {
      setError(OFFLINE);
    } finally {
      setBusy(false);
    }
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setInfo(null);

    try {
      if (mode === "forgot") {
        const { error: err } = await authClient.requestPasswordReset({
          email,
          redirectTo: "/reset-password",
        });
        // A failure here is transport/server, never "no such account": the
        // message stays generic so it can't be used to enumerate accounts.
        if (err) setError("Couldn't send the reset link right now. Try again in a moment.");
        // Same message either way: no account enumeration.
        else setInfo("If that email has an account, a reset link is on its way.");
        return;
      }

      const result =
        mode === "signup"
          ? await authClient.signUp.email({ email, password, name: name || email.split("@")[0]! })
          : await authClient.signIn.email({ email, password });
      if (result.error) {
        setError(result.error.message ?? "Something went wrong. Check your credentials.");
        return;
      }
      navigate(next ?? "/", { replace: true });
    } catch {
      setError(OFFLINE);
    } finally {
      setBusy(false);
    }
  }

  const title =
    mode === "signin" ? "Sign in" : mode === "signup" ? "Create your account" : "Reset password";
  const subtitle =
    mode === "signin"
      ? "Welcome back. Your dashboard is where you left it."
      : mode === "signup"
        ? "Free forever for one person. No credit card."
        : null;

  /**
   * Nothing is painted until the session question is answered.
   *
   * The redirect above already sent a signed-in person to their dashboard, but
   * it can only run after `useSession` resolves, and until then this rendered a
   * full sign-in form. Someone with a valid session clicking "Sign in" on the
   * sales page saw, for a moment, a screen asking them to sign in: the exact
   * picture of an expired session. In a product people pay for, that reads as
   * "I have been logged out", not as a redirect in flight.
   *
   * The cost lands on the signed-OUT visitor, who now waits for the same
   * request before the form appears. That is the right side to charge: they
   * were going to fill in a form either way, and they are not being told
   * something false in the meantime.
   */
  if (session.isPending || session.data) return <div className="loading">Loading...</div>;

  return (
    <div className="auth-shell">
      <aside className="auth-side">
        <div className="auth-side-inner">
          <a href="https://kostlens.com" aria-label="Back to kostlens.com" className="auth-home">
            <Wordmark />
          </a>
          <h2>Know what every AI call costs, and who it costs.</h2>
          <ul>
            <li>Cost per customer, feature and model</li>
            <li>Projected invoice, budgets, anomaly alerts</li>
            {/* A FLOOR, not a count: this screen does not read the catalog, and
                the number only grows, so a floor never ages into a lie. The
                comment already said that and the number said 3,000 while the
                catalog held 2,298: a claim the product does not honour, which
                is exactly what an audit hunts for. Real floor today: 2,298
                models, 54 providers. */}
            <li>2,000+ models priced across 50+ providers</li>
          </ul>
        </div>
        <p className="auth-side-foot">
          KostLens observes, never proxies. Your prompts and API keys never touch our servers.
        </p>
      </aside>
      <main className="auth-main">
        <form className="auth-card" onSubmit={submit}>
        <h1>{title}</h1>
        {subtitle && <p className="auth-sub">{subtitle}</p>}
        {providers.google && mode !== "forgot" && (
          <>
            <button type="button" className="btn google-btn" disabled={busy} onClick={google}>
              <GoogleG />
              Continue with Google
            </button>
            <div className="divider">or</div>
          </>
        )}
        {mode === "forgot" && (
          <div className="sub">Enter your email and we'll send a link to choose a new password.</div>
        )}
        {mode === "signup" && (
          <div className="field">
            <label htmlFor="name">Name</label>
            <input id="name" value={name} onChange={(e) => setName(e.target.value)} />
          </div>
        )}
        <div className="field">
          <label htmlFor="email">Email</label>
          <input
            id="email"
            type="email"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </div>
        {mode !== "forgot" && (
          <div className="field">
            <label htmlFor="password">Password</label>
            <input
              id="password"
              type="password"
              required
              minLength={8}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>
        )}
        {mode === "signin" && providers.passwordReset && (
          <button type="button" className="linklike" onClick={() => switchMode("forgot")}>
            Forgot password?
          </button>
        )}
        {error && <div className="err">{error}</div>}
        {info && <div className="ok-banner">{info}</div>}
        <button className="btn" disabled={busy}>
          {busy ? "..." : mode === "signin" ? "Sign in" : mode === "signup" ? "Create account" : "Send reset link"}
        </button>
        <button
          type="button"
          className="btn ghost"
          onClick={() => switchMode(mode === "signin" ? "signup" : "signin")}
        >
          {mode === "signin" ? "New here? Create an account" : "Have an account? Sign in"}
        </button>
        {/* Below the mode toggle: between the two buttons it read as a caption
            for "Create account" and split the pair visually. */}
        {mode === "signup" && (
          <p className="legal-note">
            By creating an account you agree to the{" "}
            <a href="https://kostlens.com/terms/" target="_blank" rel="noreferrer">Terms</a>{" "}
            and{" "}
            <a href="https://kostlens.com/privacy/" target="_blank" rel="noreferrer">Privacy Policy</a>.
          </p>
        )}
        </form>
      </main>
    </div>
  );
}
