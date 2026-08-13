import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { and, desc, eq, gte, lt, lte, sql } from "drizzle-orm";
import { deployMarkerSchema, ingestBatchSchema, calculateCostUsd } from "@kostlens/shared";
import {
  deploys,
  events,
  unknownMetrics,
  usageDaily,
  userDaily,
  type Db,
  type EventStore,
  type PricedEvent,
} from "@kostlens/db";
import { authenticateIngestKey } from "./auth.js";
import { applyTsWindow } from "./event-window.js";
import { parseOtlpMetrics } from "./otlp.js";
import { PriceResolver } from "./price-resolver.js";
import { QuotaChecker } from "./quota.js";
import { RateLimiter } from "./rate-limit.js";

export interface AppDeps {
  db: Db;
  eventStore: EventStore;
  priceResolver: PriceResolver;
  quotaChecker?: QuotaChecker;
  rateLimiter?: RateLimiter;
}

/**
 * The ingestion API. Kept as a factory so tests inject a PGlite-backed Db.
 * This service must stay boring and independent: it is the one process that
 * can never go down while the dashboard evolves.
 */
/**
 * Cap on how many unknown metric names we keep. The name comes from the
 * customer, and everything that comes from outside needs a limit. In real life
 * there are one or two (the day a vendor renames something); 200 is already a
 * sign someone is pushing junk, and past that, keeping more says nothing new.
 */
const MAX_UNKNOWN_METRICS = 200;

