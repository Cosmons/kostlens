import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import {
  PostgresEventStore,
  apiKeys,
  events as eventsTable,
  modelPrices,
  projects,
  schema,
  usageDaily,
  userDaily,
  type Db,
} from "@kostlens/db";
import { createApp } from "./app.js";
import { PriceResolver } from "./price-resolver.js";
import { hashIngestKey } from "./auth.js";

const INGEST_KEY = "kl_test_0123456789";
const DAY = "2026-07-15";

let db: Db;
let app: ReturnType<typeof createApp>;
let projectId: string;

function postEvents(events: unknown[], key = INGEST_KEY) {
  return app.request("/v1/events", {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({ events }),
  });
}

function makeEvent(overrides: Record<string, unknown> = {}) {
  return {
    id: randomUUID(),
    ts: `${DAY}T12:00:00.000Z`,
    provider: "openai",
    model: "gpt-test",
    inputTokens: 1_000_000,
    outputTokens: 1_000_000,
    cachedTokens: 0,
    ...overrides,
  };
}

beforeAll(async () => {
  const client = new PGlite();
  const pglite = drizzle(client, { schema });
  const migrationsFolder = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../../packages/db/drizzle",
  );
  await migrate(pglite, { migrationsFolder });
  db = pglite as unknown as Db;

  const [project] = await db
    .insert(projects)
    .values({ name: "test-project" })
    .returning({ id: projects.id });
  projectId = project!.id;

  await db.insert(apiKeys).values({
    projectId,
    keyHash: hashIngestKey(INGEST_KEY),
    label: "test",
  });

  // $3/M input, $15/M output, $0.30/M cached, matching the pricing unit tests.
  await db.insert(modelPrices).values({
    provider: "openai",
    model: "gpt-test",
    inputPerMTok: "3",
    outputPerMTok: "15",
    cachedInputPerMTok: "0.3",
    effectiveFrom: new Date("2026-01-01T00:00:00Z"),
  });

  app = createApp({
    db,
    eventStore: new PostgresEventStore(db),
    priceResolver: new PriceResolver(db),
  });
});

describe("POST /v1/events", () => {
  it("rejects requests without a key", async () => {
    const res = await app.request("/v1/events", { method: "POST" });
    expect(res.status).toBe(401);
  });

  it("rejects an invalid key", async () => {
    const res = await postEvents([makeEvent()], "kl_wrong");
    expect(res.status).toBe(401);
  });

  it("rejects an invalid payload", async () => {
    const res = await postEvents([{ nope: true }]);
    expect(res.status).toBe(400);
  });

  it("ingests a batch, prices it and updates rollups", async () => {
    const plain = makeEvent(); // $18.00
    const tagged = makeEvent({
      inputTokens: 1_000_000,
      outputTokens: 0,
      cachedTokens: 400_000,
      status: "error",
      errorCode: "rate_limit",
      tags: { feature: "summary", endUserId: "cus_1" },
    }); // $1.92

    const res = await postEvents([plain, tagged]);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ inserted: 2, duplicates: 0, priceUnknown: 0, clamped: 0 });

    const stored = await db.select().from(eventsTable);
    expect(stored).toHaveLength(2);
    const costs = stored.map((e) => Number(e.costUsd)).sort((a, b) => a - b);
    expect(costs).toEqual([1.92, 18]);

    const rollups = await db.select().from(usageDaily);
    expect(rollups).toHaveLength(2); // feature "" and feature "summary"
    const total = rollups.reduce((sum, r) => sum + Number(r.costUsd), 0);
    expect(total).toBeCloseTo(19.92, 8);
    expect(rollups.reduce((sum, r) => sum + r.errors, 0)).toBe(1);

    const perUser = await db.select().from(userDaily);
    expect(perUser).toHaveLength(1);
    expect(perUser[0]!.endUserId).toBe("cus_1");
    expect(Number(perUser[0]!.costUsd)).toBeCloseTo(1.92, 8);

    // Idempotency: the exact same batch again must change nothing.
    const retry = await postEvents([plain, tagged]);
    expect(await retry.json()).toEqual({ inserted: 0, duplicates: 2, priceUnknown: 0, clamped: 0 });

    const rollupsAfter = await db.select().from(usageDaily);
    const totalAfter = rollupsAfter.reduce((sum, r) => sum + Number(r.costUsd), 0);
    expect(totalAfter).toBeCloseTo(19.92, 8);
  });

  it("prices the whole call at long-context rates above the threshold", async () => {
    // $2/$12 base, $4/$18 above 200k input tokens (gemini-3.1-pro shape).
    await db.insert(modelPrices).values({
      provider: "google",
      model: "gemini-tier-test",
      inputPerMTok: "2",
      outputPerMTok: "12",
      longContextThreshold: 200_000,
      longInputPerMTok: "4",
      longOutputPerMTok: "18",
      effectiveFrom: new Date("2026-01-01T00:00:00Z"),
    });

    const short = makeEvent({
      provider: "google",
      model: "gemini-tier-test",
      inputTokens: 100_000,
      outputTokens: 50_000,
    }); // 0.1M×$2 + 0.05M×$12 = $0.80
    const long = makeEvent({
      provider: "google",
      model: "gemini-tier-test",
      inputTokens: 250_000,
      outputTokens: 100_000,
    }); // 0.25M×$4 + 0.1M×$18 = $2.80 - long rates on the WHOLE call

    const res = await postEvents([short, long]);
    expect(await res.json()).toEqual({ inserted: 2, duplicates: 0, priceUnknown: 0, clamped: 0 });

    const stored = await db
      .select()
      .from(eventsTable)
      .then((rows) => rows.filter((r) => r.model === "gemini-tier-test"));
    const costs = stored.map((e) => Number(e.costUsd)).sort((a, b) => a - b);
    expect(costs).toEqual([0.8, 2.8]);
  });

  it("stores events for unknown models with priceUnknown instead of dropping them", async () => {
    const res = await postEvents([makeEvent({ model: "brand-new-model" })]);
    expect(await res.json()).toEqual({ inserted: 1, duplicates: 0, priceUnknown: 1, clamped: 0 });

    const flagged = await db
      .select()
      .from(eventsTable)
      .then((rows) => rows.filter((r) => r.priceUnknown));
    expect(flagged).toHaveLength(1);
    expect(Number(flagged[0]!.costUsd)).toBe(0);
  });
});
