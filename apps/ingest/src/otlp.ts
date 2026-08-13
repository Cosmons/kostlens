/**
 * OTLP metrics → KostLens events.
 *
 * AI coding tools (Claude Code, Gemini CLI...) bill by seat, so there is no
 * per-call API response for an SDK to wrap. What they DO emit is
 * OpenTelemetry: an official, versioned interface the vendor maintains. That
 * is why this exists instead of a plugin reading undocumented local files -
 * a supported contract beats scraping, and every future tool that adopts the
 * GenAI semantic conventions works here with no code from us.
 *
 * Two metric families are understood:
 *   - `gen_ai.client.token.usage`: the OpenTelemetry GenAI semantic
 *     convention. The standard; Gemini CLI already emits it.
 *   - `claude_code.token.usage`:   Claude Code's vendor-specific name.
 *
 * Cost is deliberately NOT read from `claude_code.cost.usage`: cost is always
 * computed server-side from the versioned catalog (see event.ts), so one
 * tool's idea of a price can never disagree with the rest of the product.
 *
 * `latencyMs` stays null on this path, and that is a choice rather than a
 * limit. Per-call duration exists in OpenTelemetry, but in the LOGS stream -
 * a second endpoint, a second wire format and a second thing to keep working.
 * The product sells cost, not performance, and whoever uses an SDK already
 * gets the column filled because the wrapper times the real call. The
 * requests table hides the column while every row is null, so nobody is
 * looking at a blank space waiting for it. Worth building the day a customer
 * asks, not before.
 */
import { createHash } from "node:crypto";
import { PROVIDERS, type KostLensEvent, type Provider } from "@kostlens/shared";

/** OTLP/JSON is loosely typed on the wire; parse defensively. */
interface OtlpValue {
  stringValue?: string;
  intValue?: string | number;
  doubleValue?: number;
  boolValue?: boolean;
}
interface OtlpAttr {
  key?: string;
  value?: OtlpValue;
}
interface OtlpNumberPoint {
  attributes?: OtlpAttr[];
  timeUnixNano?: string | number;
  startTimeUnixNano?: string | number;
  asInt?: string | number;
  asDouble?: number;
}
interface OtlpHistogramPoint {
  attributes?: OtlpAttr[];
  timeUnixNano?: string | number;
  startTimeUnixNano?: string | number;
  sum?: number;
  count?: string | number;
}
interface OtlpMetric {
  name?: string;
  sum?: { dataPoints?: OtlpNumberPoint[]; aggregationTemporality?: number };
  gauge?: { dataPoints?: OtlpNumberPoint[] };
  histogram?: { dataPoints?: OtlpHistogramPoint[]; aggregationTemporality?: number };
}
interface OtlpScopeMetrics {
  metrics?: OtlpMetric[];
}
interface OtlpResourceMetrics {
  resource?: { attributes?: OtlpAttr[] };
  scopeMetrics?: OtlpScopeMetrics[];
}
interface OtlpRequest {
  resourceMetrics?: OtlpResourceMetrics[];
}

const TOKEN_METRICS = new Set(["gen_ai.client.token.usage", "claude_code.token.usage"]);

/** AGGREGATION_TEMPORALITY_CUMULATIVE: summing these would double count. */
const CUMULATIVE = 2;

const KNOWN_PROVIDERS = new Set<string>(PROVIDERS);

/** Cap per request: an exporter loop must not be able to fan out unbounded. */
const MAX_EVENTS = 500;

export interface OtlpParseResult {
  /** Unpriced events, ready for the same pricing path /v1/events uses. */
  events: KostLensEvent[];
  /** Non-fatal notes (unknown metric, skipped point) for the response body. */
  issues: string[];
  /** Fatal: caller should answer 400 with these. */
  errors: string[];
  /**
   * Metric names that arrived and we cannot read.
   *
   * This is the warning system for the one failure nobody can predict: the day
   * Anthropic, Google or whoever renames the metric. On our side nothing breaks:
   * the payload arrives, it is ignored, we answer 200 and the customer starts
   * seeing zero with nobody being told. By recording the unknown name, the day
   * of the change shows up in the log instead of showing up in a cancellation.
   */
  unknownMetrics: string[];
}

function attrValue(attr: OtlpAttr | undefined): string | number | undefined {
  const v = attr?.value;
  if (!v) return undefined;
  if (typeof v.stringValue === "string") return v.stringValue;
  if (v.intValue !== undefined) return Number(v.intValue);
  if (v.doubleValue !== undefined) return v.doubleValue;
  if (v.boolValue !== undefined) return String(v.boolValue);
  return undefined;
}

function toMap(attrs: OtlpAttr[] | undefined): Map<string, string> {
  const map = new Map<string, string>();
  for (const a of attrs ?? []) {
    if (!a?.key) continue;
    const v = attrValue(a);
    if (v !== undefined && v !== "") map.set(a.key, String(v));
  }
  return map;
}

