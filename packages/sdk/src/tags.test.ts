import { describe, expect, it, vi } from "vitest";
import { KostLens } from "./client.js";
import { wrapOpenAI } from "./openai.js";
import { withTags } from "./tags.js";

interface SentEvent {
  status?: string;
  tags?: Record<string, string>;
}

/**
 * Reads the events off the WIRE instead of spying on `track`.
 *
 * The first version of this file mocked `track` and asserted on what went into
 * it. That was testing the stand-in: `track` is exactly where the ambient tags
 * get resolved, so replacing it made all six of these pass against a build that
 * did nothing at all. Reading the request body proves the tag left the process.
 */
function harness() {
  const sent: SentEvent[] = [];
  const kl = new KostLens({
    apiKey: "kl_test",
    baseUrl: "http://localhost:8787",
    flushIntervalMs: 60_000,
    fetchFn: vi.fn(async (_url: string, init?: { body?: string }) => {
      const body = JSON.parse(init?.body ?? "{}") as { events?: SentEvent[] };
      sent.push(...(body.events ?? []));
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch,
  });
  /** Events are buffered, so nothing is on the wire until this is awaited. */
  const drain = async () => {
    await kl.flush(true);
    return sent;
  };
  return { kl, drain };
}

/** A client that takes a real tick to answer, so tags have an await to survive. */
function slowClient(delayMs = 0) {
  return {
    chat: {
      completions: {
        create: vi.fn(async (_p: { model: string }) => {
          await new Promise((r) => setTimeout(r, delayMs));
          return { model: "gpt-test", usage: { prompt_tokens: 10, completion_tokens: 5 } };
        }),
      },
    },
  };
}

describe("withTags", () => {
  it("tags a call made through a client wrapped long before the request", async () => {
    const { kl, drain } = harness();
    // Wrapped ONCE, outside any request, the way a module-level client is.
    const openai = wrapOpenAI(slowClient(), kl);

    await withTags({ endUserId: "cus_42" }, () =>
      openai.chat.completions.create({ model: "gpt-test" }),
    );

    expect((await drain())[0]?.tags).toEqual({ endUserId: "cus_42" });
  });

  it("merges over the wrap-site tags and wins on a collision", async () => {
    const { kl, drain } = harness();
    const openai = wrapOpenAI(slowClient(), kl, {
      tags: { feature: "summarize", endUserId: "placeholder" },
    });

    await withTags({ endUserId: "cus_42" }, () =>
      openai.chat.completions.create({ model: "gpt-test" }),
    );

    // feature survives because nothing per-request touched it; endUserId is
    // overridden, which is the whole reason this exists.
    expect((await drain())[0]?.tags).toEqual({ feature: "summarize", endUserId: "cus_42" });
  });

  it("leaves the wrap-site tags exactly as they were outside any withTags", async () => {
    const { kl, drain } = harness();
    const openai = wrapOpenAI(slowClient(), kl, { tags: { feature: "summarize" } });

    await openai.chat.completions.create({ model: "gpt-test" });

    expect((await drain())[0]?.tags).toEqual({ feature: "summarize" });
  });

  it("nests, inner over outer, without either erasing the other", async () => {
    const { kl, drain } = harness();
    const openai = wrapOpenAI(slowClient(), kl);

    await withTags({ endUserId: "cus_42", feature: "outer" }, () =>
      withTags({ feature: "inner" }, () => openai.chat.completions.create({ model: "gpt-test" })),
    );

    expect((await drain())[0]?.tags).toEqual({ endUserId: "cus_42", feature: "inner" });
  });

  /**
   * The one that would be a disaster rather than a bug.
   *
   * Two customers being served at once is the NORMAL state of a server, and a
   * store that leaked between them would bill one customer's spend to another.
   * That is worse than no attribution at all, because it looks right. The
   * delays are inverted on purpose so the calls finish in the opposite order
   * they started.
   */
  it("keeps concurrent requests apart, even when they finish out of order", async () => {
    const { kl, drain } = harness();
    const slow = wrapOpenAI(slowClient(30), kl);
    const fast = wrapOpenAI(slowClient(1), kl);

    await Promise.all([
      withTags({ endUserId: "first_in_last_out" }, () =>
        slow.chat.completions.create({ model: "gpt-test" }),
      ),
      withTags({ endUserId: "last_in_first_out" }, () =>
        fast.chat.completions.create({ model: "gpt-test" }),
      ),
    ]);

    expect((await drain()).map((e) => e.tags?.endUserId).sort()).toEqual([
      "first_in_last_out",
      "last_in_first_out",
    ]);
  });

  it("does not outlive its own callback", async () => {
    const { kl, drain } = harness();
    const openai = wrapOpenAI(slowClient(), kl);

    await withTags({ endUserId: "cus_42" }, () =>
      openai.chat.completions.create({ model: "gpt-test" }),
    );
    await openai.chat.completions.create({ model: "gpt-test" });

    const sent = await drain();
    expect(sent[0]?.tags).toEqual({ endUserId: "cus_42" });
    expect(sent[1]?.tags).toBeUndefined();
  });

  it("tags the error path too, which is where a retry storm shows up", async () => {
    const { kl, drain } = harness();
    const openai = wrapOpenAI(
      {
        chat: {
          completions: {
            create: vi.fn(async (_p: { model: string }) => {
              throw new Error("upstream is down");
            }),
          },
        },
      },
      kl,
    );

    await expect(
      withTags({ endUserId: "cus_42" }, () =>
        openai.chat.completions.create({ model: "gpt-test" }),
      ),
    ).rejects.toThrow("upstream is down");

    expect((await drain())[0]).toMatchObject({
      status: "error",
      tags: { endUserId: "cus_42" },
    });
  });

  /**
   * `kl.track()` called by hand, with no wrapper anywhere.
   *
   * This is the case the first implementation missed entirely, because it
   * patched the three wrappers instead of the funnel they all end in. Anybody
   * tracking a provider we do not wrap yet was writing their own call and
   * would have got no ambient tags at all.
   */
  it("tags a hand-written track call, not just the wrapped providers", async () => {
    const { kl, drain } = harness();

    await withTags({ endUserId: "cus_42" }, async () => {
      kl.track({ provider: "cohere", model: "command-r", inputTokens: 10, outputTokens: 5 });
    });

    expect((await drain())[0]?.tags).toEqual({ endUserId: "cus_42" });
  });

  it("returns whatever the callback returns, so a sync block stays sync", () => {
    expect(withTags({ endUserId: "cus_42" }, () => 7)).toBe(7);
  });
});