export function createApp({ db, eventStore, priceResolver, quotaChecker, rateLimiter }: AppDeps) {
  const app = new Hono();
  const quota = quotaChecker ?? new QuotaChecker(db);
  const limiter = rateLimiter ?? new RateLimiter();

  // Body cap at the origin (defence in depth, on top of Caddy's 2MB): without
  // it, c.req.json() buffers an unlimited body if someone talks straight to
  // :8787 with no proxy in front.
  app.use(
    bodyLimit({
      maxSize: 2 * 1024 * 1024,
      onError: (c) => c.json({ error: "payload_too_large" }, 413),
    }),
  );

  app.get("/health", (c) => c.json({ ok: true }));

  app.post("/v1/events", async (c) => {
    const authHeader = c.req.header("authorization") ?? "";
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice("Bearer ".length) : "";
    if (!token) return c.json({ error: "missing_api_key" }, 401);

    const auth = await authenticateIngestKey(db, token);
    if (!auth) return c.json({ error: "invalid_api_key" }, 401);

    // 429 = transient for the SDK: requeued and retried later, no data loss.
    if (!limiter.allow(auth.apiKeyId)) return c.json({ error: "rate_limited" }, 429);

    const verdict = await quota.check(auth.projectId);
    if (verdict && !verdict.allowed) {
      // 402 = poison batch for the SDK: dropped + surfaced, never retried.
      return c.json(
        {
          error: "quota_exceeded",
          // A disk guard, not a plan cap: subscribing to Pro may not even fix
          // it. Whoever lands here is in a regime that deserves a conversation.
          plan: verdict.plan,
          maxMonthlyEvents: verdict.maxMonthlyEvents,
          eventsThisMonth: verdict.eventsThisMonth,
        },
        402,
      );
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "invalid_json" }, 400);
    }

    const parsed = ingestBatchSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: "invalid_payload", issues: parsed.error.issues }, 400);
    }

    // Client clocks are not trusted: see event-window.ts for the policy.
    const window = applyTsWindow(parsed.data.events);
    if (window.issues.length > 0) {
      return c.json({ error: "ts_out_of_range", issues: window.issues }, 400);
    }

    const priced: PricedEvent[] = [];
    let priceUnknownCount = 0;

    for (const event of window.events) {
      const rates = await priceResolver.resolve(
        auth.projectId,
        event.provider,
        event.model,
        event.ts,
      );
      if (rates) {
        priced.push({ ...event, costUsd: calculateCostUsd(event, rates), priceUnknown: false });
      } else {
        priceUnknownCount += 1;
        priced.push({ ...event, costUsd: 0, priceUnknown: true });
      }
    }

    const result = await eventStore.insertBatch(auth.projectId, auth.apiKeyId, priced);
    // Bump the cached quota so a burst inside the cache window can't overshoot.
    quota.recordInserted(auth.projectId, result.inserted);

    return c.json(
      {
        inserted: result.inserted,
        duplicates: result.duplicates,
        priceUnknown: priceUnknownCount,
        clamped: window.clamped,
      },
      200,
    );
  });

  /**
   * OTLP metrics (OpenTelemetry, HTTP/JSON): how AI coding tools report.
   *
   * Claude Code and Gemini CLI bill by seat, so there is no per-call response
   * for the SDK to wrap; what they do emit is OpenTelemetry. The path is the
   * OTLP default (`/v1/metrics`), so the customer only sets env vars:
   *
   *   OTEL_EXPORTER_OTLP_ENDPOINT=https://ingest.kostlens.com
   *   OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer kl_live_..."
   *
   * Same key, same quota, same pricing and same rollups as /v1/events. This
   * is a new SOURCE, not a second pipeline.
   */
  app.post("/v1/metrics", async (c) => {
    const authHeader = c.req.header("authorization") ?? "";
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice("Bearer ".length) : "";
    if (!token) return c.json({ error: "missing_api_key" }, 401);

    const auth = await authenticateIngestKey(db, token);
    if (!auth) return c.json({ error: "invalid_api_key" }, 401);

    if (!limiter.allow(auth.apiKeyId)) return c.json({ error: "rate_limited" }, 429);

    const verdict = await quota.check(auth.projectId);
    if (verdict && !verdict.allowed) {
      return c.json(
        {
          error: "quota_exceeded",
          // A disk guard, not a plan cap: subscribing to Pro may not even fix
          // it. Whoever lands here is in a regime that deserves a conversation.
          plan: verdict.plan,
          maxMonthlyEvents: verdict.maxMonthlyEvents,
          eventsThisMonth: verdict.eventsThisMonth,
        },
        402,
      );
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "invalid_json" }, 400);
    }

    const parsed = parseOtlpMetrics(body);
    // The only way to find out a vendor renamed the metric BEFORE the customer
    // complains their dashboard went to zero. It does not change the response:
    // it is a trace for whoever operates the service, somewhere
    // `journalctl -u kostlens-ingest | grep` finds it. If it shows up, it is the
    // day to add the new name to TOKEN_METRICS.
    if (parsed.unknownMetrics.length > 0) {
      console.warn(
        `otlp: unrecognized token metric(s) - ${parsed.unknownMetrics.join(", ")} (project ${auth.projectId})`,
      );
      // Recorded so the jobs pass can send the email. The warning does NOT go
      // out from here: ingest has no email credential (checked), so sending from
      // this process would be writing code that never sends anything, and ingest
      // is the service that must not get slow or fall over because of an alert.
      //
      // Failing here must never refuse the batch: the customer sent valid data,
      // and losing it in order to record a warning would invert the priority.
      try {
        // THE CAP. The name comes from the customer's payload: anyone with a
        // valid key can send endless unique names, and with no limit each one
        // becomes a permanent row AND an email. That would be a table that grows
        // forever and a storm of warnings which, worse, would train anyone to
        // ignore the next real one.
        //
        // The same discipline PriceResolver and RateLimiter already apply to
        // input from a key. Once full we stop recording: with 200 unknown names
        // the signal has been given with room to spare, and what is missing is
        // someone looking, not more rows.
        const [{ n }] = (await db
          .select({ n: sql<number>`count(*)::int` })
          .from(unknownMetrics)) as [{ n: number }];
        if (n < MAX_UNKNOWN_METRICS) {
          await db
            .insert(unknownMetrics)
            .values(parsed.unknownMetrics.map((name) => ({ name })))
            .onConflictDoUpdate({
              target: unknownMetrics.name,
              set: { lastSeenAt: sql`now()`, hits: sql`${unknownMetrics.hits} + 1` },
            });
        }
      } catch (error) {
        console.error("otlp: could not record unknown metric", error);
      }
    }
    if (parsed.errors.length > 0) {
      return c.json({ error: "invalid_payload", issues: parsed.errors }, 400);
    }
    if (parsed.events.length === 0) {
      // Nothing billable in this export (session/commit counters only). A 200
      // keeps the exporter from retrying a payload that will never change.
      return c.json({ partialSuccess: {} }, 200);
    }

    // Same clock policy as /v1/events, but non-fatal here: an exporter retries
    // a 4xx forever, so skew is clamped and reported instead of rejected.
    const window = applyTsWindow(parsed.events);

    const priced: PricedEvent[] = [];
    for (const event of window.events) {
      const rates = await priceResolver.resolve(
        auth.projectId,
        event.provider,
        event.model,
        event.ts,
      );
      priced.push(
        rates
          ? { ...event, costUsd: calculateCostUsd(event, rates), priceUnknown: false }
          : { ...event, costUsd: 0, priceUnknown: true },
      );
    }

    const result = await eventStore.insertBatch(auth.projectId, auth.apiKeyId, priced);
    quota.recordInserted(auth.projectId, result.inserted);

    return c.json({ partialSuccess: {} }, 200);
  });

  /**
   * Deploy marker from CI/CD, on the same ingest key as events, so a one-line
   * `curl` in any pipeline annotates the Overview chart with the release.
   */
  app.post("/v1/deploys", async (c) => {
    const authHeader = c.req.header("authorization") ?? "";
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice("Bearer ".length) : "";
    if (!token) return c.json({ error: "missing_api_key" }, 401);

    const auth = await authenticateIngestKey(db, token);
    if (!auth) return c.json({ error: "invalid_api_key" }, 401);

    if (!limiter.allow(auth.apiKeyId)) return c.json({ error: "rate_limited" }, 429);

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "invalid_json" }, 400);
    }

    const parsed = deployMarkerSchema.safeParse(body ?? {});
    if (!parsed.success) {
      return c.json({ error: "invalid_payload", issues: parsed.error.issues }, 400);
    }

    const [row] = await db
      .insert(deploys)
      .values({
        projectId: auth.projectId,
        ts: parsed.data.ts ?? new Date(),
        sha: parsed.data.sha ?? "",
        label: parsed.data.label ?? "",
      })
      .returning({ id: deploys.id, ts: deploys.ts });

    return c.json({ deploy: row }, 201);
  });

  /**
   * Key-authenticated usage summary. Powers the CI cost check
   * (@kostlens/ci). Reads the events table directly so short windows
   * (hours) are exact, and returns the previous window as baseline.
   */
  app.get("/v1/usage", async (c) => {
    const authHeader = c.req.header("authorization") ?? "";
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice("Bearer ".length) : "";
    if (!token) return c.json({ error: "missing_api_key" }, 401);

    const auth = await authenticateIngestKey(db, token);
    if (!auth) return c.json({ error: "invalid_api_key" }, 401);

    if (!limiter.allow(auth.apiKeyId)) return c.json({ error: "rate_limited" }, 429);

    const hours = Number(c.req.query("hours") ?? 24);
    if (!Number.isFinite(hours) || hours < 1 || hours > 720) {
      return c.json({ error: "invalid_hours" }, 400);
    }
    const feature = c.req.query("feature");

    const now = Date.now();
    const since = new Date(now - hours * 3_600_000);
    const prevSince = new Date(now - 2 * hours * 3_600_000);

    const windowTotals = async (fromTs: Date, toTs?: Date) => {
      const filters = [eq(events.projectId, auth.projectId), gte(events.ts, fromTs)];
      if (toTs) filters.push(lt(events.ts, toTs));
      if (feature) filters.push(eq(events.feature, feature));
      const [row] = await db
        .select({
          costUsd: sql<string>`coalesce(sum(${events.costUsd}), 0)`,
          events: sql<string>`count(*)`,
        })
        .from(events)
        .where(and(...filters));
      return { costUsd: Number(row?.costUsd ?? 0), events: Number(row?.events ?? 0) };
    };

    const [current, baseline] = await Promise.all([
      windowTotals(since),
      windowTotals(prevSince, since),
    ]);

    return c.json({ windowHours: hours, feature: feature ?? null, ...current, baseline });
  });

  /**
   * Key-authenticated breakdown over the daily rollups. Powers the MCP
   * server ("ask your costs from inside Claude") without a browser session.
   */
  app.get("/v1/usage/breakdown", async (c) => {
    const authHeader = c.req.header("authorization") ?? "";
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice("Bearer ".length) : "";
    if (!token) return c.json({ error: "missing_api_key" }, 401);
    const auth = await authenticateIngestKey(db, token);
    if (!auth) return c.json({ error: "invalid_api_key" }, 401);
    if (!limiter.allow(auth.apiKeyId)) return c.json({ error: "rate_limited" }, 429);

    const by = c.req.query("by") ?? "model";
    const dimensions = {
      model: usageDaily.model,
      provider: usageDaily.provider,
      feature: usageDaily.feature,
      day: usageDaily.day,
    } as const;
    const dimension = dimensions[by as keyof typeof dimensions];
    if (!dimension) return c.json({ error: "invalid_dimension" }, 400);

    const filters = [eq(usageDaily.projectId, auth.projectId)];
    const from = c.req.query("from");
    const to = c.req.query("to");
    if (from) filters.push(gte(usageDaily.day, from));
    if (to) filters.push(lte(usageDaily.day, to));

    const rows = await db
      .select({
        key: dimension,
        costUsd: sql<string>`sum(${usageDaily.costUsd})`,
        events: sql<string>`sum(${usageDaily.events})`,
      })
      .from(usageDaily)
      .where(and(...filters))
      .groupBy(dimension)
      .orderBy(desc(sql`sum(${usageDaily.costUsd})`))
      .limit(100);

    return c.json({
      by,
      rows: rows.map((r) => ({
        key: r.key === "" ? null : r.key,
        costUsd: Number(r.costUsd),
        events: Number(r.events),
      })),
    });
  });

  /** Key-authenticated cost-per-customer, same consumer as above. */
  app.get("/v1/usage/customers", async (c) => {
    const authHeader = c.req.header("authorization") ?? "";
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice("Bearer ".length) : "";
    if (!token) return c.json({ error: "missing_api_key" }, 401);
    const auth = await authenticateIngestKey(db, token);
    if (!auth) return c.json({ error: "invalid_api_key" }, 401);
    if (!limiter.allow(auth.apiKeyId)) return c.json({ error: "rate_limited" }, 429);

    const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 20), 1), 100);
    if (!Number.isFinite(limit)) return c.json({ error: "invalid_limit" }, 400);

    const filters = [eq(userDaily.projectId, auth.projectId)];
    const from = c.req.query("from");
    const to = c.req.query("to");
    if (from) filters.push(gte(userDaily.day, from));
    if (to) filters.push(lte(userDaily.day, to));

    const rows = await db
      .select({
        endUserId: userDaily.endUserId,
        costUsd: sql<string>`sum(${userDaily.costUsd})`,
        events: sql<string>`sum(${userDaily.events})`,
      })
      .from(userDaily)
      .where(and(...filters))
      .groupBy(userDaily.endUserId)
      .orderBy(desc(sql`sum(${userDaily.costUsd})`))
      .limit(limit);

    return c.json({
      users: rows.map((r) => ({
        endUserId: r.endUserId,
        costUsd: Number(r.costUsd),
        events: Number(r.events),
      })),
    });
  });

  return app;
}