/**
 * A UUID the SAME input always produces. OTel exporters retry on failure, and
 * insertBatch dedupes by id. Without a stable id a retried export would be
 * counted twice, which for a cost tool is the one unacceptable bug.
 */
function stableUuid(seed: string): string {
  const bytes = createHash("sha256").update(seed, "utf8").digest().subarray(0, 16);
  const b = Buffer.from(bytes);
  b[6] = (b[6]! & 0x0f) | 0x50; // version 5 (name-based)
  b[8] = (b[8]! & 0x3f) | 0x80; // RFC 4122 variant
  const hex = b.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The invoice we would be reading, not who trained the model. */
function normalizeProvider(metricName: string, attrs: Map<string, string>): Provider {
  if (metricName.startsWith("claude_code.")) return "anthropic";
  const system = (attrs.get("gen_ai.system") ?? attrs.get("gen_ai.provider.name") ?? "")
    .toLowerCase();
  if (system.includes("anthropic")) return "anthropic";
  if (system.includes("azure")) return "azure";
  if (system.includes("bedrock")) return "bedrock";
  if (system.includes("vertex") || system.includes("gemini") || system.includes("google")) {
    return "google";
  }
  if (system.includes("openai")) return "openai";
  if (KNOWN_PROVIDERS.has(system)) return system as Provider;
  return "other" as Provider;
}

function pickModel(point: Map<string, string>): string {
  return (
    point.get("model") ??
    point.get("gen_ai.response.model") ??
    point.get("gen_ai.request.model") ??
    "unknown"
  );
}

/**
 * Who the spend belongs to. `user.email` first because it is the identity a
 * finance or engineering lead actually recognizes; the anonymous `user.id`
 * is the fallback so a team that disables account attributes still gets a
 * per-person split.
 */
function pickEndUser(resource: Map<string, string>, point: Map<string, string>): string | undefined {
  return (
    resource.get("user.email") ??
    point.get("user.email") ??
    resource.get("user.id") ??
    point.get("user.id") ??
    resource.get("user.account_uuid") ??
    undefined
  );
}

/**
 * The "what was this spent on" axis. Teams set it through
 * OTEL_RESOURCE_ATTRIBUTES (e.g. `project=checkout,team=payments`), and
 * `service.name` is the OTel-native fallback so a standard setup still
 * splits by something meaningful.
 */
function pickFeature(resource: Map<string, string>, point: Map<string, string>): string | undefined {
  for (const key of ["feature", "project", "team", "cost_center", "service.name"]) {
    const v = resource.get(key) ?? point.get(key);
    if (v) return v;
  }
  return undefined;
}

function pointValue(p: OtlpNumberPoint): number {
  if (p.asInt !== undefined) return Number(p.asInt);
  if (p.asDouble !== undefined) return p.asDouble;
  return 0;
}

function pointTime(nano: string | number | undefined, fallback: Date): Date {
  if (nano === undefined) return fallback;
  const ms = Number(nano) / 1_000_000;
  if (!Number.isFinite(ms) || ms <= 0) return fallback;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? fallback : date;
}

interface Bucket {
  ts: Date;
  provider: Provider;
  model: string;
  endUserId?: string;
  feature?: string;
  sessionId?: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
}

/**
 * Token buckets follow the same convention as the SDK wrappers: `input` is
 * everything the model read (fresh + cache reads + cache writes), and
 * `cached` is the cache-read subset. Keeping it identical means an OTLP row
 * and an SDK row for the same model are directly comparable.
 */
function addTokens(bucket: Bucket, type: string, value: number): void {
  switch (type) {
    case "input":
    case "prompt":
      bucket.inputTokens += value;
      break;
    case "output":
    case "completion":
      bucket.outputTokens += value;
      break;
    case "cacheRead":
    case "cache_read":
      bucket.inputTokens += value;
      bucket.cachedTokens += value;
      break;
    case "cacheCreation":
    case "cache_creation":
      // Counted in BOTH, because a cache write is an input token that costs
      // more than one. It used to land only in inputTokens, which billed it at
      // face value and understated every Claude Code session by up to a quarter
      // of its cache traffic - and Claude Code writes cache constantly.
      bucket.inputTokens += value;
      bucket.cacheWriteTokens += value;
      break;
    default:
      // An unknown split is still real spend: count it as input rather than
      // dropping it. Losing tokens understates the bill, which is worse than
      // filing them on the cheaper side.
      bucket.inputTokens += value;
  }
}

export function parseOtlpMetrics(body: unknown, now: Date = new Date()): OtlpParseResult {
  const issues: string[] = [];
  const errors: string[] = [];
  const request = (body ?? {}) as OtlpRequest;

  if (!Array.isArray(request.resourceMetrics)) {
    return { events: [], issues, errors: ["missing resourceMetrics"], unknownMetrics: [] };
  }

  const buckets = new Map<string, Bucket>();
  let sawTokenMetric = false;
  const unknown = new Set<string>();

  for (const rm of request.resourceMetrics) {
    const resource = toMap(rm?.resource?.attributes);

    for (const sm of rm?.scopeMetrics ?? []) {
      for (const metric of sm?.metrics ?? []) {
        const name = metric?.name ?? "";
        if (!TOKEN_METRICS.has(name)) {
          // Session, commit and PR counters are known noise. Anything else that
          // looks like a token is the hint that the convention changed.
          if (/token|usage|cost/i.test(name)) unknown.add(name.slice(0, 120));
          continue;
        }
        sawTokenMetric = true;

        const temporality =
          metric.sum?.aggregationTemporality ?? metric.histogram?.aggregationTemporality;
        if (temporality === CUMULATIVE) {
          // Summing cumulative counters would multiply the bill by the number
          // of exports. Refuse loudly instead of reporting a wrong number.
          errors.push(
            `${name}: cumulative temporality is not supported - set OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE=delta`,
          );
          continue;
        }

        const numberPoints = metric.sum?.dataPoints ?? metric.gauge?.dataPoints ?? [];
        const histogramPoints = metric.histogram?.dataPoints ?? [];

        const rows: { attrs: Map<string, string>; value: number; ts: Date }[] = [];
        for (const p of numberPoints) {
          rows.push({
            attrs: toMap(p?.attributes),
            value: pointValue(p),
            ts: pointTime(p?.timeUnixNano, now),
          });
        }
        for (const p of histogramPoints) {
          // Gemini CLI records tokens as a histogram; the bucket total lives
          // in `sum`, which is the only field that carries token volume.
          rows.push({
            attrs: toMap(p?.attributes),
            value: Number(p?.sum ?? 0),
            ts: pointTime(p?.timeUnixNano, now),
          });
        }

        for (const row of rows) {
          if (!Number.isFinite(row.value) || row.value <= 0) continue;

          const provider = normalizeProvider(name, row.attrs);
          const model = pickModel(row.attrs);
          const endUserId = pickEndUser(resource, row.attrs);
          const feature = pickFeature(resource, row.attrs);
          const sessionId = resource.get("session.id") ?? row.attrs.get("session.id");
          const type = row.attrs.get("type") ?? row.attrs.get("gen_ai.token.type") ?? "input";

          // One event per (export window, model, person, project): the token
          // `type` dimension is folded in, so a window becomes a single row
          // instead of four partial ones.
          const nanoKey = String(row.ts.getTime());
          const key = [nanoKey, provider, model, endUserId ?? "", feature ?? "", sessionId ?? ""].join(
            "|",
          );

          const bucket = buckets.get(key) ?? {
            ts: row.ts,
            provider,
            model,
            endUserId,
            feature,
            sessionId,
            inputTokens: 0,
            outputTokens: 0,
            cachedTokens: 0,
            cacheWriteTokens: 0,
          };
          addTokens(bucket, type, Math.round(row.value));
          buckets.set(key, bucket);
        }
      }
    }
  }

  if (!sawTokenMetric) {
    // Claude Code also exports session/commit/PR counters we have no use for.
    // Accepting the request without inventing spend is the honest answer.
    issues.push("no token usage metric in payload");
  }

  const events: KostLensEvent[] = [];
  for (const bucket of buckets.values()) {
    if (bucket.inputTokens === 0 && bucket.outputTokens === 0) continue;
    if (events.length >= MAX_EVENTS) {
      issues.push(`truncated at ${MAX_EVENTS} events`);
      break;
    }

    const tags: Record<string, string> = {};
    if (bucket.endUserId) tags.endUserId = bucket.endUserId.slice(0, 200);
    if (bucket.feature) tags.feature = bucket.feature.slice(0, 120);
    if (bucket.sessionId) tags.sessionId = bucket.sessionId.slice(0, 200);
    tags.source = "otlp";

    events.push({
      id: stableUuid(
        [
          bucket.sessionId ?? "",
          bucket.ts.getTime(),
          bucket.provider,
          bucket.model,
          bucket.endUserId ?? "",
          bucket.feature ?? "",
          bucket.inputTokens,
          bucket.outputTokens,
        ].join("|"),
      ),
      ts: bucket.ts,
      provider: bucket.provider,
      model: bucket.model.slice(0, 200),
      operation: "chat",
      inputTokens: bucket.inputTokens,
      outputTokens: bucket.outputTokens,
      cachedTokens: bucket.cachedTokens,
      cacheWriteTokens: bucket.cacheWriteTokens,
      // Claude Code's telemetry reports one cache-creation metric with no
      // lifetime on it, and Claude Code uses the five-minute default. Splitting
      // a number the exporter never split would be inventing precision.
      cacheWrite1hTokens: 0,
      reasoningTokens: 0,
      // OTLP never carries a billing tier; the exporters do not emit one.
      tier: "standard" as const,
      status: "ok",
      tags,
    });
  }

  return { events, issues, errors, unknownMetrics: [...unknown] };
}
