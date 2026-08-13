import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useNavigate, useOutletContext } from "react-router-dom";
import { api, ApiError, usd, compact } from "../lib/api.js";
import { syncFailureAdvice } from "../lib/sync-failure.js";
import type { ShellContext } from "../components/Shell.js";
import { SkeletonSettings } from "../components/Skeleton.js";
import { useToast } from "../components/Toast.js";
import { Team } from "../components/Team.js";
import { PriceOverrides } from "../components/PriceOverrides.js";
import { Plan } from "../components/Plan.js";
import { ActivityLog } from "../components/ActivityLog.js";
import { ConfirmDialog, useConfirm } from "../components/Confirm.js";
import { PromptDialog, usePrompt } from "../components/Prompt.js";
import { LoadFailed } from "../components/Empty.js";

interface KeyRow { id: string; label: string; createdAt: string; revokedAt: string | null; }
/** A flat subscription the customer declared: seats that cost the same regardless of use. */
interface SubscriptionRow { id: string; label: string; seats: number; monthlyUsdPerSeat: number; }
type ConnProvider = "openai" | "anthropic" | "claude_code" | "cursor" | "github";

/**
 * How each provider is spelled ON SCREEN, which is not how it is spelled in
 * the database.
 *
 * The table used to render the slug under `text-transform: capitalize`, and
 * three of the five came out wrong: "Openai", "Github", and worst of all
 * "Claude_code", with the underscore, which reads as a row that escaped the
 * database rather than a label somebody chose. Vendor names are proper nouns
 * with their own capitalisation and no CSS rule knows them.
 *
 * Same reasoning, and the same shape, as ROLE_LABEL in Team.tsx.
 */
const PROVIDER_LABEL: Record<ConnProvider, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic (API)",
  claude_code: "Claude Code",
  cursor: "Cursor",
  github: "GitHub Copilot",
};
const providerLabel = (p: string): string => PROVIDER_LABEL[p as ConnProvider] ?? p;

/** What the customer has to go find, named the way each vendor names it. */
const KEY_PLACEHOLDER: Record<ConnProvider, string> = {
  openai: "Admin key (sk-admin-...)",
  anthropic: "Admin key (sk-ant-admin-...)",
  claude_code: "Admin key (sk-ant-admin-...), the same one",
  cursor: "Cursor Admin API key (Enterprise plan)",
  github: "GitHub token (admin:org scope)",
};

interface ConnRow {
  id: string; provider: string; label: string; status: string;
  lastSyncedAt: string | null; lastError: string; createdAt: string;
}

const fmtDate = (iso: string) =>
  new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });

