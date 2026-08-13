import { describe, expect, it, vi } from "vitest";
import { KostLens, type TrackInput } from "./client.js";
import { wrapOpenAI } from "./openai.js";
import { wrapAnthropic } from "./anthropic.js";

function makeKostLens(tracked: TrackInput[]) {
  const kl = new KostLens({
    apiKey: "kl_test",
    baseUrl: "http://localhost:8787",
    flushIntervalMs: 60_000,
    fetchFn: vi.fn(async () => new Response("{}", { status: 200 })) as unknown as typeof fetch,
  });
  vi.spyOn(kl, "track").mockImplementation((input: TrackInput) => {
    tracked.push(input);
  });
  return kl;
}

describe("wrapOpenAI", () => {
  it("maps chat.completions usage (cached + reasoning subsets)", async () => {
    const tracked: TrackInput[] = [];
    const client = {
      chat: {
        completions: {
          create: vi.fn(async (_p: { model: string; stream?: boolean }) => ({
            model: "gpt-test-2026",
            usage: {
              prompt_tokens: 1000,
              completion_tokens: 300,
              prompt_tokens_details: { cached_tokens: 400 },
              completion_tokens_details: { reasoning_tokens: 120 },
            },
          })),
        },
      },
    };

    await wrapOpenAI(client, makeKostLens(tracked)).chat.completions.create({
      model: "gpt-test",
    });

    expect(tracked[0]).toMatchObject({
      provider: "openai",
      model: "gpt-test-2026", // prefers the resolved model from the response
      inputTokens: 1000,
      cachedTokens: 400,
      outputTokens: 300,
      reasoningTokens: 120,
      status: "ok",
    });
  });

  it("maps the Responses API usage shape", async () => {
    const tracked: TrackInput[] = [];
    const client = {
      responses: {
        create: vi.fn(async (_p: { model: string; stream?: boolean }) => ({
          usage: {
            input_tokens: 500,
            output_tokens: 80,
            input_tokens_details: { cached_tokens: 100 },
            output_tokens_details: { reasoning_tokens: 20 },
          },
        })),
      },
    };

    await wrapOpenAI(client, makeKostLens(tracked)).responses.create({ model: "gpt-r" });

    expect(tracked[0]).toMatchObject({
      provider: "openai",
      model: "gpt-r", // falls back to the request model
      inputTokens: 500,
      cachedTokens: 100,
      outputTokens: 80,
      reasoningTokens: 20,
    });
  });

  it("carries the service tier OpenAI actually used, not the one asked for", async () => {
    // Priority costs 2.5x and flex costs half. Reporting either as standard is
    // not a rounding error, it is the whole bill off by a multiplier. OpenAI
    // documents that the tier used can differ from the tier requested, which is
    // why this is read from the RESPONSE.
    const tracked: TrackInput[] = [];
    const client = {
      chat: {
        completions: {
          create: vi.fn(async (_p: { model: string }) => ({
            model: "gpt-test",
            service_tier: "priority", // asked for "fast", served as priority
            usage: { prompt_tokens: 100, completion_tokens: 10 },
          })),
        },
      },
    };

    await wrapOpenAI(client, makeKostLens(tracked)).chat.completions.create({ model: "gpt-test" });
    expect(tracked[0]).toMatchObject({ tier: "priority" });
  });

  it("drops a tier it cannot price instead of guessing", async () => {
    // `scale` is reserved capacity we hold no multiplier for. Sending it would
    // be rejected by the server and poison the whole batch; inventing a
    // multiplier would be worse. Absent means face value, which is honest.
    const tracked: TrackInput[] = [];
    const client = {
      chat: {
        completions: {
          create: vi.fn(async (_p: { model: string }) => ({
            model: "gpt-test",
            service_tier: "scale",
            usage: { prompt_tokens: 100, completion_tokens: 10 },
          })),
        },
      },
    };

    await wrapOpenAI(client, makeKostLens(tracked)).chat.completions.create({ model: "gpt-test" });
    expect(tracked[0]!.tier).toBeUndefined();
  });

  it("labels OpenAI-compatible providers honestly via options.provider", async () => {
    const tracked: TrackInput[] = [];
    const client = {
      chat: {
        completions: {
          create: vi.fn(async (_p: { model: string; stream?: boolean }) => ({
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          })),
        },
      },
    };

    await wrapOpenAI(client, makeKostLens(tracked), { provider: "deepseek" })
      .chat.completions.create({ model: "deepseek-chat" });

    expect(tracked[0]).toMatchObject({ provider: "deepseek", model: "deepseek-chat" });
  });

  it("tracks the error and re-throws untouched", async () => {
    const tracked: TrackInput[] = [];
    const boom = new Error("insufficient_quota");
    const client = {
      chat: {
        completions: {
          create: vi.fn(async (_p: { model: string; stream?: boolean }): Promise<never> => {
            throw boom;
          }),
        },
      },
    };

    await expect(
      wrapOpenAI(client, makeKostLens(tracked)).chat.completions.create({ model: "gpt-test" }),
    ).rejects.toBe(boom);
    expect(tracked[0]).toMatchObject({ provider: "openai", status: "error" });
  });

  it("tracks a chat stream from the final usage chunk and injects include_usage", async () => {
    const tracked: TrackInput[] = [];
    const seen: unknown[] = [];
    const create = vi.fn(
      async (p: { model: string; stream?: boolean; stream_options?: { include_usage?: boolean } }) => {
        expect(p.stream_options).toEqual({ include_usage: true }); // injected
        return (async function* () {
          yield { model: "gpt-test-2026", choices: [{ delta: { content: "he" } }] };
          yield { choices: [{ delta: { content: "llo" } }] };
          yield {
            choices: [],
            usage: { prompt_tokens: 100, completion_tokens: 40, prompt_tokens_details: { cached_tokens: 25 } },
          };
        })();
      },
    );
    const client = { chat: { completions: { create } } };

    const stream = await wrapOpenAI(client, makeKostLens(tracked)).chat.completions.create({
      model: "gpt-test",
      stream: true,
    });
    for await (const chunk of stream as AsyncIterable<unknown>) seen.push(chunk);

    // The host sees only the chunks it would have seen without KostLens: the
    // usage-only chunk exists solely because WE injected include_usage, and
    // the canonical `chunk.choices[0]` loop throws on it.
    expect(seen).toHaveLength(2);
    expect(tracked[0]).toMatchObject({
      provider: "openai",
      model: "gpt-test-2026",
      inputTokens: 100,
      cachedTokens: 25,
      outputTokens: 40,
      status: "ok",
      stream: true,
    });
  });

  it("retries a stream WITHOUT the injected param when the server rejects it", async () => {
    const tracked: TrackInput[] = [];
    const create = vi.fn(
      async (p: { model: string; stream?: boolean; stream_options?: { include_usage?: boolean } }) => {
        if (p.stream_options) throw new Error("unknown_parameter: stream_options");
        return (async function* () {
          yield { choices: [{ delta: { content: "ok" } }] };
        })();
      },
    );
    const client = { chat: { completions: { create } } };

    const stream = await wrapOpenAI(client, makeKostLens(tracked)).chat.completions.create({
      model: "gpt-compat",
      stream: true,
    });
    const seen: unknown[] = [];
    for await (const chunk of stream as AsyncIterable<unknown>) seen.push(chunk);

    expect(create).toHaveBeenCalledTimes(2); // injected → rejected → clean retry
    expect(seen).toHaveLength(1); // the host still gets its stream
    expect(tracked[0]).toMatchObject({ status: "ok", stream: true, inputTokens: 0 });
  });

  it("tracks a Responses API stream from the response.completed event", async () => {
    const tracked: TrackInput[] = [];
    const create = vi.fn(async (_p: { model: string; stream?: boolean }) =>
      (async function* () {
        yield { type: "response.output_text.delta", delta: "hi" };
        yield {
          type: "response.completed",
          response: { model: "gpt-r-2026", usage: { input_tokens: 500, output_tokens: 80 } },
        };
      })(),
    );
    const client = { responses: { create } };

    const stream = await wrapOpenAI(client, makeKostLens(tracked)).responses.create({
      model: "gpt-r",
      stream: true,
    });
    for await (const _chunk of stream as AsyncIterable<unknown>) {
      /* consume */
    }

    expect(tracked[0]).toMatchObject({
      model: "gpt-r-2026",
      inputTokens: 500,
      outputTokens: 80,
      stream: true,
    });
  });

  it("tracks a mid-stream failure as an error event", async () => {
    const tracked: TrackInput[] = [];
    const boom = new Error("stream_interrupted");
    const create = vi.fn(
      async (_p: { model: string; stream?: boolean; stream_options?: unknown }) =>
        (async function* () {
          yield { choices: [{ delta: { content: "he" } }] };
          throw boom;
        })(),
    );
    const client = { chat: { completions: { create } } };

    const stream = await wrapOpenAI(client, makeKostLens(tracked)).chat.completions.create({
      model: "gpt-test",
      stream: true,
    });
    await expect(async () => {
      for await (const _chunk of stream as AsyncIterable<unknown>) {
        /* consume until it blows up */
      }
    }).rejects.toBe(boom);

    expect(tracked[0]).toMatchObject({ status: "error", stream: true });
  });
});

