/**
 * CI cost check: fails a pipeline when the AI spend of the last N hours
 * crosses a budgeted ceiling. Read-only: it uses the same ingest key the
 * SDK already has, so wiring it is one env var, not a new credential.
 */

export interface CiCheckOptions {
  /** Ingest base URL (default https://ingest.kostlens.com). */
  url: string;
  /** KostLens ingest key (kl_live_...). */
  key: string;
  /** Fail when the window's spend exceeds this many USD. */
  maxUsd: number;
  /** Window size in hours (default 24). */
  hours: number;
  /** Restrict the check to one feature tag. */
  feature?: string;
}

export interface UsageSummary {
  windowHours: number;
  feature: string | null;
  costUsd: number;
  events: number;
  baseline: { costUsd: number; events: number };
}

export interface CiCheckResult {
  ok: boolean;
  summary: UsageSummary;
  /** Human-readable report, one entry per output line. */
  lines: string[];
}

const usd = (n: number) => `$${n.toFixed(2)}`;

export async function runCheck(
  options: CiCheckOptions,
  fetchFn: typeof fetch = fetch,
): Promise<CiCheckResult> {
  const params = new URLSearchParams({ hours: String(options.hours) });
  if (options.feature) params.set("feature", options.feature);

  const res = await fetchFn(`${options.url.replace(/\/+$/, "")}/v1/usage?${params}`, {
    headers: { authorization: `Bearer ${options.key}` },
  });
  if (!res.ok) throw new Error(`kostlens-ci: API returned HTTP ${res.status}`);
  const summary = (await res.json()) as UsageSummary;

  const ok = summary.costUsd <= options.maxUsd;
  const scope = summary.feature ? `feature "${summary.feature}"` : "all features";
  const deltaPct =
    summary.baseline.costUsd > 0
      ? Math.round(((summary.costUsd - summary.baseline.costUsd) / summary.baseline.costUsd) * 100)
      : null;
  const baselineNote =
    `previous window ${usd(summary.baseline.costUsd)}` +
    (deltaPct === null ? "" : `, ${deltaPct >= 0 ? "+" : ""}${deltaPct}%`);

  const lines = [
    `KostLens CI check · last ${summary.windowHours}h · ${scope}`,
    `spend ${usd(summary.costUsd)} across ${summary.events} events (${baselineNote})`,
    ok
      ? `OK - under the ${usd(options.maxUsd)} ceiling`
      : `FAIL - over the ${usd(options.maxUsd)} ceiling`,
  ];

  return { ok, summary, lines };
}
