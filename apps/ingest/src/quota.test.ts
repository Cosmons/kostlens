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
  orgPlans,
  projects,
  schema,
  usageDaily,
  type Db,
} from "@kostlens/db";
import { PLANS } from "@kostlens/shared";
import { createApp } from "./app.js";
import { PriceResolver } from "./price-resolver.js";
import { hashIngestKey } from "./auth.js";

const FREE_KEY = "kl_quota_free";
const DEV_KEY = "kl_quota_devless";
const BUSY_KEY = "kl_quota_busy";
const RICH_KEY = "kl_quota_rich";


let db: Db;
let app: ReturnType<typeof createApp>;

function makeEvent() {
  return {
    id: randomUUID(),
    ts: new Date().toISOString(),
    provider: "openai",
    model: "gpt-any",
    inputTokens: 10,
    outputTokens: 5,
    cachedTokens: 0,
  };
}

function post(key: string) {
  return app.request("/v1/events", {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({ events: [makeEvent()] }),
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

  // Free-plan org whose rollups already sit exactly at the plan's spend cap.
  const [freeProject] = await db
    .insert(projects)
    .values({ name: "free-app", organizationId: "org_free" })
    .returning({ id: projects.id });
  await db.insert(orgPlans).values({ organizationId: "org_free", plan: "free" });
  await db.insert(apiKeys).values({
    projectId: freeProject!.id,
    keyHash: hashIngestKey(FREE_KEY),
    label: "t",
  });
  await db.insert(usageDaily).values({
    projectId: freeProject!.id,
    day: new Date().toISOString().slice(0, 10),
    provider: "openai",
    model: "gpt-any",
    feature: "",
    // Exactly at the row cap, read from PLANS so the test does not age along
    // with the number.
    events: PLANS.free.maxMonthlyEvents,
    errors: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    // Trivial spend on purpose: only the ROW guard may block here.
    costUsd: "1.00000000",
  });

  // Org-less project (local dev): never limited.
  const [devProject] = await db
    .insert(projects)
    .values({ name: "devless" })
    .returning({ id: projects.id });
  await db.insert(apiKeys).values({
    projectId: devProject!.id,
    keyHash: hashIngestKey(DEV_KEY),
    label: "t",
  });

  app = createApp({
    db,
    eventStore: new PostgresEventStore(db),
    priceResolver: new PriceResolver(db),
  });
});

describe("volume guard", () => {
  it("blocks once the account passes the plan's row ceiling", async () => {
    const res = await post(FREE_KEY);
    expect(res.status).toBe(402);
    expect(await res.json()).toMatchObject({
      error: "quota_exceeded",
      plan: "free",
      maxMonthlyEvents: PLANS.free.maxMonthlyEvents,
      eventsThisMonth: PLANS.free.maxMonthlyEvents,
    });
  });

  it("never limits org-less projects (local dev)", async () => {
    const res = await post(DEV_KEY);
    expect(res.status).toBe(200);
  });

  it("ignores spend: plans separate by capacity, never by money", async () => {
    // Charging by spend was tried and rejected (see PLANS): revenue would fall
    // exactly when the product delivered more value, and in a subscription tool
    // the tracked value is not even what the person pays out. Here a free
    // account with enormous spend and few rows has to get through.
    const [rich] = await db
      .insert(projects)
      .values({ name: "rich-app", organizationId: "org_rich" })
      .returning({ id: projects.id });
    await db.insert(orgPlans).values({ organizationId: "org_rich", plan: "free" });
    await db.insert(apiKeys).values({
      projectId: rich!.id,
      keyHash: hashIngestKey(RICH_KEY),
      label: "t",
    });
    await db.insert(usageDaily).values({
      projectId: rich!.id,
      day: new Date().toISOString().slice(0, 10),
      provider: "anthropic",
      model: "claude-any",
      feature: "",
      events: 500,
      errors: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      costUsd: "250000.00000000",
    });

    const res = await post(RICH_KEY);
    expect(res.status).toBe(200);
  });
});
