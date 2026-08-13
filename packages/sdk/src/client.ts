/**
 * KostLens tracking client.
 *
 * THE SACRED RULE: this SDK must NEVER break the host application.
 * Every public method is wrapped so that network failures, server errors,
 * bad configuration or bugs in here degrade to "events are lost", never to
 * "the user's app crashed". Losing a receipt is acceptable; breaking
 * someone's production is not.
 */

import { resolveTags } from "./tags.js";

const KNOWN_PROVIDERS = new Set([
  "openai",
  "anthropic",
  "google",
  "groq",
  "openrouter",
  "azure",
  "bedrock",
  "deepseek",
  "xai",
  "moonshot",
  "zhipu",
  "mistral",
  "cohere",
  "other",
]);

const KNOWN_STATUSES = new Set(["ok", "error", "timeout", "rate_limited"]);

const KNOWN_OPERATIONS = new Set(["chat", "completion", "embedding", "image", "audio", "other"]);

/**
 * Tiers the server prices. Anything else is dropped rather than passed on:
 * the providers keep adding names (OpenAI has `scale` and `auto` that we do
 * not model), and a tier the server rejects would poison the whole batch.
 */
const KNOWN_TIERS = new Set(["standard", "batch", "flex", "priority", "fast"]);

/**
 * Limits the ingest API enforces. Values that exceed them make it reject the
 * WHOLE batch, so we clamp here: a truncated tag is a cosmetic loss, a
 * rejected batch is up to 500 lost events.
 */
const MAX_MODEL = 200;
const MAX_ERROR_CODE = 120;
const RESERVED_TAG_LIMITS: Record<string, number> = {
  endUserId: 200,
  feature: 120,
  sessionId: 200,
};
const MAX_TAG = 500;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Crypto.randomUUID is missing in insecure browser contexts and old runtimes. */
function uuid(): string {
  try {
    const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
    if (typeof c?.randomUUID === "function") return c.randomUUID();
  } catch {
    /* fall through to the manual path */
  }
  let out = "";
  for (let i = 0; i < 36; i += 1) {
    if (i === 8 || i === 13 || i === 18 || i === 23) out += "-";
    else if (i === 14) out += "4";
    else {
      const r = Math.floor(Math.random() * 16);
      out += (i === 19 ? (r & 0x3) | 0x8 : r).toString(16);
    }
  }
  return out;
}

export interface TrackInput {
  provider: string;
  model: string;
  operation?: "chat" | "completion" | "embedding" | "image" | "audio" | "other";
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  /**
   * Tokens written INTO the cache. A subset of `inputTokens`, disjoint from
   * `cachedTokens`, and billed ABOVE the plain input rate.
   *
   * Leaving it out is not neutral: those tokens then get priced as ordinary
   * input, which understates the bill of anybody using prompt caching. That is
   * why it is here even though the caller rarely sets it by hand, and why all
   * three provider wrappers now fill it in.
   */
  cacheWriteTokens?: number;
  /**
   * Cache writes at the LONG lifetime, kept apart because they cost more: an
   * hour is billed at 2x input against 1.25x for five minutes. Two counts
   * rather than one flag, because a single request can write both.
   */
  cacheWrite1hTokens?: number;
  /**
   * How the provider billed the call, when it says so in the response.
   *
   * Not a preference: a multiplier on the whole bill. Flex halves it, priority
   * multiplies it by 2.5 on OpenAI, fast mode doubles it on Anthropic. Leaving
   * it out prices a priority call at the standard rate and reports 60% less
   * than the invoice, which is the direction nobody notices.
   *
   * The wrappers fill this from the response, never from the request: OpenAI
   * documents that the tier actually used can differ from the one asked for.
   */
  tier?: "standard" | "batch" | "flex" | "priority" | "fast";
  reasoningTokens?: number;
  latencyMs?: number;
  status?: "ok" | "error" | "timeout" | "rate_limited";
  errorCode?: string;
  stream?: boolean;
  /** Business dimensions: endUserId, feature, sessionId + custom string tags. */
  tags?: Record<string, string | undefined>;
  /** Override the event timestamp (defaults to now). */
  ts?: Date;
  /** Override the idempotency id (defaults to a random UUID). */
  id?: string;
}