describe("wrapAnthropic", () => {
  it("sums Anthropic's three input buckets into inputTokens", async () => {
    const tracked: TrackInput[] = [];
    const client = {
      messages: {
        create: vi.fn(async (_p: { model: string; stream?: boolean }) => ({
          model: "claude-test-4",
          usage: {
            input_tokens: 600, // fresh
            cache_read_input_tokens: 300,
            cache_creation_input_tokens: 100,
            cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 0 },
            // Fast mode doubles the rate on Opus; standard multiplies by one.
            service_tier: "fast",
            output_tokens: 250,
          },
        })),
      },
    };

    await wrapAnthropic(client, makeKostLens(tracked)).messages.create({ model: "claude-test" });

    expect(tracked[0]).toMatchObject({
      provider: "anthropic",
      model: "claude-test-4",
      inputTokens: 1000, // 600 + 300 + 100
      cachedTokens: 300, // only cache reads get the discount
      // The write, reported AS a write. Anthropic bills it above the input
      // rate, so sending it inside inputTokens without saying what it is
      // prices it cheap and understates every cache user's bill. The connector
      // had this right long before the SDK did.
      cacheWriteTokens: 100,
      // All of it at the five-minute lifetime, which is what this response says.
      cacheWrite1hTokens: 0,
      tier: "fast",
      outputTokens: 250,
      status: "ok",
    });
  });

  it("tracks the error and re-throws untouched", async () => {
    const tracked: TrackInput[] = [];
    const boom = new Error("overloaded_error");
    const client = {
      messages: {
        create: vi.fn(async (_p: { model: string; stream?: boolean }): Promise<never> => {
          throw boom;
        }),
      },
    };

    await expect(
      wrapAnthropic(client, makeKostLens(tracked)).messages.create({ model: "claude-test" }),
    ).rejects.toBe(boom);
    expect(tracked[0]).toMatchObject({ provider: "anthropic", status: "error" });
  });

  it("tracks a message stream: buckets from message_start, output from the last delta", async () => {
    const tracked: TrackInput[] = [];
    const create = vi.fn(async (_p: { model: string; stream?: boolean }) =>
      (async function* () {
        yield {
          type: "message_start",
          message: {
            model: "claude-test-4",
            usage: { input_tokens: 600, cache_read_input_tokens: 300, cache_creation_input_tokens: 100, cache_creation: { ephemeral_5m_input_tokens: 40, ephemeral_1h_input_tokens: 60 }, output_tokens: 1 },
          },
        };
        yield { type: "content_block_delta", delta: { text: "hi" } };
        yield { type: "message_delta", usage: { output_tokens: 120 } };
        yield { type: "message_delta", usage: { output_tokens: 250 } }; // cumulative - wins
        yield { type: "message_stop" };
      })(),
    );
    const client = { messages: { create } };

    const stream = await wrapAnthropic(client, makeKostLens(tracked)).messages.create({
      model: "claude-test",
      stream: true,
    });
    const seen: unknown[] = [];
    for await (const chunk of stream as AsyncIterable<unknown>) seen.push(chunk);

    expect(seen).toHaveLength(5);
    expect(tracked[0]).toMatchObject({
      provider: "anthropic",
      model: "claude-test-4",
      inputTokens: 1000,
      cachedTokens: 300,
      // Streaming has to carry it too: the buckets arrive in message_start and
      // it would be easy to fix only the non-streaming path. This response
      // splits the write across BOTH lifetimes, which is the case a single
      // "how long was this call" flag could never have answered.
      cacheWriteTokens: 40,
      cacheWrite1hTokens: 60,
      outputTokens: 250,
      status: "ok",
      stream: true,
    });
  });
});
