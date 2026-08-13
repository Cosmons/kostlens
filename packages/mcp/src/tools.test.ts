import { describe, expect, it, vi } from "vitest";
import { costBreakdown, topCustomers, usageSummary, type McpConfig } from "./tools.js";

function fakeFetch(body: unknown = { ok: true }, status = 200) {
  return vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => {
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
}

function calls(fetchFn: typeof fetch): [string, RequestInit] {
  return (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
}

const base = (fetchFn: typeof fetch): McpConfig => ({
  url: "https://ingest.test/",
  key: "kl_secret",
  fetchFn,
});

describe("MCP tools", () => {
  it("usage_summary hits /v1/usage with the key and default window", async () => {
    const fetchFn = fakeFetch({ costUsd: 3.5 });
    const result = await usageSummary(base(fetchFn), {});
    const [url, init] = calls(fetchFn);
    expect(url).toBe("https://ingest.test/v1/usage?hours=24");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer kl_secret");
    expect(result.content[0]!.text).toContain('"costUsd": 3.5');
  });

  it("cost_breakdown forwards dimension and period", async () => {
    const fetchFn = fakeFetch({ rows: [] });
    await costBreakdown(base(fetchFn), { by: "feature", from: "2026-07-01", to: "2026-07-17" });
    const [url] = calls(fetchFn);
    expect(url).toBe(
      "https://ingest.test/v1/usage/breakdown?by=feature&from=2026-07-01&to=2026-07-17",
    );
  });

  it("top_customers forwards the limit", async () => {
    const fetchFn = fakeFetch({ users: [] });
    await topCustomers(base(fetchFn), { limit: 5 });
    const [url] = calls(fetchFn);
    expect(url).toBe("https://ingest.test/v1/usage/customers?limit=5");
  });

  it("throws a readable error on a non-2xx response", async () => {
    await expect(usageSummary(base(fakeFetch({}, 401)), {})).rejects.toThrow("HTTP 401");
  });
});
