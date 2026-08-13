import { useState, type FormEvent } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { authClient } from "../lib/auth.js";
import { Wordmark } from "../components/Wordmark.js";

/** Landing page of the reset link (.../reset-password?token=...). */
export function ResetPassword() {
  const [params] = useSearchParams();
  const token = params.get("token") ?? "";
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const navigate = useNavigate();

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (password !== confirm) {
      setError("Passwords don't match.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const { error: err } = await authClient.resetPassword({ newPassword: password, token });
      if (err) {
        setError(err.message ?? "This link is invalid or expired. Request a new one.");
        return;
      }
      setDone(true);
      setTimeout(() => navigate("/login", { replace: true }), 1500);
    } catch {
      // better-auth throws on network failure; without this the button would
      // stay on "..." forever with no explanation.
      setError("Couldn't reach the server. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  if (!token) {
    return (
      <div className="center-page">
        <div className="auth-card">
          <Wordmark />
          <h1>Reset password</h1>
          <div className="err">This link is missing its token. Request a new reset email.</div>
        </div>
      </div>
    );
  }

  return (
    <div className="center-page">
      <form className="auth-card" onSubmit={submit}>
        <Wordmark />
        <h1>Choose a new password</h1>
        {done ? (
          <div className="ok-banner">Password updated. Taking you to sign in...</div>
        ) : (
          <>
            <div className="field">
              <label htmlFor="new-password">New password</label>
              <input
                id="new-password"
                type="password"
                required
                minLength={8}
                autoComplete="new-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </div>
            <div className="field">
              <label htmlFor="confirm-password">Repeat new password</label>
              <input
                id="confirm-password"
                type="password"
                required
                minLength={8}
                autoComplete="new-password"
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
              />
            </div>
            {error && <div className="err">{error}</div>}
            <button className="btn" disabled={busy}>
              {busy ? "..." : "Set new password"}
            </button>
          </>
        )}
      </form>
    </div>
  );
}
