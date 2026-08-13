import { useEffect, useRef, useState, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import { authClient } from "../lib/auth.js";
import { api, signupSource } from "../lib/api.js";
import { Wordmark } from "../components/Wordmark.js";

const slugify = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "")
    .slice(0, 40) || "org";

export function Onboarding() {
  const [orgName, setOrgName] = useState("");
  const [projectName, setProjectName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const navigate = useNavigate();
  // Workspace creation is two calls. If the org succeeds and the project
  // fails, the org already exists, so retrying must reuse it instead of leaving
  // the user with a pile of empty organizations.
  const orgIdRef = useRef<string | null>(null);
  /**
   * This screen is not only the first one: it is also where whoever deleted
   * their only project lands.
   *
   * While it created an organization ALWAYS, that second path was a trap: the
   * person ended up with a new, empty company while the old one was left
   * behind carrying the subscription, the team and the log. That was the
   * reason the product forbade deleting the last project, which on the Free
   * plan (one project only) left no way out for anyone who set it up wrong.
   *
   * So the screen asks first: if an organization already exists, the project is
   * born inside it and the organization field does not even appear.
   */
  const [existing, setExisting] = useState<{ id: string; name: string } | null | undefined>(
    undefined,
  );
  useEffect(() => {
    let alive = true;
    authClient.organization
      .list()
      .then((r) => {
        if (alive) setExisting(r.data?.[0] ?? null);
      })
      .catch(() => {
        // The lookup failed: fall through to the create path, which is the old
        // behaviour. Worst case is one extra organization, not a stuck screen.
        if (alive) setExisting(null);
      });
    return () => {
      alive = false;
    };
  }, []);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      let organizationId = orgIdRef.current ?? existing?.id ?? null;
      if (!organizationId) {
        const org = await authClient.organization.create({
          name: orgName,
          slug: `${slugify(orgName)}-${Math.random().toString(36).slice(2, 6)}`,
        });
        if (org.error || !org.data)
          throw new Error(org.error?.message ?? "Couldn't create the organization.");
        organizationId = org.data.id;
        orgIdRef.current = organizationId;
      }
      const { project } = await api<{ project: { id: string } }>("/v1/projects", {
        method: "POST",
        body: JSON.stringify({ name: projectName, organizationId, source: signupSource() }),
      });
      navigate(`/p/${project.id}`, { replace: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="center-page">
      <form className="auth-card" onSubmit={submit}>
        <Wordmark />
        <h1>{existing ? "Create a project" : "Set up your workspace"}</h1>
        <div className="hint">
          {existing
            ? `It goes into ${existing.name}, where your team and billing already are.`
            : "An organization holds your team and billing; a project holds one app's AI spend."}
        </div>
        {!existing && (
          <div className="field">
            <label htmlFor="org">Organization name</label>
            {/* Not "Acme Inc". Acme is the stock fake company of American
                documentation, and a placeholder's job is to show the SHAPE of the
                answer. A name nobody has heard of, on the first screen a customer
                ever fills in, teaches nothing and reads as a half-finished form. */}
            <input
              id="org"
              required
              placeholder="Your company"
              value={orgName}
              onChange={(e) => setOrgName(e.target.value)}
            />
          </div>
        )}
        <div className="field">
          <label htmlFor="proj">{existing ? "Project name" : "First project"}</label>
          <input
            id="proj"
            required
            placeholder="prod-app"
            value={projectName}
            onChange={(e) => setProjectName(e.target.value)}
          />
        </div>
        {error && <div className="err">{error}</div>}
        <button className="btn" disabled={busy || existing === undefined}>
          {busy ? "..." : existing ? "Create project" : "Create workspace"}
        </button>
      </form>
    </div>
  );
}