export function Settings() {
  const { projectId, projectName, organizationId, canManage, canDeleteProject, plan } =
    useOutletContext<ShellContext>();
  const navigate = useNavigate();
  const { prompt, request: promptRequest, close: closePrompt } = usePrompt();
  // Starts with the current name and follows it as it loads: an empty field over a
  // project that HAS a name looks like the name got lost.
  const [renameTo, setRenameTo] = useState("");
  useEffect(() => {
    setRenameTo(projectName);
  }, [projectName]);
  // Revoked keys stay hidden until someone asks for them. See below.
  const [showRevoked, setShowRevoked] = useState(false);
  const toast = useToast();

  // ---- API keys ----
  const [keys, setKeys] = useState<KeyRow[]>([]);
  const [newKeyLabel, setNewKeyLabel] = useState("");
  const [freshKey, setFreshKey] = useState<string | null>(null); // shown ONCE
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  /** Which key's label is being edited in place, and the text so far. */
  const [renamingKey, setRenamingKey] = useState<string | null>(null);
  const [keyLabelDraft, setKeyLabelDraft] = useState("");
  /** Range and origin for "Remove usage". Defaults to imports: the likelier mistake. */
  const [rmSource, setRmSource] = useState("import");
  const [rmFrom, setRmFrom] = useState("");
  const [rmTo, setRmTo] = useState("");

  // ---- Connections ----
  const [conns, setConns] = useState<ConnRow[]>([]);
  const [connProvider, setConnProvider] = useState<ConnProvider>("openai");
  const [connKey, setConnKey] = useState("");
  const [connLabel, setConnLabel] = useState("");
  const [connAccount, setConnAccount] = useState("");
  const [connsDisabled, setConnsDisabled] = useState(false);
  const [syncMsg, setSyncMsg] = useState<string | null>(null);
  const { confirm, request: confirmRequest, close: closeConfirm } = useConfirm();

  // ---- File import ----
  const [importFile, setImportFile] = useState<File | null>(null);
  const [importProvider, setImportProvider] = useState("other");
  const [importResult, setImportResult] = useState<string | null>(null);
  const [importPreview, setImportPreview] = useState<{ mapping: Record<string, string> } | null>(null);

  // ---- Budget ----
  const [budget, setBudget] = useState<number | null>(null);
  /** This project's real spend over the last 30 days. A fact, not a suggestion. */
  const [last30, setLast30] = useState<number | null>(null);
  const [subs, setSubs] = useState<SubscriptionRow[]>([]);
  const [subLabel, setSubLabel] = useState("");
  const [subSeats, setSubSeats] = useState("1");
  const [subPrice, setSubPrice] = useState("");
  const [budgetInput, setBudgetInput] = useState("");

  // ---- Alert delivery ----
  const [alertEmail, setAlertEmail] = useState("");
  const [financeEmail, setFinanceEmail] = useState("");
  const [slackWebhook, setSlackWebhook] = useState(""); // write-only
  const [slackSet, setSlackSet] = useState(false);

  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const [reloadNonce, setReloadNonce] = useState(0);

  const load = useCallback(
    async (alive: () => boolean = () => true) => {
      const [k, c, b, n, s] = await Promise.all([
        api<{ keys: KeyRow[] }>(`/v1/projects/${projectId}/keys`),
        api<{ connections: ConnRow[] }>(`/v1/projects/${projectId}/connections`),
        api<{ budget: { monthlyLimitUsd: number } | null; last30DaysUsd: number }>(
          `/v1/projects/${projectId}/budget`,
        ),
        api<{ alertEmail: string | null; financeEmail: string | null; slackWebhookSet: boolean }>(
          `/v1/projects/${projectId}/notifications`,
        ),
        api<{ subscriptions: SubscriptionRow[] }>(`/v1/projects/${projectId}/subscriptions`),
      ]);
      // Same guard as the sibling pages: a project switch must not repaint the
      // previous project's keys over the new one's.
      if (!alive()) return;
      setKeys(k.keys);
      setConns(c.connections);
      setBudget(b.budget?.monthlyLimitUsd ?? null);
      setLast30(b.last30DaysUsd);
      setBudgetInput(b.budget ? String(b.budget.monthlyLimitUsd) : "");
      setAlertEmail(n.alertEmail ?? "");
      setFinanceEmail(n.financeEmail ?? "");
      setSlackSet(n.slackWebhookSet);
      setSubs(s.subscriptions);
    },
    [projectId],
  );

  // Without an explicit loading state the page rendered "No keys yet." /
  // "No connections yet." on every visit before the data arrived: a false
  // empty state that reads as data loss.
  useEffect(() => {
    let alive = true;
    setState("loading");
    load(() => alive)
      .then(() => {
        if (alive) setState("ready");
      })
      .catch(() => {
        if (!alive) return;
        setError("Couldn't load settings.");
        setState("error");
      });
    return () => {
      alive = false;
    };
  }, [load, reloadNonce]);

  /**
   * Every mutation on this page funnels through here, which is why the
   * success toast lives here too: saving used to be completely silent, and
   * for the alert webhook (write-only) not even the data on screen changed.
   */
  const run = async (fn: () => Promise<unknown>, done?: string) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await load();
      if (done) toast.success(done);
    } catch (err) {
      if (err instanceof ApiError && err.status === 503) setConnsDisabled(true);
      else setError(err instanceof Error ? err.message : "Something went wrong.");
    } finally {
      setBusy(false);
    }
  };

  async function createKey(e: FormEvent) {
    e.preventDefault();
    await run(async () => {
      const { key } = await api<{ key: { plaintext: string } }>(`/v1/projects/${projectId}/keys`, {
        method: "POST",
        body: JSON.stringify({ label: newKeyLabel }),
      });
      setFreshKey(key.plaintext);
      setCopied(false);
      setCopyFailed(false);
      setNewKeyLabel("");
    });
  }

  async function copyKey(key: string) {
    try {
      await navigator.clipboard.writeText(key);
      setCopied(true);
      setCopyFailed(false);
    } catch {
      // Denied permission or a non-secure context rejects here. The key is
      // shown exactly once, so a silent failure loses it for good. Say so and
      // point at the text, which is selectable.
      setCopyFailed(true);
    }
  }

  async function addConnection(e: FormEvent) {
    e.preventDefault();
    await run(async () => {
      await api(`/v1/projects/${projectId}/connections`, {
        method: "POST",
        body: JSON.stringify({
          provider: connProvider,
          adminKey: connKey,
          label: connLabel,
          externalAccountId: connAccount,
        }),
      });
      setConnKey("");
      setConnLabel("");
      setConnAccount("");
    });
  }

  async function syncConnection(id: string) {
    setSyncMsg(null);
    await run(async () => {
      const result = await api<{
        rows: number;
        priceUnknown: number;
        billedUnavailable?: boolean;
      }>(`/v1/projects/${projectId}/connections/${id}/sync`, {
        method: "POST",
        body: JSON.stringify({}),
      });
      setSyncMsg(
        `Synced ${result.rows} day×model rows` +
          (result.priceUnknown ? ` (${result.priceUnknown} awaiting prices)` : "") +
          // The usage arrived and the cost report did not. Without this the
          // billed column on the Overview just stays empty, which looks exactly
          // like a provider that never had one. The usual cause is an admin key
          // created without the cost scope.
          (result.billedUnavailable
            ? ". Usage imported, but this key could not read the provider's cost report, so the billed column stays empty"
            : ""),
      );
    });
  }

  /**
   * The file is read in the browser and sent as text. `dryRun` shows what we made of
   * each column BEFORE writing: a wrong mapping attributes spend to the wrong person,
   * and checking afterwards is too late.
   */
  async function doImport(dryRun: boolean) {
    if (!importFile) return;
    setImportResult(null);
    if (!dryRun) setImportPreview(null);
    await run(async () => {
      const csv = await importFile.text();
      const r = await api<{
        mapping: Record<string, string>;
        rowsRead: number;
        rowsSkipped: number;
        groups?: number;
        inserted?: number;
        duplicates?: number;
        totalUsd: number;
        priceUnknown: number;
        issues: string[];
      }>(`/v1/projects/${projectId}/import`, {
        method: "POST",
        body: JSON.stringify({ csv, provider: importProvider, dryRun }),
      });

      setImportPreview({ mapping: r.mapping });
      const money = `$${r.totalUsd.toFixed(2)}`;
      setImportResult(
        dryRun
          ? `Preview: ${r.rowsRead} rows → ${r.groups} day×model×person groups, ${money}` +
              (r.rowsSkipped ? ` · ${r.rowsSkipped} skipped (no date or no value)` : "") +
              (r.priceUnknown ? ` · ${r.priceUnknown} awaiting prices` : "") +
              ". Nothing saved yet."
          : `Imported ${r.inserted} groups, ${money}` +
              (r.duplicates ? ` · ${r.duplicates} already imported` : "") +
              (r.priceUnknown ? ` · ${r.priceUnknown} awaiting prices` : "") +
              (r.issues.length ? ` · ${r.issues.join(" · ")}` : ""),
      );
    });
  }

  async function runImport(e: FormEvent) {
    e.preventDefault();
    await doImport(false);
  }

  if (state === "loading") return <SkeletonSettings />;
  if (state === "error")
    return (
      <LoadFailed what="settings" onRetry={() => setReloadNonce((n) => n + 1)} />
    );

  return (
    <div className="content">
      <ConfirmDialog request={confirmRequest} onClose={closeConfirm} />
      <PromptDialog request={promptRequest} onClose={closePrompt} />
      {error && <div className="err">{error}</div>}

      {/* Renaming the project was missing while renaming the ORGANIZATION existed
          right below, in the same Settings page. The company's name could be fixed
          but not the project's, which is what appears at the top of every screen and
          in the sidebar selector. A name typed in a hurry during onboarding stayed
          there forever. The two cards are symmetrical now. */}
      {canManage && (
        <div className="card">
          <h2>Project</h2>
          <div className="sub">
            The name at the top of every screen and in the project switcher. Only this
            project's name changes; nothing about its data moves.
          </div>
          <form
            className="inline-form"
            onSubmit={async (e) => {
              e.preventDefault();
              const trimmed = renameTo.trim();
              if (!trimmed || trimmed === projectName) return;
              await run(
                () =>
                  api(`/v1/projects/${projectId}`, {
                    method: "PATCH",
                    body: JSON.stringify({ name: trimmed }),
                  }),
                "Project renamed.",
                // Reload the shell: the name lives in the sidebar, which belongs to
                // another component, so without this the screen shows the new name
                // here and the old one up there at the same time.
              ).then(() => navigate(0));
            }}
          >
            <input
              value={renameTo}
              onChange={(e) => setRenameTo(e.target.value)}
              placeholder="Project name"
              aria-label="Project name"
            />
            <button className="btn" disabled={busy || !renameTo.trim() || renameTo.trim() === projectName}>
              Save
            </button>
          </form>
        </div>
      )}

      <div className="card">
        <h2>API keys</h2>
        <div className="sub">
          {/* Names all THREE paths. Saying only "the SDK" sent away exactly the people
              who need this screen most: someone arriving from the Claude Code or
              Cursor docs is not going to paste code anywhere, reads "SDK" on the one
              card they need and concludes they are in the wrong place, on the
              product's first screen. */}
          Used by the SDK, by OpenTelemetry (Claude Code, Gemini CLI) and by CI to send
          events. The full key is shown only once, at creation; we store a hash, never
          the key.
        </div>

        {freshKey && (
          <div className="key-reveal">
            <div className="sub" style={{ marginBottom: 6 }}>
              Copy it now. You will not see it again:
            </div>
            <code>{freshKey}</code>
            <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
              <button className="btn" onClick={() => void copyKey(freshKey)}>
                {copied ? "Copied ✓" : "Copy key"}
              </button>
              <button className="btn ghost" onClick={() => setFreshKey(null)}>
                Done
              </button>
            </div>
            {copyFailed && (
              <div className="err" style={{ marginTop: 8 }}>
                Copy failed: your browser blocked clipboard access. Select the key above and copy
                it manually before closing this box.
              </div>
            )}
          </div>
        )}

        <div className="tbl-scroll">
          <table>
            <thead>
              <tr><th>Label</th><th>Created</th><th>Status</th><th></th></tr>
            </thead>
            <tbody>
              {/* A revoked key does not disappear, but it does not get in the way
                  either. DELETING is impossible, and not as policy:
                  `events.api_key_id` points at this row, so the key is what explains
                  where an old month's spend came from. Without it, "did this key
                  exist?" becomes one word against another in a month that was already
                  invoiced. Except that twenty revoked keys stacked up hide the two
                  active ones, which are the only ones anyone decides anything about.
                  So they collapse behind a line that says how many there are, and
                  whoever needs the history opens it. */}
              {keys
                .filter((k) => showRevoked || !k.revokedAt)
                .map((k) => (
                <tr key={k.id} className={k.revokedAt ? "row-dim" : undefined}>
                  {/* Edited in place rather than behind a dialog: the label is
                      the only field of a key that can change, and seeing the
                      other rows while typing is what stops "test" being renamed
                      to a name another key already uses. */}
                  <td className="cust">
                    {renamingKey === k.id ? (
                      <input
                        autoFocus
                        aria-label="New key name"
                        value={keyLabelDraft}
                        onChange={(e) => setKeyLabelDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Escape") setRenamingKey(null);
                        }}
                      />
                    ) : (
                      k.label || "unnamed"
                    )}
                  </td>
                  <td>{fmtDate(k.createdAt)}</td>
                  <td>
                    {k.revokedAt ? (
                      <span className="status bad">revoked</span>
                    ) : (
                      <span className="status ok">active</span>
                    )}
                  </td>
                  <td style={{ textAlign: "right" }}>
                    {!k.revokedAt && canManage && renamingKey === k.id && (
                      <>
                        <button
                          className="btn ghost small"
                          disabled={busy || !keyLabelDraft.trim()}
                          onClick={() =>
                            void run(
                              () =>
                                api(`/v1/projects/${projectId}/keys/${k.id}`, {
                                  method: "PATCH",
                                  body: JSON.stringify({ label: keyLabelDraft.trim() }),
                                }),
                              "API key renamed.",
                            ).then(() => setRenamingKey(null))
                          }
                        >
                          Save
                        </button>{" "}
                        <button
                          className="btn ghost small"
                          disabled={busy}
                          onClick={() => setRenamingKey(null)}
                        >
                          Cancel
                        </button>
                      </>
                    )}
                    {!k.revokedAt && canManage && renamingKey !== k.id && (
                      <button
                        className="btn ghost small"
                        disabled={busy}
                        onClick={() => {
                          setRenamingKey(k.id);
                          setKeyLabelDraft(k.label);
                        }}
                      >
                        Rename
                      </button>
                    )}{" "}
                    {!k.revokedAt && canManage && renamingKey !== k.id && (
                      <button
                        className="btn ghost small"
                        disabled={busy}
                        onClick={async () => {
                          // The key's NAME in the question. Confirming "this key?"
                          // without saying which one asks the person to trust they
                          // clicked the right row, at the moment when getting it wrong
                          // brings down a service in production.
                          const ok = await confirm({
                            title: `Revoke "${k.label || "unnamed"}"?`,
                            body: "Anything still sending with it stops reporting immediately. Usage already recorded is kept.",
                            action: "Revoke key",
                          });
                          if (!ok) return;
                          await run(
                            () =>
                              api(`/v1/projects/${projectId}/keys/${k.id}/revoke`, {
                                method: "POST",
                                body: JSON.stringify({}),
                              }),
                            "API key revoked.",
                          );
                        }}
                      >
                        Revoke
                      </button>
                    )}
                  </td>
                </tr>
              ))}
              {keys.length === 0 && (
                <tr><td colSpan={4} className="t-muted">No keys yet.</td></tr>
              )}
              {keys.some((k) => k.revokedAt) && (
                <tr>
                  <td colSpan={4}>
                    <button type="button" className="linklike" onClick={() => setShowRevoked((v) => !v)}>
                      {showRevoked
                        ? "Hide revoked keys"
                        : `Show ${keys.filter((k) => k.revokedAt).length} revoked key${
                            keys.filter((k) => k.revokedAt).length === 1 ? "" : "s"
                          }`}
                    </button>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {/* The label is required. The field used to be optional and the result was a
            list of "unnamed", which only sends the bill on the day someone needs to
            REVOKE one of them and has to guess which. The `required` here is comfort;
            the server is what validates. */}
        <form onSubmit={createKey} className="inline-form">
          <input
            required
            placeholder="Name it (e.g. production, ci, claude-code)"
            aria-label="Key name"
            value={newKeyLabel}
            onChange={(e) => setNewKeyLabel(e.target.value)}
          />
          <button className="btn" disabled={busy || !newKeyLabel.trim()}>Create key</button>
        </form>
      </div>

      <div className="card">
        <h2>Provider connections</h2>
        {/* The scope sentence belongs HERE and not only on the marketing site,
            because this is the screen where somebody is deciding what to tick
            in their provider's console. Telling them afterwards is telling them
            too late. */}
        <div className="sub">
          Paste an admin key and we pull your organization's usage history, no code needed.
          We only ever read: nothing here can change anything in your provider account, so
          where the console lets you scope a key to read, that is all we need. Keys are
          stored encrypted (AES-256-GCM) and never shown again.
        </div>
        {connsDisabled && (
          <div className="sub" style={{ color: "var(--warning)" }}>
            Connections are not configured in this environment (missing master key).
          </div>
        )}
        {syncMsg && <div className="sub" style={{ color: "var(--good)" }}>{syncMsg}</div>}

        <div className="tbl-scroll">
          <table>
            <thead>
              <tr><th>Provider</th><th>Label</th><th>Last sync</th><th></th></tr>
            </thead>
            <tbody>
              {conns.map((c) => (
                <tr key={c.id}>
                  <td className="cust">{providerLabel(c.provider)}</td>
                  <td>{c.label || "-"}</td>
                  <td>
                    {c.lastSyncedAt ? fmtDate(c.lastSyncedAt) : "never"}
                    {/* Yesterday's date on its own looks healthy. What says the number
                        stopped moving is the reason, right beside it. */}
                    {c.status === "error" && (
                      <div className="sub" style={{ color: "var(--critical)" }}>
                        Stopped importing · {c.lastError || "the last two syncs failed"}
                        {/* The code stays above, because that is the evidence.
                            This is the sentence that says what to do about it. */}
                        {c.lastError && syncFailureAdvice(c.lastError) && (
                          <div className="t-dim">{syncFailureAdvice(c.lastError)}</div>
                        )}
                      </div>
                    )}
                  </td>
                  <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                    <button className="btn ghost small" disabled={busy} onClick={() => syncConnection(c.id)}>
                      Sync now
                    </button>{" "}
                    {canManage && (
                    <button
                      className="btn ghost small"
                      disabled={busy}
                      onClick={async () => {
                        const ok = await confirm({
                          title: "Remove this connection?",
                          body: "We stop importing from this account. The history already imported stays on your charts.",
                          action: "Remove connection",
                        });
                        if (!ok) return;
                        await run(
                          () => api(`/v1/projects/${projectId}/connections/${c.id}`, { method: "DELETE" }),
                          "Connection removed.",
                        );
                      }}
                    >
                      Remove
                    </button>
                    )}
                  </td>
                </tr>
              ))}
              {conns.length === 0 && (
                <tr><td colSpan={4} className="t-muted">No connections yet.</td></tr>
              )}
            </tbody>
          </table>
        </div>
        <form onSubmit={addConnection} className="inline-form">
          <select
            value={connProvider}
            onChange={(e) => setConnProvider(e.target.value as ConnProvider)}
            aria-label="Provider"
          >
            <option value="openai">OpenAI</option>
            <option value="anthropic">Anthropic (API)</option>
            <option value="claude_code">Claude Code (per developer)</option>
            <option value="cursor">Cursor</option>
            <option value="github">GitHub Copilot</option>
          </select>
          <input
            placeholder={KEY_PLACEHOLDER[connProvider]}
            type="password"
            required
            value={connKey}
            onChange={(e) => setConnKey(e.target.value)}
          />
          {/* GitHub puts the org in the URL, so the import cannot run without
              it. Only asked for where it applies. */}
          {connProvider === "github" && (
            <input
              placeholder="GitHub organization"
              required
              value={connAccount}
              onChange={(e) => setConnAccount(e.target.value)}
            />
          )}
          <input
            placeholder="Label"
            value={connLabel}
            onChange={(e) => setConnLabel(e.target.value)}
          />
          <button className="btn" disabled={busy}>Connect</button>
        </form>
      </div>

      <div className="card">
        <h2>Import a usage file</h2>
        <div className="sub">
          For tools with no API and no OpenTelemetry. Export usage from their admin console and
          drop the CSV here: we read the header and work out the columns. Re-importing the same
          period never double counts.
        </div>
        {importResult && (
          <div className="sub" style={{ color: importResult.startsWith("Couldn't") ? "var(--critical-ink)" : "var(--good)" }}>
            {importResult}
          </div>
        )}
        {importPreview && (
          <div className="tbl-scroll">
            <table>
              <thead>
                <tr><th>Field</th><th>Column in your file</th></tr>
              </thead>
              <tbody>
                {Object.entries(importPreview.mapping).map(([role, col]) => (
                  <tr key={role}><td className="cust">{role}</td><td>{col}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <form onSubmit={runImport} className="inline-form">
          <select
            value={importProvider}
            onChange={(e) => setImportProvider(e.target.value)}
            aria-label="Who bills this"
          >
            {/* This choice is not about PARSING, which reads the header and is
                vendor-agnostic. It says whose PRICE LIST applies to the rows,
                and it is only consulted when the file itself has no provider
                column. A DeepSeek or Kimi export landing on "Other" arrives
                unpriced, so the vendors the catalog can actually price belong
                in the list. */}
            <option value="other">Other / seat tool</option>
            <option value="openai">OpenAI</option>
            <option value="anthropic">Anthropic</option>
            <option value="google">Google</option>
            <option value="xai">xAI (Grok)</option>
            <option value="deepseek">DeepSeek</option>
            <option value="moonshot">Moonshot (Kimi)</option>
            <option value="mistral">Mistral</option>
            <option value="cursor">Cursor</option>
            <option value="github">GitHub Copilot</option>
          </select>
          <input
            type="file"
            accept=".csv,.tsv,.txt,text/csv"
            onChange={(e) => setImportFile(e.target.files?.[0] ?? null)}
            aria-label="Usage file"
          />
          <button className="btn ghost" type="button" disabled={busy || !importFile} onClick={() => void doImport(true)}>
            Preview
          </button>
          <button className="btn" disabled={busy || !importFile}>Import</button>
        </form>
      </div>

      {/**
       * Flat subscriptions.
       *
       * Placed right before the budget because they answer the same question
       * from the other side: the budget is what you are willing to spend, this
       * is what you already spend no matter what anyone does.
       */}
      <div className="card">
        <h2>Flat subscriptions</h2>
        <div className="sub">
          Seats billed at a fixed price: Claude Max, ChatGPT Business, a Cursor seat. We price
          every call at the provider's published per-token rate, which is what an API bill
          looks like and not what a seat costs. Tell us what the seats cost and this project
          shows both numbers instead of one standing in for the other.
        </div>
        {subs.length > 0 && (
          <div className="tbl-scroll">
            <table>
              <thead>
                <tr>
                  <th>Subscription</th>
                  <th className="num">Seats</th>
                  <th className="num">$/seat/month</th>
                  <th className="num">Monthly</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {subs.map((s) => (
                  <tr key={s.id}>
                    <td className="cust">{s.label}</td>
                    <td className="num">{s.seats}</td>
                    <td className="num">{usd(s.monthlyUsdPerSeat)}</td>
                    <td className="num">{usd(s.seats * s.monthlyUsdPerSeat)}</td>
                    <td style={{ textAlign: "right" }}>
                      {canManage && (
                        <button
                          className="btn ghost small"
                          disabled={busy}
                          onClick={() =>
                            void run(
                              () =>
                                api(`/v1/projects/${projectId}/subscriptions/${s.id}`, {
                                  method: "DELETE",
                                }),
                              `${s.label} removed.`,
                            )
                          }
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
        )}
        {!canManage && subs.length === 0 && (
          <div className="sub t-muted">Nothing declared. Only an owner or admin can add one.</div>
        )}
        {canManage && (
          <form
            className="inline-form"
            style={{ marginTop: subs.length > 0 ? 12 : 0 }}
            onSubmit={(e) => {
              e.preventDefault();
              const seats = Number(subSeats);
              const price = Number(subPrice);
              if (!subLabel.trim() || !Number.isFinite(seats) || !Number.isFinite(price)) return;
              void run(
                () =>
                  api(`/v1/projects/${projectId}/subscriptions`, {
                    method: "POST",
                    body: JSON.stringify({
                      label: subLabel.trim(),
                      seats,
                      monthlyUsdPerSeat: price,
                    }),
                  }),
                `${subLabel.trim()} added.`,
              ).then(() => {
                setSubLabel("");
                setSubSeats("1");
                setSubPrice("");
              });
            }}
          >
            {/**
             * Suggestions for the NAME, and deliberately not for the price.
             *
             * The seat prices are public and it is tempting to offer them in a
             * dropdown. We do not, because nothing in this repo updates that
             * table when a vendor reprices, and a stale figure someone PICKED
             * is worse than one they typed: they have no reason to doubt it,
             * and it silently skews the ratio the Overview draws from it.
             * The name carries no such claim, and keeping the spelling
             * consistent is worth the few keystrokes it saves. Free text
             * either way, so a plan that is not on the list still fits.
             */}
            <datalist id="subscription-names">
              <option value="Claude Max" />
              <option value="Claude Pro" />
              <option value="ChatGPT Business" />
              <option value="ChatGPT Plus" />
              <option value="Cursor Pro" />
              <option value="GitHub Copilot Business" />
              <option value="Gemini Code Assist" />
            </datalist>
            <input
              placeholder="Claude Max"
              aria-label="Subscription name"
              list="subscription-names"
              value={subLabel}
              onChange={(e) => setSubLabel(e.target.value)}
            />
            <input
              type="number"
              min="1"
              step="1"
              placeholder="Seats"
              aria-label="Seats"
              style={{ maxWidth: 110 }}
              value={subSeats}
              onChange={(e) => setSubSeats(e.target.value)}
            />
            <input
              type="number"
              min="0"
              step="0.01"
              placeholder="$/seat/month"
              aria-label="Monthly price per seat"
              style={{ maxWidth: 160 }}
              value={subPrice}
              onChange={(e) => setSubPrice(e.target.value)}
            />
            <button className="btn" disabled={busy}>
              Add
            </button>
          </form>
        )}
      </div>

      <div className="card">
        <h2>Monthly budget</h2>
        <div className="sub">
          Alerts at 80% and 100%: you find out in minutes, not on the invoice.
          {budget !== null && <> Current: <b className="t-dim">{usd(budget)}</b>.</>}
          {/* Their own number, stated and left alone. Deliberately NOT phrased
              as a recommendation: we do not know this business, and anything we
              propose becomes the anchor they judge their own figure against. */}
          {last30 !== null && last30 > 0 && (
            <> This project spent <b className="t-dim">{usd(last30)}</b> in the last 30 days.</>
          )}
        </div>
        {/* The value stays visible to everyone (reading is free in the API) and only
            the form goes: knowing the cap is what makes the number on screen mean
            something, but changing it disarms the warning. Hide the control rather
            than let the click come back 404, which the person would read as a defect. */}
        {!canManage && (
          <div className="sub t-muted">Only an owner or admin can change it.</div>
        )}
        {canManage && (
        <form
          className="inline-form"
          onSubmit={(e) => {
            e.preventDefault();
            const value = Number(budgetInput);
            if (Number.isFinite(value) && value > 0)
              void run(() =>
                api(`/v1/projects/${projectId}/budget`, {
                  method: "PUT",
                  body: JSON.stringify({ monthlyLimitUsd: value }),
                }),
                "Budget saved.",
              );
          }}
        >
          <input
            type="number"
            min="1"
            step="0.01"
            placeholder="e.g. 2000"
            value={budgetInput}
            onChange={(e) => setBudgetInput(e.target.value)}
          />
          <button className="btn" disabled={busy}>Save budget</button>
          {budget !== null && (
            <button
              type="button"
              className="btn ghost"
              disabled={busy}
              onClick={() =>
                run(
                  () => api(`/v1/projects/${projectId}/budget`, { method: "DELETE" }),
                  "Budget removed.",
                )
              }
            >
              Remove
            </button>
          )}
        </form>
        )}
      </div>

      <div className="card">
        <h2>Alert delivery</h2>
        <div className="sub">
          Where this project's budget and anomaly alerts are sent. Leave empty to keep them in
          the dashboard only.
        </div>
        {/* Where the alert goes stays in view for the whole team, on purpose: anyone
            who depends on being warned needs to be able to check the warning reaches
            them. Changing the destination is what requires a role. */}
        {!canManage && (
          <div className="sub t-muted">
            {alertEmail ? <>Alerts go to <b className="t-dim">{alertEmail}</b>.</> : "No email set."}
            {financeEmail && (
              <> Reconciliation also goes to <b className="t-dim">{financeEmail}</b>.</>
            )}
            {slackSet && " Slack is connected."} Only an owner or admin can change this.
          </div>
        )}
        {canManage && (
        <form
          className="inline-form"
          onSubmit={(e) => {
            e.preventDefault();
            void run(() =>
              api(`/v1/projects/${projectId}/notifications`, {
                method: "PUT",
                body: JSON.stringify({
                  alertEmail: alertEmail.trim(),
                  financeEmail: financeEmail.trim(),
                  ...(slackWebhook.trim() ? { slackWebhookUrl: slackWebhook.trim() } : {}),
                }),
              }),
              "Alert delivery saved.",
            );
            setSlackWebhook("");
          }}
        >
          <input
            type="email"
            placeholder="alerts@yourcompany.com"
            aria-label="Alert email"
            value={alertEmail}
            onChange={(e) => setAlertEmail(e.target.value)}
          />
          <input
            type="password"
            placeholder={slackSet ? "Slack webhook (saved)" : "Slack webhook URL (optional)"}
            aria-label="Slack webhook URL"
            value={slackWebhook}
            onChange={(e) => setSlackWebhook(e.target.value)}
          />
          <button className="btn" disabled={busy}>Save</button>
        </form>
        )}
        {/* Its own block, below the row, because it is not a third alternative
            destination: it is one named alert going to one more person. Sitting
            it beside the other two inputs would read as "pick any of these". */}
        {canManage && (
          <div className="finance-dest">
            <label htmlFor="finance-email">Also send reconciliation to finance</label>
            <input
              id="finance-email"
              type="email"
              placeholder="finance@yourcompany.com"
              value={financeEmail}
              onChange={(e) => setFinanceEmail(e.target.value)}
            />
            {/* The rule is stated, not implied. Whoever types an address here
                has to know what will arrive, otherwise the honest question
                "will this page me at 3am?" has no answer on the screen. */}
            <div className="sub t-muted">
              This address gets the two messages about closing a month and no others: the
              month you are about to sign off does not agree with what the provider reports,
              and a month you already signed has moved since. Everything else, budgets,
              spikes, broken keys, stays with the address above. Save with the button.
            </div>
          </div>
        )}
      </div>

      {projectId && <PriceOverrides projectId={projectId} canManage={canManage} />}

      {organizationId && <Team organizationId={organizationId} canManage={canManage} />}

      {organizationId && <Plan organizationId={organizationId} />}

      {/* After the team and the plan, and before the danger zone: whoever is looking
          for "who touched this?" has already passed the two screens that say WHO has
          access, and the natural next answer is what those people did. It disappears
          on its own for anyone who is not an owner or admin, because the API answers
          404 in that case. */}
      {organizationId && canManage && <ActivityLog organizationId={organizationId} plan={plan} />}

      {/* Creating a project existed and deleting one did not. A test project stayed in
          the sidebar forever, and the only way out was deleting the ENTIRE ACCOUNT, an
          answer absurdly larger than the question.

          It now shows for any owner or admin, including on the last project: onboarding
          reuses the organization that already exists, so starting clean no longer
          abandons the company. */}
      {/**
       * Removing usage that should never have arrived.
       *
       * Placed BEFORE "Delete project" on purpose: it is the smaller answer to
       * the same panic, and whoever scrolls here looking for a way out should
       * meet it first. Until it existed, deleting the project was the only
       * escape from a wrong CSV or an exporter pointed at the wrong key, and on
       * Free that is not an escape at all: one project per account means the
       * next move was a second account.
       */}
      {canManage && (
        <div className="card">
          <h2>Remove usage</h2>
          <div className="sub">
            Imported the wrong file, or pointed OpenTelemetry at this project by mistake? Remove
            what one source put here over a range of days. Everything else in those days stays,
            and the totals are recalculated. This cannot be undone.
          </div>
          <form
            className="inline-form"
            style={{ marginTop: 12 }}
            onSubmit={(e) => {
              e.preventDefault();
              if (!rmFrom || !rmTo) return;
              void (async () => {
                setBusy(true);
                try {
                  const q = `from=${rmFrom}&to=${rmTo}&source=${encodeURIComponent(rmSource)}`;
                  // Count first, ALWAYS. Nobody should have to guess how much a
                  // destructive button is about to take, and the confirmation
                  // reads as a decision only when it carries the number.
                  const found = await api<{ events: number; costUsd: number }>(
                    `/v1/projects/${projectId}/usage-removal?${q}`,
                  );
                  if (found.events === 0) {
                    toast.error("Nothing matches that range and source.");
                    return;
                  }
                  const ok = await confirm({
                    title: `Remove ${compact(found.events)} request${found.events === 1 ? "" : "s"}?`,
                    body: `They add up to ${usd(found.costUsd)} between ${rmFrom} and ${rmTo}. Anything from another source in those days stays. This cannot be undone.`,
                    action: "Remove usage",
                  });
                  if (!ok) return;
                  await api(`/v1/projects/${projectId}/usage?${q}`, { method: "DELETE" });
                  toast.success(`${compact(found.events)} request(s) removed.`);
                  await load();
                } catch (err) {
                  setError(err instanceof Error ? err.message : "Couldn't remove the usage.");
                } finally {
                  setBusy(false);
                }
              })();
            }}
          >
            <select value={rmSource} onChange={(e) => setRmSource(e.target.value)}>
              <option value="import">Imported files</option>
              {/* By key, because that is how the OpenTelemetry mistake is shaped:
                  the wrong key in an exporter, not a wrong day. */}
              {keys.map((k) => (
                <option key={k.id} value={`key:${k.id}`}>
                  Sent with {k.label || "unnamed"}
                </option>
              ))}
              <option value="all">Everything in the range</option>
            </select>
            <input
              type="date"
              aria-label="From day"
              value={rmFrom}
              onChange={(e) => setRmFrom(e.target.value)}
            />
            <input
              type="date"
              aria-label="To day"
              value={rmTo}
              onChange={(e) => setRmTo(e.target.value)}
            />
            <button className="btn" disabled={busy || !rmFrom || !rmTo}>
              Review
            </button>
          </form>
        </div>
      )}

      {canDeleteProject && (
        <div className="card danger">
          <h2>Delete project</h2>
          <div className="sub">
            Permanently deletes this project and everything in it: events, API keys, provider
            connections, budget, alerts and your negotiated rates. The rest of the organization stays
            untouched: other projects, your team and the subscription. This cannot be undone.
          </div>
          <button
            className="btn danger-btn"
            disabled={busy}
            onClick={async () => {
              // Type the NAME, not a "are you sure?".
              //
              // From the moment several projects exist, they have similar names
              // (prod-app, prod-api, prod-web) and sit in the same list. In a yes/no
              // dialog the person clicks "yes" on autopilot, because they already
              // decided to delete ONE of them. What they do not double-check is WHICH.
              // Typing the name is the only friction that forces them to look.
              const typed = await prompt({
                title: "Delete this project?",
                body: "Its events, keys, connections and rates go with it. Other projects and your subscription stay.",
                placeholder: projectName,
                confirmText: projectName,
                action: "Delete project",
                danger: true,
              });
              if (!typed?.text) return;
              setBusy(true);
              try {
                await api(`/v1/projects/${projectId}`, { method: "DELETE" });
                // Back through the root, which picks another project: staying on the
                // screen of a deleted project would break every query around it.
                navigate("/", { replace: true });
              } catch (e) {
                setError(e instanceof Error ? e.message : "Couldn't delete the project.");
              } finally {
                setBusy(false);
              }
            }}
          >
            Delete this project
          </button>
        </div>
      )}
    </div>
  );
}
