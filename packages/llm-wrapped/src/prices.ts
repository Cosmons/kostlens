/**
 * Prices, live first and embedded second.
 *
 * The embedded list is a snapshot of July 2026 list prices. On its own it
 * was a slow lie: this package is published to npm forever, people paste
 * the card it prints into Slack and Reddit, and a snapshot goes wrong the
 * first time a provider reprices. A wrong dollar figure with our name on it
 * is worse marketing than no card at all.
 *
 * So the tool fetches the same catalog the product bills with, and only
 * falls back to the snapshot when offline or blocked. Still zero
 * dependencies (`fetch` is built into Node) and still runs from a bare
 * `npx` with nothing installed.
 */

export interface WrappedPrice {
  provider: "openai" | "anthropic";
  model: string;
  inputPerMTok: number;
  outputPerMTok: number;
  cachedInputPerMTok?: number;
}

export const PRICES: WrappedPrice[] = [
  { provider: "openai", model: "gpt-5.6-sol", inputPerMTok: 5, outputPerMTok: 30, cachedInputPerMTok: 0.5 },
  { provider: "openai", model: "gpt-5.6-terra", inputPerMTok: 2.5, outputPerMTok: 15, cachedInputPerMTok: 0.25 },
  { provider: "openai", model: "gpt-5.6-luna", inputPerMTok: 1, outputPerMTok: 6, cachedInputPerMTok: 0.1 },
  { provider: "openai", model: "gpt-5.5", inputPerMTok: 5, outputPerMTok: 30, cachedInputPerMTok: 0.5 },
  { provider: "openai", model: "gpt-5.4", inputPerMTok: 2.5, outputPerMTok: 15, cachedInputPerMTok: 0.25 },
  { provider: "openai", model: "gpt-4.1-nano", inputPerMTok: 0.1, outputPerMTok: 0.4, cachedInputPerMTok: 0.025 },
  { provider: "openai", model: "gpt-4o-mini", inputPerMTok: 0.15, outputPerMTok: 0.6, cachedInputPerMTok: 0.075 },
  { provider: "anthropic", model: "claude-fable-5", inputPerMTok: 10, outputPerMTok: 50, cachedInputPerMTok: 1 },
  { provider: "anthropic", model: "claude-opus-4-8", inputPerMTok: 5, outputPerMTok: 25, cachedInputPerMTok: 0.5 },
  { provider: "anthropic", model: "claude-sonnet-5", inputPerMTok: 2, outputPerMTok: 10, cachedInputPerMTok: 0.2 },
  { provider: "anthropic", model: "claude-haiku-4-5", inputPerMTok: 1, outputPerMTok: 5, cachedInputPerMTok: 0.1 },
];

const CATALOG_URL = "https://kostlens.com/prices.json";

/** Whatever we are pricing with right now: the live catalog, or the snapshot. */
let catalog: WrappedPrice[] = PRICES;
/** Shown on the card, so nobody has to guess how fresh the numbers are. */
let catalogSource: "live" | "snapshot" = "snapshot";

export const priceSource = () => catalogSource;

interface DumpRow {
  provider: string;
  model: string;
  input: number;
  output: number;
  cached: number | null;
}

/**
 * Replaces the snapshot with the live catalog. Never throws and never
 * blocks for long: this is a party trick, and a slow or unreachable
 * kostlens.com must not stop someone seeing their own numbers.
 */
export async function loadLivePrices(
  fetchFn: typeof fetch = fetch,
  url: string = CATALOG_URL,
  timeoutMs = 4000,
): Promise<void> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, { signal: abort.signal });
    if (!res.ok) return;
    const dump = (await res.json()) as { models?: DumpRow[] };
    const rows = (dump.models ?? []).filter(
      (m): m is DumpRow & { provider: "openai" | "anthropic" } =>
        m.provider === "openai" || m.provider === "anthropic",
    );
    // A truncated answer would silently price a whole month at zero models.
    if (rows.length < 10) return;
    catalog = rows.map((m) => ({
      provider: m.provider,
      model: m.model,
      inputPerMTok: m.input,
      outputPerMTok: m.output,
      ...(m.cached === null ? {} : { cachedInputPerMTok: m.cached }),
    }));
    catalogSource = "live";
  } catch {
    // Offline, DNS blocked, corporate proxy, timeout. The snapshot stands.
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Exact match, then dated-id alias (claude-sonnet-5-20250929 → claude-sonnet-5)
 * with a "-" boundary; the longest catalog model wins.
 */
export function findPrice(provider: string, model: string): WrappedPrice | null {
  const pool = catalog.filter((p) => p.provider === provider);
  const exact = pool.find((p) => p.model === model);
  if (exact) return exact;
  const aliased = pool
    .filter((p) => model.startsWith(`${p.model}-`))
    .sort((a, b) => b.model.length - a.model.length);
  return aliased[0] ?? null;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
}

/** Same math as the KostLens server: cached is a discounted input subset. */
export function costUsd(usage: TokenUsage, price: WrappedPrice): number {
  const cached = Math.min(usage.cachedTokens, usage.inputTokens);
  const fresh = usage.inputTokens - cached;
  const cachedRate = price.cachedInputPerMTok ?? price.inputPerMTok;
  return (
    (fresh * price.inputPerMTok + cached * cachedRate + usage.outputTokens * price.outputPerMTok) /
    1_000_000
  );
}
