import { describe, expect, it, vi } from "vitest";
import { runCheck, type UsageSummary } from "./index.js";

const summary: UsageSummary = {
  windowHours: 24,
  feature: null,
  costUsd: 3.5,
  events: 120,
  baseline: { costUsd: 2, events: 90 },
};

function fakeFetch(status = 200, body: unknown = summary) {
  return vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => {
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
}

describe("runCheck", () => {
  it("passes under the ceiling and reports the baseline delta", async () => {
    const result = await runCheck(
      { url: "https://ingest.test", key: "kl_x", maxUsd: 5, hours: 24 },
      fakeFetch(),
    );
    expect(result.ok).toBe(true);
    expect(result.lines.join("\n")).toContain("OK - under the $5.00 ceiling");
    expect(result.lines.join("\n")).toContain("+75%");
  });

  it("fails over the ceiling", async () => {
    const result = await runCheck(
      { url: "https://ingest.test", key: "kl_x", maxUsd: 3, hours: 24 },
      fakeFetch(),
    );
    expect(result.ok).toBe(false);
    expect(result.lines.join("\n")).toContain("FAIL - over the $3.00 ceiling");
  });

  it("sends the key and the window/feature params", async () => {
    const fetchFn = fakeFetch();
    await runCheck(
      { url: "https://ingest.test/", key: "kl_secret", maxUsd: 5, hours: 6, feature: "chat" },
      fetchFn,
    );
    const [url, init] = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [
      string,
      RequestInit,
    ];
    expect(url).toBe("https://ingest.test/v1/usage?hours=6&feature=chat");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer kl_secret");
  });

  it("throws on a non-2xx response", async () => {
    await expect(
      runCheck({ url: "https://ingest.test", key: "kl_bad", maxUsd: 5, hours: 24 }, fakeFetch(401)),
    ).rejects.toThrow("HTTP 401");
  });
});
