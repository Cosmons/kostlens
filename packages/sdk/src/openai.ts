import type { KostLens } from "./client.js";
import type { WrapOptions } from "./google.js";
import { isWrapped, observeStream } from "./streaming.js";

/**
 * Wrapper for the `openai` SDK. Covers both call sites, streaming included:
 * - client.chat.completions.create (classic; also what OpenAI-compatible
 *   providers like Groq/OpenRouter/DeepSeek clone)
 * - client.responses.create (Responses API)
 *
 * Token conventions (OpenAI usage → KostLens event):
 * - inputTokens  = prompt/input tokens (already includes the cached subset)
 * - cachedTokens = *_tokens_details.cached_tokens
 * - outputTokens = completion/output tokens (already includes reasoning)
 * - reasoningTokens = *_tokens_details.reasoning_tokens
 *
 * Streaming: chat usage only arrives on the final chunk when
 * `stream_options.include_usage` is set, so the wrapper injects it unless
 * the caller set their own stream_options or opted out
 * (`injectStreamUsage: false`). If a compatible server rejects the injected
 * param, the call is retried once WITHOUT it, so the host never pays for our
 * injection; that stream just tracks 0 tokens. The Responses API always
 * emits a `response.completed` event, no injection needed.
 */

interface ChatUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
  completion_tokens_details?: { reasoning_tokens?: number };
}

interface ResponsesUsage {
  input_tokens?: number;
  output_tokens?: number;
  input_tokens_details?: { cached_tokens?: number };
  output_tokens_details?: { reasoning_tokens?: number };
}

/**
 * How OpenAI names its tiers, mapped onto the ones we price.
 *
 * Read from the RESPONSE and never from the request, because OpenAI documents
 * that the tier actually used can differ from the one asked for: `auto` lets
 * them choose, and `fast` comes back as `priority`.
 *
 * `default` and `auto` mean the ordinary rate, which is what `standard` is
 * here. `scale` is reserved capacity we have no multiplier for, so it maps to
 * nothing and the call is priced at face value: reporting a number we cannot
 * justify would be worse than reporting the undiscounted one.
 *
 * `batch` is deliberately absent. The Batch API is a different endpoint that
 * takes an uploaded file, so a batch job never passes through this wrapper at
 * all; that half of the bill arrives through the usage connector.
 */
const OPENAI_TIERS: Record<string, "standard" | "flex" | "priority"> = {
  default: "standard",
  auto: "standard",
  flex: "flex",
  priority: "priority",
  fast: "priority",
};

/** The tier we price, or nothing at all for a name we do not model. */
const tierOf = (raw: unknown) =>
  typeof raw === "string" ? OPENAI_TIERS[raw] : undefined;

interface ChatCreateParams {
  model: string;
  stream?: boolean;
  stream_options?: { include_usage?: boolean };
}

/**
 * The provider SDK's second argument (RequestOptions: signal, timeout,
 * maxRetries, headers, idempotencyKey). It must be forwarded verbatim -
 * dropping it silently disables the host's own cancellation and timeouts.
 */
type RequestOptions = unknown;

interface OpenAILike {
  chat?: {
    completions?: {
      create: (params: ChatCreateParams, options?: RequestOptions) => Promise<unknown>;
    };
  };
  responses?: {
    create: (
      params: { model: string; stream?: boolean },
      options?: RequestOptions,
    ) => Promise<unknown>;
  };
}

/**
 * True only when the failure looks like the compatible server refusing the
 * `stream_options`/`include_usage` we added. Anything else (429, 500, network,
 * a bad model name) must surface to the host untouched. A blind retry would
 * bill the customer for a second completion.
 */
function rejectedOurInjection(error: unknown): boolean {
  const e = error as { status?: number; message?: string } | null;
  const status = typeof e?.status === "number" ? e.status : undefined;
  if (status !== undefined && status !== 400 && status !== 422) return false;
  const message = String(e?.message ?? "").toLowerCase();
  return message.includes("stream_options") || message.includes("include_usage");
}

