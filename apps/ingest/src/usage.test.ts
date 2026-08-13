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
  projects,
  schema,
  usageDaily,
  userDaily,
  type Db,
} from "@kostlens/db";
import { createApp } from "./app.js";
import { PriceResolver } from "./price-resolver.js";
import { hashIngestKey } from "./auth.js";

const INGEST_KEY = "kl_test_usage_key";

let db: Db;
let app: ReturnType<typeof createApp>;
let projectId: string;

function getUsage(query = "", key = INGEST_KEY) {
  return app.request(`/v1/usage${query}`, {
    headers: { authorization: `Bearer ${key}` },
  });
}

beforeAll(async () => {
  const pglite = drizzle(new PGlite(), { schema });
  const migrationsFolder = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../../packages/db/drizzle",
  );
  await migrate(pglite, { migrationsFolder });
  db = pglite as unknown as Db;

  const [project] = await db
    .insert(projects)
    .values({ name: "usage-project" })
    .returning({ id: projects.id });
  projectId = project!.id;

  const [key] = await db
    .insert(apiKeys)
    .values({ projectId, keyHash: hashIngestKey(INGEST_KEY), label: "ci" })
    .returning({ id: apiKeys.id });

  const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000);
  const base = {
    projectId,
    apiKeyId: key!.id,
    provider: "openai",
    model: "gpt-test",
    operation: "chat",
    inputTokens: 100,
    outputTokens: 50,
    cachedTokens: 0,
    reasoningTokens: 0,
    status: "ok",
    priceUnknown: false,
    tags: {},
  };
  await db.insert(eventsTable).values([
    // Current 24h window: $1.50 total, one event tagged "chat".
    { ...base, id: randomUUID(), ts: hoursAgo(1), costUsd: "1.00000000", feature: "chat" },
    { ...base, id: randomUUID(), ts: hoursAgo(2), costUsd: "0.50000000" },
    // Previous 24h window (baseline): $10.
    { ...base, id: randomUUID(), ts: hoursAgo(30), costUsd: "10.00000000" },
    // Outside both windows: must never be counted.
    { ...base, id: randomUUID(), ts: hoursAgo(80), costUsd: "99.00000000" },
  ]);

  // Rollups for the key-authenticated read endpoints (MCP consumers).
  await db.insert(usageDaily).values([
    {
      projectId,
      day: "2026-07-10",
      provider: "openai",
      model: "gpt-test",
      feature: "chat",
      events: 100,
      errors: 0,
      inputTokens: 1_000_000,
      outputTokens: 100_000,
      cachedTokens: 0,
      costUsd: "12.00000000",
    },
    {
      projectId,
      day: "2026-07-11",
      provider: "google",
      model: "gemini-test",
      feature: "",
      events: 50,
      errors: 1,
      inputTokens: 500_000,
      outputTokens: 50_000,
      cachedTokens: 0,
      costUsd: "3.00000000",
    },
  ]);
  await db.insert(userDaily).values([
    { projectId, day: "2026-07-10", endUserId: "cus_big", events: 80, costUsd: "10.00000000" },
    { projectId, day: "2026-07-11", endUserId: "cus_small", events: 20, costUsd: "1.00000000" },
  ]);

  app = createApp({
    db,
    eventStore: new PostgresEventStore(db),
    priceResolver: new PriceResolver(db),
  });
});

describe("GET /v1/usage", () => {
  it("rejects a missing or invalid key", async () => {
    const missing = await app.request("/v1/usage");
    expect(missing.status).toBe(401);
    const wrong = await getUsage("", "kl_wrong");
    expect(wrong.status).toBe(401);
  });

  it("rejects an out-of-range window", async () => {
    expect((await getUsage("?hours=0")).status).toBe(400);
    expect((await getUsage("?hours=9999")).status).toBe(400);
    expect((await getUsage("?hours=abc")).status).toBe(400);
  });

  it("sums the current window and the previous one as baseline", async () => {
    const res = await getUsage();
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      windowHours: number;
      feature: string | null;
      costUsd: number;
      events: number;
      baseline: { costUsd: number; events: number };
    };
    expect(body.windowHours).toBe(24);
    expect(body.costUsd).toBeCloseTo(1.5, 8);
    expect(body.events).toBe(2);
    expect(body.baseline.costUsd).toBeCloseTo(10, 8);
    expect(body.baseline.events).toBe(1);
  });

  it("filters by feature tag", async () => {
    const res = await getUsage("?feature=chat");
    const body = (await res.json()) as { costUsd: number; events: number };
    expect(body.costUsd).toBeCloseTo(1, 8);
    expect(body.events).toBe(1);
  });
});

describe("GET /v1/usage/breakdown (key-authenticated)", () => {
  it("requires a valid key", async () => {
    const res = await app.request("/v1/usage/breakdown");
    expect(res.status).toBe(401);
  });

  it("groups rollups by the requested dimension", async () => {
    const res = await app.request("/v1/usage/breakdown?by=provider", {
      headers: { authorization: `Bearer ${INGEST_KEY}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { rows: { key: string; costUsd: number }[] };
    expect(body.rows).toEqual([
      { key: "openai", costUsd: 12, events: 100 },
      { key: "google", costUsd: 3, events: 50 },
    ]);
  });

  it("rejects an unknown dimension and respects the period", async () => {
    const bad = await app.request("/v1/usage/breakdown?by=color", {
      headers: { authorization: `Bearer ${INGEST_KEY}` },
    });
    expect(bad.status).toBe(400);

    const res = await app.request("/v1/usage/breakdown?by=day&from=2026-07-11", {
      headers: { authorization: `Bearer ${INGEST_KEY}` },
    });
    const body = (await res.json()) as { rows: { key: string }[] };
    expect(body.rows.map((r) => r.key)).toEqual(["2026-07-11"]);
  });
});

describe("GET /v1/usage/customers (key-authenticated)", () => {
  it("ranks customers by cost with a limit", async () => {
    const res = await app.request("/v1/usage/customers?limit=1", {
      headers: { authorization: `Bearer ${INGEST_KEY}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { users: { endUserId: string; costUsd: number }[] };
    expect(body.users).toEqual([{ endUserId: "cus_big", costUsd: 10, events: 80 }]);
  });
});