/** Production ingest endpoint. Override only for self-hosted/dev setups. */
const DEFAULT_BASE_URL = "https://ingest.kostlens.com";

export interface KostLensOptions {
  apiKey: string;
  /** Ingest base URL. Defaults to https://ingest.kostlens.com */
  baseUrl?: string;
  /** Auto-flush interval. Default 5000ms. */
  flushIntervalMs?: number;
  /** Events per request. Default 100 (server hard cap is 500). */
  maxBatchSize?: number;
  /** Max buffered events before the oldest are dropped. Default 5000. */
  maxBufferSize?: number;
  /** Injectable for tests. Defaults to global fetch. */
  fetchFn?: typeof fetch;
  /** Optional hook for observability of SDK-internal problems. */
  onError?: (error: unknown) => void;
}

interface BufferedEvent {
  id: string;
  ts: string;
  provider: string;
  model: string;
  [key: string]: unknown;
}

export class KostLens {
  private readonly apiKey: string;
  private readonly endpoint: string;
  private readonly flushIntervalMs: number;
  private readonly maxBatchSize: number;
  private readonly maxBufferSize: number;
  private readonly fetchFn: typeof fetch;
  private readonly onError?: (error: unknown) => void;

  private buffer: BufferedEvent[] = [];
  private timer?: ReturnType<typeof setInterval>;
  private flushing = false;
  private inFlight?: Promise<void>;
  private warnedDrop = false;
  /** Backoff state: without it a dead ingest turns every track() into a request. */
  private consecutiveFailures = 0;
  private nextAttemptAt = 0;

  constructor(options: KostLensOptions) {
    this.apiKey = options.apiKey;
    this.endpoint = `${(options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "")}/v1/events`;
    this.flushIntervalMs = positive(options.flushIntervalMs, 5000);
    // A NaN/0 batch size would splice nothing and spin the flush loop forever.
    this.maxBatchSize = Math.max(1, Math.min(positive(options.maxBatchSize, 100), 500));
    this.maxBufferSize = Math.max(1, positive(options.maxBufferSize, 5000));
    // Bound so `this` stays the global object: `fetch` unbound throws
    // "Illegal invocation" in browsers.
    this.fetchFn = options.fetchFn ?? ((...args) => globalThis.fetch(...args));
    this.onError = options.onError;

    try {
      this.timer = setInterval(() => void this.flush(), this.flushIntervalMs);
      // Never keep the host process alive because of us (CLIs, workers).
      // Cast: unref exists in Node, not in browsers, and the SDK runs in both.
      (this.timer as unknown as { unref?: () => void }).unref?.();
    } catch (error) {
      this.report(error);
    }
  }

  /** Records one LLM call. Synchronous, non-blocking, never throws. */
  track(input: TrackInput): void {
    try {
      // A caller-supplied id that isn't a UUID is rejected by the server and
      // poisons the whole batch, so keep the event and drop the bad id.
      const model = String(input.model ?? "").slice(0, MAX_MODEL);
      const event: BufferedEvent = {
        id: input.id && UUID_RE.test(input.id) ? input.id : uuid(),
        ts: (input.ts ?? new Date()).toISOString(),
        provider: KNOWN_PROVIDERS.has(input.provider) ? input.provider : "other",
        model: model.length > 0 ? model : "unknown",
        operation:
          input.operation && KNOWN_OPERATIONS.has(input.operation) ? input.operation : undefined,
        inputTokens: sanitizeCount(input.inputTokens),
        outputTokens: sanitizeCount(input.outputTokens),
        cachedTokens: sanitizeCount(input.cachedTokens),
        cacheWriteTokens: sanitizeCount(input.cacheWriteTokens),
        cacheWrite1hTokens: sanitizeCount(input.cacheWrite1hTokens),
        reasoningTokens: sanitizeCount(input.reasoningTokens),
        latencyMs: input.latencyMs === undefined ? undefined : sanitizeCount(input.latencyMs),
        status: input.status && KNOWN_STATUSES.has(input.status) ? input.status : undefined,
        tier: input.tier && KNOWN_TIERS.has(input.tier) ? input.tier : undefined,
        errorCode: input.errorCode ? String(input.errorCode).slice(0, MAX_ERROR_CODE) : undefined,
        stream: input.stream,
        /**
         * Ambient tags on top of whatever the caller passed. See tags.ts.
         *
         * Resolved HERE and not in each wrapper, which is where the first
         * version put it: twelve call sites across three files, and a
         * thirteenth the day someone adds a wrapper. This is the funnel every
         * tracked call already goes through, so it also covers `kl.track()`
         * called by hand, which the per-wrapper version silently did not.
         */
        tags: sanitizeTags(resolveTags(input.tags)),
      };
      // The server schema is strict: drop undefined keys before sending.
      for (const key of Object.keys(event)) {
        if (event[key] === undefined) delete event[key];
      }

      this.buffer.push(event);

      if (this.buffer.length > this.maxBufferSize) {
        this.buffer.splice(0, this.buffer.length - this.maxBufferSize);
        if (!this.warnedDrop) {
          this.warnedDrop = true;
          this.report(new Error("KostLens buffer full - oldest events are being dropped"));
        }
      }

      if (this.buffer.length >= this.maxBatchSize) void this.flush();
    } catch (error) {
      this.report(error);
    }
  }

