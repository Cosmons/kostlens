import type { KostLens } from "./client.js";
import type { WrapOptions } from "./google.js";
import { isWrapped, observeStream } from "./streaming.js";

/**
 * Wrapper for `@anthropic-ai/sdk` (client.messages.create, streaming
 * included).
 *
 * Token conventions (Anthropic usage → KostLens event):
 * Anthropic reports input in three disjoint buckets:
 *   input_tokens (fresh) + cache_read_input_tokens + cache_creation_input_tokens
 * Our model wants inputTokens as the TOTAL with cachedTokens as the
 * discounted subset, so:
 * - inputTokens  = input + cache_read + cache_creation
 * - cachedTokens = cache_read (billed at the discounted cache rate)
 * - outputTokens = output_tokens (extended thinking is already included)
 * - reasoningTokens = 0 (not reported separately by the API)
 *
 * Streaming: `message_start` carries the model + input buckets, each
 * `message_delta` carries the cumulative output_tokens, and the last one wins.
 *
 * This used to end with a note saying cache writes carry a surcharge our price
 * model did not represent, so those calls were under-counted. That stopped
 * being true when `cacheWriteTokens` and `cacheWrite1hTokens` started being
 * reported below, at the provider's own published rate for the model rather
 * than at a guessed multiplier. The note outlived the gap it described.
 */

interface AnthropicUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  /**
   * The same total as the field above, split by how long the entry was asked
   * to live. Confirmed against a real response on 06/08/2026; the flat field
   * arrives alongside it and still agrees with the sum.
   *
   * The split is what makes the price right: an hour costs 2x input, five
   * minutes 1.25x. Reading only the total bills the dearer one at the cheaper
   * rate for anybody who opts into the long entry.
   */
  cache_creation?: {
    ephemeral_5m_input_tokens?: number;
    ephemeral_1h_input_tokens?: number;
  } | null;
  /** How the call was billed. See ANTHROPIC_TIERS below. */
  service_tier?: string | null;
}

/**
 * How Anthropic names its tiers, mapped onto the ones we price.
 *
 * `flex_discount` and `priority_on_demand` are variants we hold no separate
 * multiplier for, so they fall to their base tier: that is the direction that
 * describes the bill more closely than pretending they are standard.
 *
 * `batch` is here for completeness and will not arrive through this wrapper:
 * the Batch API is a different call. It reaches us through the usage connector.
 */
const ANTHROPIC_TIERS: Record<string, "standard" | "batch" | "flex" | "priority" | "fast"> = {
  standard: "standard",
  batch: "batch",
  flex: "flex",
  flex_discount: "flex",
  priority: "priority",
  priority_on_demand: "priority",
  fast: "fast",
};

interface AnthropicStreamEvent {
  type?: string;
  message?: { model?: string; usage?: AnthropicUsage };
  usage?: { output_tokens?: number };
}

interface AnthropicLike {
  messages: {
    /** The second argument (RequestOptions: signal, timeout, headers) must be
     * forwarded verbatim: dropping it disables the host's own cancellation. */
    create: (params: { model: string; stream?: boolean }, options?: unknown) => Promise<unknown>;
  };
}

export function wrapAnthropic<T extends AnthropicLike>(
  client: T,
  kostlens: KostLens,
  options: WrapOptions = {},
): T {
  // Wrapping twice would report every call twice. See wrapOpenAI.
  if (isWrapped(client)) return client;
  const original = client.messages.create.bind(client.messages);

  const trackError = (model: string, start: number, error: unknown, stream?: boolean) => {
    try {
      kostlens.track({
        provider: "anthropic",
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

  const trackUsage = (
    model: string,
    start: number,
    usage: AnthropicUsage,
    outputTokens: number,
    stream?: boolean,
  ) => {
    try {
      const cacheRead = usage.cache_read_input_tokens ?? 0;
      const cacheCreation = usage.cache_creation_input_tokens ?? 0;
      // The long-lived slice, when the response splits it out. The short slice
      // is whatever the total has left, so an older response that sends only
      // the flat number still lands entirely on the five-minute rate, which is
      // the default and the safe assumption.
      const write1h = usage.cache_creation?.ephemeral_1h_input_tokens ?? 0;
      const write5m = Math.max(0, cacheCreation - write1h);
      kostlens.track({
        provider: "anthropic",
        model,
        operation: "chat",
        inputTokens: (usage.input_tokens ?? 0) + cacheRead + cacheCreation,
        cachedTokens: cacheRead,
        // Carried through as a WRITE, not folded silently into plain input.
        // Anthropic bills a cache write above the input rate, so reporting the
        // token without saying what kind it is prices it at the cheap rate and
        // understates the bill of everyone using prompt caching, which on
        // Claude is nearly everyone. The connector had this fixed long before
        // the SDK did, which is how it went unnoticed on the main path.
        cacheWriteTokens: write5m,
        cacheWrite1hTokens: write1h,
        // Fast mode doubles the rate on Opus, batch halves it. Reporting a fast
        // call as standard understates the bill by half, which is the direction
        // nobody complains about and everybody discovers late.
        tier: usage.service_tier ? ANTHROPIC_TIERS[usage.service_tier] : undefined,
        outputTokens,
        latencyMs: Date.now() - start,
        status: "ok",
        stream,
        tags: options.tags,
      });
    } catch {
      /* tracking must never touch the happy path */
    }
  };

  client.messages.create = async (params, requestOptions?: unknown) => {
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
      let base: AnthropicUsage = {};
      let lastOutput: number | undefined;
      return observeStream(stream, {
        onChunk: (chunk) => {
          const event = chunk as AnthropicStreamEvent | null;
          if (event?.message?.usage) {
            base = event.message.usage;
            if (event.message.model) model = event.message.model;
          }
          if (event?.usage?.output_tokens !== undefined) {
            lastOutput = event.usage.output_tokens; // cumulative - last wins
          }
        },
        onEnd: ({ error }) => {
          if (error) {
            trackError(model, start, error, true);
            return;
          }
          trackUsage(model, start, base, lastOutput ?? base.output_tokens ?? 0, true);
        },
      });
    }

    try {
      const response = (await original(params, requestOptions)) as {
        model?: string;
        usage?: AnthropicUsage;
      };
      const usage = response.usage ?? {};
      trackUsage(response.model ?? params.model, start, usage, usage.output_tokens ?? 0);
      return response;
    } catch (error) {
      trackError(params.model, start, error);
      throw error;
    }
  };

  return client;
}
