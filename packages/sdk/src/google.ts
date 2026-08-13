import type { KostLens } from "./client.js";
import { isWrapped, observeStream } from "./streaming.js";

/**
 * Wrapper for the `@google/genai` SDK.
 *
 * Usage, the promised 3 lines:
 *   const ai = new GoogleGenAI({ apiKey });
 *   const kostlens = new KostLens({ apiKey: KOSTLENS_KEY, baseUrl: KOSTLENS_URL });
 *   wrapGoogleGenAI(ai, kostlens, { tags: { feature: "whatsapp-ai" } });
 *
 * Token conventions (Gemini usageMetadata → KostLens event):
 * - inputTokens   = promptTokenCount (includes cached content)
 * - cachedTokens  = cachedContentTokenCount (subset of prompt)
 * - outputTokens  = candidatesTokenCount + thoughtsTokenCount (billed output)
 * - reasoningTokens = thoughtsTokenCount (informational subset of output)
 *
 * ALL FOUR CHECKED AGAINST A REAL RESPONSE on 06/08/2026, because the
 * documentation left one question open and the answers went opposite ways.
 *
 * `usageMetadata` also carries `toolUsePromptTokenCount`, which the published
 * total (prompt + thoughts + candidates) does not mention. If tool tokens sat
 * outside that sum, every Gemini user with tools would be undercounted here.
 *
 * Two calls settled it. Without tools: 8 + 99 + 0 = 107 = totalTokenCount.
 * With a function declaration and calling forced: 93 + 94 + 28 = 215 =
 * totalTokenCount, and `toolUsePromptTokenCount` came back ZERO. The tool
 * schema itself is what pushed the prompt from 8 to 93, so a declared tool is
 * already billed as prompt and is already counted. The field belongs to some
 * other path (server-side tools), and nothing is being lost on this one.
 *
 * The same two calls confirm that thoughts are NOT inside candidates: the sum
 * only closes with both added, which is why outputTokens adds them.
 *
 * The wrapper observes and re-throws: the app sees exactly the behavior it
 * would see without KostLens, including errors.
 */

interface GeminiUsageMetadata {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  cachedContentTokenCount?: number;
  thoughtsTokenCount?: number;
}

interface GenerateContentResponseLike {
  usageMetadata?: GeminiUsageMetadata;
}

interface GenerateContentParamsLike {
  model: string;
}

interface GoogleGenAILike {
  models: {
    generateContent(params: GenerateContentParamsLike): Promise<GenerateContentResponseLike>;
    generateContentStream?(params: GenerateContentParamsLike): Promise<unknown>;
  };
}

export interface WrapOptions {
  /** Default tags applied to every tracked call (feature, endUserId, ...). */
  tags?: Record<string, string | undefined>;
  /**
   * OpenAI chat streaming only: auto-add `stream_options.include_usage` so
   * the final chunk carries token counts. Default true. Turn off for
   * OpenAI-compatible servers that reject the param. Streamed calls then
   * track 0 tokens unless the caller sets stream_options themselves.
   */
  injectStreamUsage?: boolean;
  /**
   * wrapOpenAI only: provider label for OpenAI-COMPATIBLE servers
   * (deepseek, xai, moonshot, zhipu, groq, mistral...). Defaults to
   * "openai". Model names collide across providers, so the price catalog
   * needs the honest label to bill correctly.
   */
  provider?: string;
}

export function wrapGoogleGenAI<T extends GoogleGenAILike>(
  genai: T,
  kostlens: KostLens,
  options: WrapOptions = {},
): T {
  // Wrapping twice would report every call twice. See isWrapped.
  if (isWrapped(genai)) return genai;
  const original = genai.models.generateContent.bind(genai.models);

  genai.models.generateContent = async (params: GenerateContentParamsLike) => {
    const start = Date.now();
    try {
      const response = await original(params);
      try {
        const usage = response?.usageMetadata ?? {};
        const thoughts = usage.thoughtsTokenCount ?? 0;
        kostlens.track({
          provider: "google",
          model: params.model,
          operation: "chat",
          inputTokens: usage.promptTokenCount ?? 0,
          cachedTokens: usage.cachedContentTokenCount ?? 0,
          outputTokens: (usage.candidatesTokenCount ?? 0) + thoughts,
          reasoningTokens: thoughts,
          latencyMs: Date.now() - start,
          status: "ok",
          tags: options.tags,
        });
      } catch {
        // Tracking problems must never touch the app's happy path.
      }
      return response;
    } catch (error) {
      try {
        kostlens.track({
          provider: "google",
          model: params.model,
          operation: "chat",
          latencyMs: Date.now() - start,
          status: "error",
          errorCode: error instanceof Error ? error.name : "unknown",
          tags: options.tags,
        });
      } catch {
        // Same rule on the error path.
      }
      throw error; // the app must see its own errors untouched
    }
  };

  if (genai.models.generateContentStream) {
    const originalStream = genai.models.generateContentStream.bind(genai.models);
    genai.models.generateContentStream = async (params: GenerateContentParamsLike) => {
      const start = Date.now();
      let stream: unknown;
      try {
        stream = await originalStream(params);
      } catch (error) {
        try {
          kostlens.track({
            provider: "google",
            model: params.model,
            operation: "chat",
            latencyMs: Date.now() - start,
            status: "error",
            errorCode: error instanceof Error ? error.name : "unknown",
            stream: true,
            tags: options.tags,
          });
        } catch {
          // Same rule on the error path.
        }
        throw error;
      }

      let usage: GeminiUsageMetadata | undefined;
      return observeStream(stream, {
        onChunk: (chunk) => {
          // Gemini repeats usageMetadata as it firms up, and the last one wins.
          const meta = (chunk as GenerateContentResponseLike | null)?.usageMetadata;
          if (meta) usage = meta;
        },
        onEnd: ({ error }) => {
          try {
            if (error) {
              kostlens.track({
                provider: "google",
                model: params.model,
                operation: "chat",
                latencyMs: Date.now() - start,
                status: "error",
                errorCode: error instanceof Error ? error.name : "unknown",
                stream: true,
                tags: options.tags,
              });
              return;
            }
            const u = usage ?? {};
            const thoughts = u.thoughtsTokenCount ?? 0;
            kostlens.track({
              provider: "google",
              model: params.model,
              operation: "chat",
              inputTokens: u.promptTokenCount ?? 0,
              cachedTokens: u.cachedContentTokenCount ?? 0,
              outputTokens: (u.candidatesTokenCount ?? 0) + thoughts,
              reasoningTokens: thoughts,
              latencyMs: Date.now() - start,
              status: "ok",
              stream: true,
              tags: options.tags,
            });
          } catch {
            // Tracking problems must never touch the app's happy path.
          }
        },
      });
    };
  }

  return genai;
}