export function wrapOpenAI<T extends OpenAILike>(
  client: T,
  kostlens: KostLens,
  options: WrapOptions = {},
): T {
  // Wrapping twice would report every call twice. See isWrapped.
  if (isWrapped(client)) return client;
  // OpenAI-compatible servers (deepseek, xai, moonshot...) reuse this
  // wrapper. The label matters because model names collide across vendors.
  const provider = options.provider ?? "openai";

  const trackError = (model: string, start: number, error: unknown, stream?: boolean) => {
    try {
      kostlens.track({
        provider,
        model,
        operation: "chat",
        latencyMs: Date.now() - start,
        status: "error",
        errorCode: error instanceof Error ? error.name : "unknown",
        stream,
        tags: options.tags,
      });
    } catch {
      /* tracking must never touch the error path */
    }
  };

  if (client.chat?.completions) {
    const original = client.chat.completions.create.bind(client.chat.completions);
    client.chat.completions.create = async (params, requestOptions?: RequestOptions) => {
      const start = Date.now();

      if (params.stream) {
        const inject = options.injectStreamUsage !== false && params.stream_options === undefined;
        let stream: unknown;
        try {
          stream = inject
            ? await original({ ...params, stream_options: { include_usage: true } }, requestOptions)
            : await original(params, requestOptions);
        } catch (error) {
          // Retry clean ONLY when the server rejected the param we injected.
          // Retrying on 429/500/timeout would fire a second paid completion.
          if (!inject || !rejectedOurInjection(error)) {
            trackError(params.model, start, error, true);
            throw error;
          }
          try {
            stream = await original(params, requestOptions);
          } catch (retryError) {
            trackError(params.model, start, retryError, true);
            throw retryError;
          }
        }

        let model = params.model;
        let usage: ChatUsage | undefined;
        let tier: string | undefined;
        return observeStream(stream, {
          onChunk: (chunk) => {
            const c = chunk as
              | { model?: string; usage?: ChatUsage | null; service_tier?: string }
              | null;
            if (c?.model) model = c.model;
            // Top level, not inside usage, and present on every chunk: the last
            // one that carries it wins, the same as the model does.
            if (c?.service_tier) tier = c.service_tier;
            if (c?.usage) usage = c.usage; // final chunk carries the totals
          },
          // When include_usage was OUR idea, the usage-only chunk (no choices)
          // exists only because of us. The host's `chunk.choices[0]` loop
          // would throw on it. Observe it, then drop it.
          skipChunk: inject
            ? (chunk) => {
                const c = chunk as { choices?: unknown[]; usage?: unknown } | null;
                return Array.isArray(c?.choices) && c.choices.length === 0 && !!c?.usage;
              }
            : undefined,
          onEnd: ({ error }) => {
            if (error) {
              trackError(model, start, error, true);
              return;
            }
            try {
              const u = usage ?? {};
              kostlens.track({
                provider,
                model,
                operation: "chat",
                inputTokens: u.prompt_tokens ?? 0,
                cachedTokens: u.prompt_tokens_details?.cached_tokens ?? 0,
                outputTokens: u.completion_tokens ?? 0,
                reasoningTokens: u.completion_tokens_details?.reasoning_tokens ?? 0,
                tier: tierOf(tier),
                latencyMs: Date.now() - start,
                status: "ok",
                stream: true,
                tags: options.tags,
              });
            } catch {
              /* tracking must never touch the happy path */
            }
          },
        });
      }

      try {
        const response = (await original(params, requestOptions)) as {
          model?: string;
          usage?: ChatUsage;
          service_tier?: string;
        };
        try {
          const usage = response.usage ?? {};
          kostlens.track({
            provider,
            model: response.model ?? params.model,
            operation: "chat",
            inputTokens: usage.prompt_tokens ?? 0,
            cachedTokens: usage.prompt_tokens_details?.cached_tokens ?? 0,
            outputTokens: usage.completion_tokens ?? 0,
            reasoningTokens: usage.completion_tokens_details?.reasoning_tokens ?? 0,
            tier: tierOf(response.service_tier),
            latencyMs: Date.now() - start,
            status: "ok",
            tags: options.tags,
          });
        } catch {
          /* tracking must never touch the happy path */
        }
        return response;
      } catch (error) {
        trackError(params.model, start, error);
        throw error;
      }
    };
  }

  if (client.responses) {
    const original = client.responses.create.bind(client.responses);
    client.responses.create = async (params, requestOptions?: RequestOptions) => {
      const start = Date.now();

      if (params.stream) {
        let stream: unknown;
        try {
          stream = await original(params, requestOptions);
        } catch (error) {
          trackError(params.model, start, error, true);
          throw error;
        }

        let model = params.model;
        let usage: ResponsesUsage | undefined;
        let tier: string | undefined;
        return observeStream(stream, {
          onChunk: (chunk) => {
            // Terminal events (response.completed etc.) embed the response.
            const r = (
              chunk as {
                response?: { model?: string; usage?: ResponsesUsage; service_tier?: string };
              } | null
            )?.response;
            if (r?.model) model = r.model;
            if (r?.service_tier) tier = r.service_tier;
            if (r?.usage) usage = r.usage;
          },
          onEnd: ({ error }) => {
            if (error) {
              trackError(model, start, error, true);
              return;
            }
            try {
              const u = usage ?? {};
              kostlens.track({
                provider,
                model,
                operation: "chat",
                inputTokens: u.input_tokens ?? 0,
                cachedTokens: u.input_tokens_details?.cached_tokens ?? 0,
                outputTokens: u.output_tokens ?? 0,
                reasoningTokens: u.output_tokens_details?.reasoning_tokens ?? 0,
                tier: tierOf(tier),
                latencyMs: Date.now() - start,
                status: "ok",
                stream: true,
                tags: options.tags,
              });
            } catch {
              /* tracking must never touch the happy path */
            }
          },
        });
      }

      try {
        const response = (await original(params, requestOptions)) as {
          model?: string;
          usage?: ResponsesUsage;
          service_tier?: string;
        };
        try {
          const usage = response.usage ?? {};
          kostlens.track({
            provider,
            model: response.model ?? params.model,
            operation: "chat",
            inputTokens: usage.input_tokens ?? 0,
            cachedTokens: usage.input_tokens_details?.cached_tokens ?? 0,
            outputTokens: usage.output_tokens ?? 0,
            reasoningTokens: usage.output_tokens_details?.reasoning_tokens ?? 0,
            tier: tierOf(response.service_tier),
            latencyMs: Date.now() - start,
            status: "ok",
            tags: options.tags,
          });
        } catch {
          /* tracking must never touch the happy path */
        }
        return response;
      } catch (error) {
        trackError(params.model, start, error);
        throw error;
      }
    };
  }

  return client;
}
