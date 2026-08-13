import { describe, expect, it, vi } from "vitest";
import { KostLens } from "./client.js";

function okFetch() {
  return vi.fn(async () => new Response(JSON.stringify({ inserted: 1 }), { status: 200 }));
}

function makeClient(fetchFn: typeof fetch, overrides: Record<string, unknown> = {}) {
  return new KostLens({
    apiKey: "kl_test",
    baseUrl: "http://localhost:8787/",
    flushIntervalMs: 60_000, // timer irrelevant in tests; we flush manually
    ...overrides,
    fetchFn,
  });
}

describe("KostLens client", () => {
  it("buffers events and sends them on flush with auth header", async () => {
    const fetchFn = okFetch();
    const kl = makeClient(fetchFn as unknown as typeof fetch);

    kl.track({ provider: "google", model: "gemini-test", inputTokens: 10, outputTokens: 5 });
    kl.track({ provider: "openai", model: "gpt-test", tags: { feature: "chat" } });
    expect(fetchFn).not.toHaveBeenCalled();

    await kl.flush();
    expect(fetchFn).toHaveBeenCalledTimes(1);

    const [url, init] = fetchFn.mock.calls[0]! as unknown as [string, RequestInit];
    expect(url).toBe("http://localhost:8787/v1/events");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer kl_test");

    const body = JSON.parse(String(init.body)) as { events: Record<string, unknown>[] };
    expect(body.events).toHaveLength(2);
    expect(body.events[0]).toMatchObject({ provider: "google", model: "gemini-test" });
    expect(typeof body.events[0]!.id).toBe("string");
    expect(typeof body.events[0]!.ts).toBe("string");
  });

  it("auto-flushes when the batch size is reached", async () => {
    const fetchFn = okFetch();
    const kl = makeClient(fetchFn as unknown as typeof fetch, { maxBatchSize: 3 });

    kl.track({ provider: "google", model: "m" });
    kl.track({ provider: "google", model: "m" });
    kl.track({ provider: "google", model: "m" });

    await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledTimes(1));
    await kl.shutdown();
  });

  it("NEVER throws when the network is down, and retries on next flush", async () => {
    const fetchFn = vi
      .fn()
      .mockRejectedValueOnce(new Error("ECONNREFUSED"))
      .mockResolvedValue(new Response("{}", { status: 200 }));
    const kl = makeClient(fetchFn as unknown as typeof fetch);

    kl.track({ provider: "google", model: "m" });
    await expect(kl.flush()).resolves.toBeUndefined(); // no throw
    expect(fetchFn).toHaveBeenCalledTimes(1);

    // A failure opens a backoff window, so the retry has to be forced here -
    // in production the next timer tick lands after the window closes.
    await kl.flush(true); // retry succeeds, event was requeued
    expect(fetchFn).toHaveBeenCalledTimes(2);

    await kl.flush(true); // buffer is now empty - no extra request
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("drops a poison batch on 4xx instead of retrying forever", async () => {
    const errors: unknown[] = [];
    const fetchFn = vi.fn(async () => new Response("{}", { status: 401 }));
    const kl = makeClient(fetchFn as unknown as typeof fetch, {
      onError: (e: unknown) => errors.push(e),
    });

    kl.track({ provider: "google", model: "m" });
    await kl.flush();
    expect(fetchFn).toHaveBeenCalledTimes(1);

    await kl.flush(); // batch was dropped, not requeued
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(errors.length).toBeGreaterThan(0);
  });

  it("caps the buffer instead of growing forever when the server is down", async () => {
    const fetchFn = vi.fn().mockRejectedValue(new Error("down"));
    const kl = makeClient(fetchFn as unknown as typeof fetch, { maxBufferSize: 10 });

    for (let i = 0; i < 200; i += 1) kl.track({ provider: "google", model: "m" });
    await kl.flush();

    // Next flush sends at most maxBufferSize events (oldest were dropped).
    const totalSent = fetchFn.mock.calls.reduce((n, call) => {
      const init = call[1] as RequestInit;
      return n + (JSON.parse(String(init.body)) as { events: unknown[] }).events.length;
    }, 0);
    expect(totalSent).toBeLessThanOrEqual(10);
  });

  it("sanitizes malformed input instead of crashing", () => {
    const kl = makeClient(okFetch() as unknown as typeof fetch);
    expect(() =>
      kl.track({
        provider: "not-a-real-provider",
        model: 123 as unknown as string,
        inputTokens: -5,
        outputTokens: Number.NaN,
        tags: { ok: "yes", bad: undefined, empty: "" },
      }),
    ).not.toThrow();
  });
});
