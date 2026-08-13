import { describe, expect, it, vi } from "vitest";
import { KostLens } from "./client.js";
import { observeStream } from "./streaming.js";
import { wrapOpenAI } from "./openai.js";

/**
 * Regression tests for the pre-launch audit: every case here is a way the SDK
 * could previously break, block or mislead the host application.
 */

function okFetch() {
  return vi.fn(async () => new Response(JSON.stringify({ inserted: 1 }), { status: 200 }));
}

function makeClient(fetchFn: typeof fetch, overrides: Record<string, unknown> = {}) {
  return new KostLens({
    apiKey: "kl_test",
    baseUrl: "http://localhost:8787",
    flushIntervalMs: 60_000,
    ...overrides,
    fetchFn,
  });
}

const bodyOf = (call: unknown) => {
  const [, init] = call as [string, RequestInit];
  return JSON.parse(String(init.body)) as { events: Record<string, unknown>[] };
};

describe("configuration can never wedge the flush loop", () => {
  it("survives a NaN batch size instead of spinning forever", async () => {
    const fetchFn = okFetch();
    const kl = makeClient(fetchFn as unknown as typeof fetch, {
      maxBatchSize: Number(undefined), // e.g. Number(process.env.MISSING)
    });
    kl.track({ provider: "openai", model: "m" });

    await kl.flush();

    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(bodyOf(fetchFn.mock.calls[0]).events).toHaveLength(1);
  });

  it("clamps a zero batch size to at least one event per request", async () => {
    const fetchFn = okFetch();
    const kl = makeClient(fetchFn as unknown as typeof fetch, { maxBatchSize: 0 });
    kl.track({ provider: "openai", model: "m" });

    await kl.flush();
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
});

describe("payloads the server would reject are repaired, not lost", () => {
  it("clamps oversized model, errorCode and reserved tags", async () => {
    const fetchFn = okFetch();
    const kl = makeClient(fetchFn as unknown as typeof fetch);

    kl.track({
      provider: "openai",
      model: "m".repeat(250),
      errorCode: "e".repeat(200),
      status: "error",
      tags: {
        endUserId: "u".repeat(250),
        feature: "f".repeat(200),
        sessionId: "s".repeat(250),
        custom: "c".repeat(600),
      },
    });
    await kl.flush();

    const event = bodyOf(fetchFn.mock.calls[0]).events[0]!;
    const tags = event.tags as Record<string, string>;
    expect((event.model as string).length).toBe(200);
    expect((event.errorCode as string).length).toBe(120);
    expect(tags.endUserId!.length).toBe(200);
    expect(tags.feature!.length).toBe(120);
    expect(tags.sessionId!.length).toBe(200);
    expect(tags.custom!.length).toBe(500);
  });

  it("replaces a non-uuid id and an empty model", async () => {
    const fetchFn = okFetch();
    const kl = makeClient(fetchFn as unknown as typeof fetch);

    kl.track({ provider: "openai", model: "", id: "not-a-uuid" });
    await kl.flush();

    const event = bodyOf(fetchFn.mock.calls[0]).events[0]!;
    expect(event.id).not.toBe("not-a-uuid");
    expect(event.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    expect(event.model).toBe("unknown");
  });

  it("drops an unknown operation instead of letting the server refuse the batch", async () => {
    const fetchFn = okFetch();
    const kl = makeClient(fetchFn as unknown as typeof fetch);

    kl.track({
      provider: "openai",
      model: "m",
      operation: "transcription" as unknown as "chat",
    });
    await kl.flush();

    expect(bodyOf(fetchFn.mock.calls[0]).events[0]).not.toHaveProperty("operation");
  });

  it("isolates the offending event when the server rejects a batch", async () => {
    // First call (the batch) is rejected; the retries are per-event.
    const fetchFn = vi.fn(async (_url: string, init?: RequestInit) => {
      const events = JSON.parse(String(init?.body)).events as { model: string }[];
      if (events.length > 1) return new Response("{}", { status: 400 });
      return events[0]!.model === "bad"
        ? new Response("{}", { status: 400 })
        : new Response("{}", { status: 200 });
    });
    const errors: unknown[] = [];
    const kl = makeClient(fetchFn as unknown as typeof fetch, {
      onError: (e: unknown) => errors.push(e),
    });

    kl.track({ provider: "openai", model: "good-1" });
    kl.track({ provider: "openai", model: "bad" });
    kl.track({ provider: "openai", model: "good-2" });
    await kl.flush();

    const singles = fetchFn.mock.calls.slice(1).map((c) => bodyOf(c).events[0]!.model);
    expect(singles).toEqual(["good-1", "bad", "good-2"]);
    expect(errors).toHaveLength(1); // only the bad one was reported/dropped
  });
});

describe("a failing ingest does not become a request storm", () => {
  it("backs off instead of retrying on every track()", async () => {
    const fetchFn = vi.fn(async () => new Response("{}", { status: 503 }));
    const kl = makeClient(fetchFn as unknown as typeof fetch, { maxBatchSize: 1 });

    kl.track({ provider: "openai", model: "m" });
    await kl.flush();
    expect(fetchFn).toHaveBeenCalledTimes(1);

    // Subsequent attempts inside the backoff window must not hit the network.
    for (let i = 0; i < 5; i += 1) {
      kl.track({ provider: "openai", model: "m" });
      await kl.flush();
    }
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("shutdown flushes even while the backoff window is open", async () => {
    let fail = true;
    const fetchFn = vi.fn(async () => new Response("{}", { status: fail ? 503 : 200 }));
    const kl = makeClient(fetchFn as unknown as typeof fetch);

    kl.track({ provider: "openai", model: "m" });
    await kl.flush(); // fails, opens the backoff window
    fail = false;

    await kl.shutdown();
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });
});

describe("observeStream never breaks the host stream", () => {
  it("returns a frozen stream untouched instead of throwing", async () => {
    const source = Object.freeze({
      async *[Symbol.asyncIterator]() {
        yield { chunk: 1 };
      },
    });

    const returned = observeStream(source, { onChunk: () => {}, onEnd: () => {} });

    expect(returned).toBe(source);
    const seen: unknown[] = [];
    for await (const c of returned as AsyncIterable<unknown>) seen.push(c);
    expect(seen).toEqual([{ chunk: 1 }]);
  });
});

describe("wrapOpenAI keeps the host's own call semantics", () => {
  const makeKostLens = (tracked: Record<string, unknown>[]) =>
    ({ track: (e: Record<string, unknown>) => tracked.push(e) }) as unknown as KostLens;

  /** Mirrors the real SDK signature: (body, requestOptions). */
  type ChatCreate = (
    params: { model: string; stream?: boolean; stream_options?: { include_usage?: boolean } },
    options?: unknown,
  ) => Promise<unknown>;
  const makeClient = (create: ChatCreate) => ({ chat: { completions: { create } } });
  interface ContentChunk {
    choices: { delta: { content: string } }[];
  }

  it("hides the usage-only chunk that only exists because we injected include_usage", async () => {
    const create = vi.fn<ChatCreate>(async () =>
      (async function* () {
        yield { choices: [{ delta: { content: "he" } }] };
        yield { choices: [{ delta: { content: "llo" } }] };
        // What OpenAI appends when include_usage is set. The host's
        // `chunk.choices[0]` loop would throw on this one.
        yield { choices: [], usage: { prompt_tokens: 100, completion_tokens: 40 } };
      })(),
    );
    const tracked: Record<string, unknown>[] = [];

    const stream = await wrapOpenAI(
      makeClient(create),
      makeKostLens(tracked),
    ).chat.completions.create({ model: "gpt-test", stream: true });

    const seen: ContentChunk[] = [];
    for await (const chunk of stream as AsyncIterable<ContentChunk>) {
      // Exactly the canonical loop from OpenAI's docs.
      expect(chunk.choices[0]!.delta.content).toBeTypeOf("string");
      seen.push(chunk);
    }

    expect(seen).toHaveLength(2); // usage-only chunk was swallowed
    expect(tracked[0]).toMatchObject({ inputTokens: 100, outputTokens: 40 }); // still tracked
  });

  it("keeps a usage-only chunk the host asked for itself", async () => {
    const create = vi.fn<ChatCreate>(async () =>
      (async function* () {
        yield { choices: [{ delta: { content: "hi" } }] };
        yield { choices: [], usage: { prompt_tokens: 5, completion_tokens: 1 } };
      })(),
    );

    const stream = await wrapOpenAI(makeClient(create), makeKostLens([])).chat.completions.create({
      model: "gpt-test",
      stream: true,
      stream_options: { include_usage: true }, // the host's own choice
    });
    const seen: unknown[] = [];
    for await (const chunk of stream as AsyncIterable<unknown>) seen.push(chunk);

    expect(seen).toHaveLength(2);
  });

  it("forwards the second argument (signal/timeout/headers)", async () => {
    const create = vi.fn<ChatCreate>(async () => ({ model: "gpt-test", usage: {} }));
    const controller = new AbortController();

    await wrapOpenAI(makeClient(create), makeKostLens([])).chat.completions.create(
      { model: "gpt-test" },
      { signal: controller.signal, timeout: 1234 },
    );

    expect(create.mock.calls[0]![1]).toMatchObject({ signal: controller.signal, timeout: 1234 });
  });

  it("does not re-issue the call when the failure was not about our injection", async () => {
    const create = vi.fn<ChatCreate>(async () => {
      throw Object.assign(new Error("Rate limit reached"), { status: 429 });
    });

    await expect(
      wrapOpenAI(makeClient(create), makeKostLens([])).chat.completions.create({
        model: "gpt-test",
        stream: true,
      }),
    ).rejects.toThrow("Rate limit");

    expect(create).toHaveBeenCalledTimes(1); // no second paid completion
  });

  it("still retries clean when the server rejected stream_options", async () => {
    let first = true;
    const create = vi.fn<ChatCreate>(async () => {
      if (first) {
        first = false;
        throw Object.assign(new Error("Unknown parameter: stream_options"), { status: 400 });
      }
      return (async function* () {
        yield { choices: [{ delta: { content: "ok" } }] };
      })();
    });

    const stream = await wrapOpenAI(makeClient(create), makeKostLens([])).chat.completions.create({
      model: "gpt-test",
      stream: true,
    });
    const seen: unknown[] = [];
    for await (const chunk of stream as AsyncIterable<unknown>) seen.push(chunk);

    expect(create).toHaveBeenCalledTimes(2);
    expect(seen).toHaveLength(1);
  });
});
