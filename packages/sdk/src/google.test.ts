import { describe, expect, it, vi } from "vitest";
import { KostLens, type TrackInput } from "./client.js";
import { wrapGoogleGenAI } from "./google.js";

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

describe("wrapGoogleGenAI", () => {
  it("tracks a successful call with the Gemini token mapping", async () => {
    const tracked: TrackInput[] = [];
    const genai = {
      models: {
        generateContent: vi.fn(async (_p: { model: string }) => ({
          text: "hi",
          usageMetadata: {
            promptTokenCount: 1000,
            candidatesTokenCount: 200,
            cachedContentTokenCount: 300,
            thoughtsTokenCount: 50,
          },
        })),
      },
    };

    const wrapped = wrapGoogleGenAI(genai, makeKostLens(tracked), {
      tags: { feature: "whatsapp-ai" },
    });
    const res = await wrapped.models.generateContent({ model: "gemini-2.5-flash" });

    expect((res as { text: string }).text).toBe("hi"); // response untouched
    expect(tracked).toHaveLength(1);
    expect(tracked[0]).toMatchObject({
      provider: "google",
      model: "gemini-2.5-flash",
      inputTokens: 1000,
      cachedTokens: 300,
      outputTokens: 250, // candidates + thoughts
      reasoningTokens: 50,
      status: "ok",
      tags: { feature: "whatsapp-ai" },
    });
    expect(tracked[0]!.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it("tracks the error AND re-throws it untouched (the app must see its own errors)", async () => {
    const tracked: TrackInput[] = [];
    const boom = new Error("quota exceeded");
    const genai = {
      models: {
        generateContent: vi.fn(async (_p: { model: string }): Promise<never> => {
          throw boom;
        }),
      },
    };

    const wrapped = wrapGoogleGenAI(genai, makeKostLens(tracked));
    await expect(wrapped.models.generateContent({ model: "gemini-2.5-flash" })).rejects.toBe(boom);

    expect(tracked).toHaveLength(1);
    expect(tracked[0]).toMatchObject({ provider: "google", status: "error" });
  });

  it("still returns the response even if tracking itself explodes", async () => {
    const kl = new KostLens({
      apiKey: "kl_test",
      baseUrl: "http://localhost:8787",
      flushIntervalMs: 60_000,
      fetchFn: vi.fn(async () => new Response("{}", { status: 200 })) as unknown as typeof fetch,
    });
    vi.spyOn(kl, "track").mockImplementation(() => {
      throw new Error("tracking bug");
    });

    const genai = {
      models: {
        generateContent: vi.fn(async (_p: { model: string }) => ({
          text: "ok",
          usageMetadata: {},
        })),
      },
    };
    const wrapped = wrapGoogleGenAI(genai, kl);

    const res = await wrapped.models.generateContent({ model: "gemini-2.5-flash" });
    expect((res as { text: string }).text).toBe("ok");
  });

  it("tracks generateContentStream from the last usageMetadata seen", async () => {
    const tracked: TrackInput[] = [];
    const genai = {
      models: {
        generateContent: vi.fn(async (_p: { model: string }) => ({})),
        generateContentStream: vi.fn(async (_p: { model: string }) =>
          (async function* () {
            yield { text: "he", usageMetadata: { promptTokenCount: 1000 } };
            yield { text: "llo" };
            yield {
              text: "!",
              usageMetadata: {
                promptTokenCount: 1000,
                candidatesTokenCount: 200,
                cachedContentTokenCount: 300,
                thoughtsTokenCount: 50,
              },
            };
          })(),
        ),
      },
    };

    const wrapped = wrapGoogleGenAI(genai, makeKostLens(tracked));
    const stream = await wrapped.models.generateContentStream!({ model: "gemini-3.5-flash" });
    const texts: string[] = [];
    for await (const chunk of stream as AsyncIterable<{ text: string }>) texts.push(chunk.text);

    expect(texts).toEqual(["he", "llo", "!"]); // chunks reach the app untouched
    expect(tracked).toHaveLength(1);
    expect(tracked[0]).toMatchObject({
      provider: "google",
      model: "gemini-3.5-flash",
      inputTokens: 1000,
      cachedTokens: 300,
      outputTokens: 250,
      reasoningTokens: 50,
      status: "ok",
      stream: true,
    });
  });
});
