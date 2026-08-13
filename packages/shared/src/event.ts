import { z } from "zod";
import { SERVICE_TIERS } from "./billing-modifiers.js";

/**
 * The KostLens event: the contract everything derives from.
 *
 * Design rules (frozen in Phase 0):
 * - `costUsd` is NOT part of the client payload: cost is always computed
 *   server-side from the versioned model price table, so outdated SDKs can
 *   never spread wrong prices.
 * - `projectId` / `apiKeyId` are NOT part of the payload either: they are
 *   derived server-side from the API key used to authenticate the request.
 * - `id` is generated client-side so ingestion can be idempotent (the SDK
 *   may retry a batch; the same id must never create a duplicate).
 */

/**
 * Who charges for the call, not who built the model. Claude on Bedrock is
 * `bedrock`, because that is the invoice the customer pays and Bedrock's
 * rate differs from Anthropic's.
 *
 * The list must cover every provider the price catalog can hold, or ingest
 * would reject an event we are perfectly able to price. `other` stays as
 * the escape hatch for anything newer than this list.
 */
export const PROVIDERS = [
  // Direct vendors
  "openai",
  "anthropic",
  "google",
  "xai",
  "deepseek",
  "moonshot",
  "zhipu",
  "mistral",
  "cohere",
  "alibaba",
  "minimax",
  "ai21",
  "meta",
  "perplexity",
  "tencent",
  "inception",
  // Seat tools that resell with their own margin (their bill, not the
  // model vendor's rate)
  "cursor",
  "github",
  // Clouds & gateways (own pricing)
  "azure",
  "bedrock",
  "vertex",
  "openrouter",
  "vercel",
  "databricks",
  "snowflake",
  "watsonx",
  "oci",
  "cloudflare",
  // Inference hosts
  "groq",
  "together",
  "fireworks",
  "deepinfra",
  "novita",
  "cerebras",
  "baseten",
  "nebius",
  "replicate",
  "sambanova",
  "hyperbolic",
  "anyscale",
  "lambda",
  "nscale",
  "scaleway",
  "ovhcloud",
  "crusoe",
  "gmi",
  "wandb",
  "friendliai",
  "gradient_ai",
  "llamagate",
  "nlp_cloud",
  "libertai",
  "tensormesh",
  "pinstripes",
  "darkbloom",
  "morph",
  "v0",
  "other",
] as const;

export const OPERATIONS = [
  "chat",
  "completion",
  "embedding",
  "image",
  "audio",
  "other",
] as const;

export const EVENT_STATUSES = ["ok", "error", "timeout", "rate_limited"] as const;

/** Reserved tag keys get first-class treatment in the dashboard. */
export const eventTagsSchema = z
  .object({
    endUserId: z.string().max(200).optional(),
    feature: z.string().max(120).optional(),
    sessionId: z.string().max(200).optional(),
  })
  .catchall(z.string().max(500))
  // Cap on the number of keys: without it one event can carry unlimited keys,
  // which bloats both payload and storage. 30 is plenty for legitimate use.
  // Product note: do not put PII or prompts in a tag. We store the value
  // exactly as it arrives (see privacy/docs).
  .refine((tags) => Object.keys(tags).length <= 30, {
    message: "at most 30 tags per event",
  });

/**
 * Strict on purpose, and that imposes an ORDER on releases.
 *
 * Refusing an unknown field is what turns `inputToken` (no s) into a visible
 * error instead of a silent zero, and a silent zero is exactly the failure
 * this product cannot have. Worth the cost.
 *
 * The cost: an SDK that starts sending a NEW field gets a 400 from a server
 * that does not know it yet, and the SDK treats 4xx as a poisoned batch and
 * DROPS it (retrying forever would jam the queue). That means events lost
 * quietly.
 *
 * So the rule is: **ship the server BEFORE publishing the SDK that sends the
 * new field.** Never the other way round. And every new field is born
 * optional or with a default, otherwise the SDK the customer already runs in
 * production stops being accepted.
 */
export const eventSchema = z.strictObject({
  id: z.uuid(),
  /** When the call happened, by the client clock. */
  ts: z.coerce.date(),
  provider: z.enum(PROVIDERS),
  model: z.string().min(1).max(200),
  operation: z.enum(OPERATIONS).default("chat"),
  inputTokens: z.number().int().nonnegative().default(0),
  outputTokens: z.number().int().nonnegative().default(0),
  cachedTokens: z.number().int().nonnegative().default(0),
  /**
   * Tokens WRITTEN into the cache, a subset of inputTokens disjoint from
   * cachedTokens. They cost more than plain input, not less, so folding them
   * into inputTokens understates the bill. Optional with a default, like every
   * field added after launch, so an SDK that predates it keeps being accepted.
   */
  cacheWriteTokens: z.number().int().nonnegative().default(0),
  /**
   * The same, for an entry asked to live an HOUR instead of five minutes.
   * Anthropic charges 2x input for one against 1.25x for the other, so they
   * cannot share a bucket without one of the two being billed wrong.
   *
   * Separate counts rather than a single "how long" flag, because one request
   * can write both: a long-lived system prompt beside a short-lived
   * conversation prefix. The provider reports the split; we keep the split.
   */
  cacheWrite1hTokens: z.number().int().nonnegative().default(0),
  reasoningTokens: z.number().int().nonnegative().default(0),
  /**
   * How the provider billed the call. Not a performance label: batch halves
   * the rate and priority more than doubles it, and neither shows up anywhere
   * in the token counts.
   */
  tier: z.enum(SERVICE_TIERS).default("standard"),
  latencyMs: z.number().int().nonnegative().optional(),
  status: z.enum(EVENT_STATUSES).default("ok"),
  errorCode: z.string().max(120).optional(),
  stream: z.boolean().optional(),
  tags: eventTagsSchema.default({}),
});

/** Batches keep ingestion cheap; 500 is a hard cap per request. */
export const ingestBatchSchema = z.strictObject({
  events: z.array(eventSchema).min(1).max(500),
});

/**
 * Deploy marker posted from CI/CD with the project's ingest key. Rendered
 * on the Overview chart so spend changes can be correlated with releases.
 */
export const deployMarkerSchema = z.strictObject({
  ts: z.coerce.date().optional(),
  sha: z.string().max(80).optional(),
  label: z.string().max(120).optional(),
});

export type Provider = (typeof PROVIDERS)[number];
export type Operation = (typeof OPERATIONS)[number];
export type EventStatus = (typeof EVENT_STATUSES)[number];
export type EventTags = z.infer<typeof eventTagsSchema>;
export type KostLensEvent = z.infer<typeof eventSchema>;
export type IngestBatch = z.infer<typeof ingestBatchSchema>;
export type DeployMarker = z.infer<typeof deployMarkerSchema>;
