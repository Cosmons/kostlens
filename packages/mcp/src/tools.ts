/**
 * KostLens MCP tools: "ask your costs from inside Claude".
 *
 * Pure handlers with an injectable fetch so tests never touch the network.
 * Auth is the project's ingest key (kl_live_...): the same credential the
 * SDK already uses, hitting the key-authenticated read endpoints on the
 * ingest service, with no browser session involved.
 */

export interface McpConfig {
  /** Ingest base URL (default https://ingest.kostlens.com). */
  url: string;
  /** KostLens ingest key. */
  key: string;
  fetchFn?: typeof fetch;
}

async function getJson(config: McpConfig, path: string): Promise<unknown> {
  const fetchFn = config.fetchFn ?? fetch;
  const res = await fetchFn(`${config.url.replace(/\/+$/, "")}${path}`, {
    headers: { authorization: `Bearer ${config.key}` },
  });
  if (!res.ok) throw new Error(`KostLens API returned HTTP ${res.status}`);
  return res.json();
}

/** MCP text-content envelope. */
function asContent(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

export async function usageSummary(config: McpConfig, args: { hours?: number }) {
  const params = new URLSearchParams({ hours: String(args.hours ?? 24) });
  return asContent(await getJson(config, `/v1/usage?${params}`));
}

export async function costBreakdown(
  config: McpConfig,
  args: { by?: "model" | "provider" | "feature" | "day"; from?: string; to?: string },
) {
  const params = new URLSearchParams({ by: args.by ?? "model" });
  if (args.from) params.set("from", args.from);
  if (args.to) params.set("to", args.to);
  return asContent(await getJson(config, `/v1/usage/breakdown?${params}`));
}

export async function topCustomers(
  config: McpConfig,
  args: { from?: string; to?: string; limit?: number },
) {
  const params = new URLSearchParams({ limit: String(args.limit ?? 20) });
  if (args.from) params.set("from", args.from);
  if (args.to) params.set("to", args.to);
  return asContent(await getJson(config, `/v1/usage/customers?${params}`));
}