  /** Sends everything buffered. Safe to call at any time; never throws. */
  async flush(force = false): Promise<void> {
    if (this.flushing) return;
    // While the ingest is failing, stop trying on every single track().
    if (!force && Date.now() < this.nextAttemptAt) return;

    this.flushing = true;
    const run = (async () => {
      while (this.buffer.length > 0) {
        const batch = this.buffer.splice(0, this.maxBatchSize);
        const ok = await this.send(batch);
        if (!ok) {
          // Transient failure: requeue at the front and try again later.
          this.buffer.unshift(...batch);
          this.consecutiveFailures += 1;
          const backoff = Math.min(1000 * 2 ** (this.consecutiveFailures - 1), 60_000);
          this.nextAttemptAt = Date.now() + backoff;
          break;
        }
        this.consecutiveFailures = 0;
        this.nextAttemptAt = 0;
      }
    })();
    this.inFlight = run;

    try {
      await run;
    } catch (error) {
      this.report(error);
    } finally {
      this.flushing = false;
      this.inFlight = undefined;
    }
  }

  /** Flushes and stops the timer. Call on graceful shutdown if you can. */
  async shutdown(): Promise<void> {
    try {
      if (this.timer) clearInterval(this.timer);
      // A flush already in progress would make flush() return immediately and
      // leave the tail of the buffer unsent. Wait for it, then drain.
      if (this.inFlight) {
        try {
          await this.inFlight;
        } catch {
          /* already reported by flush */
        }
      }
      await this.flush(true);
    } catch (error) {
      this.report(error);
    }
  }

  /** @returns true when the batch is settled (delivered or permanently rejected). */
  private async send(batch: BufferedEvent[]): Promise<boolean> {
    try {
      const res = await this.fetchFn(this.endpoint, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ events: batch }),
      });
      if (res.ok) return true;
      if (res.status === 429 || res.status >= 500) return false; // retry later
      // 4xx: something in this batch is unacceptable. Retrying it forever
      // would wedge the queue. But dropping 500 events because ONE is
      // malformed loses real money data, so split and isolate the offender.
      if (res.status === 400 && batch.length > 1) {
        for (const event of batch) await this.send([event]);
        return true;
      }
      this.report(new Error(`KostLens ingest rejected batch: HTTP ${res.status}`));
      return true;
    } catch (error) {
      this.report(error); // network down etc. - retry later
      return false;
    }
  }

  private report(error: unknown): void {
    try {
      this.onError?.(error);
    } catch {
      // Even the error handler must not be able to hurt the host app.
    }
  }
}

function sanitizeCount(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.round(value);
}

function sanitizeTags(
  tags: Record<string, string | undefined> | undefined,
): Record<string, string> | undefined {
  if (!tags) return undefined;
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(tags)) {
    // Reserved tags have tighter server limits than the catchall.
    if (typeof value === "string" && value.length > 0) {
      clean[key] = value.slice(0, RESERVED_TAG_LIMITS[key] ?? MAX_TAG);
    }
  }
  return Object.keys(clean).length > 0 ? clean : undefined;
}

/** Falls back to `fallback` for undefined, NaN, negative and zero. */
function positive(value: number | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}
