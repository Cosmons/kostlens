/**
 * Unified local dev server: auth + dashboard API + ingest, one process,
 * embedded Postgres (PGlite persisted to ./.data). Zero installs, zero cost.
 *
 *   yarn workspace @kostlens/api dev:local        → http://localhost:8788
 *   yarn workspace @kostlens/web dev              → http://localhost:5173 (proxies here)
 *
 * Also exposes two dev-only routes:
 *
 *   POST /dev/seed-demo/:projectId   fills a project with the prototype's mock
 *                                    month so the UI has something to show
 *                                    before the SDK is wired into a real app.
 *   POST /dev/plan/:organizationId   sets the plan, which is the only way to
 *                                    see a paid plan without Stripe, and the
 *                                    only way to check what Free BLOCKS (a
 *                                    second person, a second project, an older
 *                                    month) against the real screens.
 *
 * Neither ships: production runs src/server.ts, which does not know them.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { eq, or } from "drizzle-orm";
import {
  PostgresEventStore,
  alerts,
  apiKeys,
  budgets,
  events as eventsTable,
  orgPlans,
  projects,
  schema,
  seedPriceCatalog,
  usageDaily,
  userDaily,
  type Db,
} from "@kostlens/db";
import { isPlanId } from "@kostlens/shared";
import { createAuth } from "@kostlens/auth";
import { createApp as createIngestApp, PriceResolver, hashIngestKey } from "@kostlens/ingest";
import { createApp as createApiApp } from "./app.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const dataDir = path.join(root, ".data", "kostlens-dev");
fs.mkdirSync(dataDir, { recursive: true });
const pglite = new PGlite(dataDir.replaceAll("\\", "/"));
const dbi = drizzle(pglite, { schema });
await migrate(dbi, { migrationsFolder: path.join(root, "packages", "db", "drizzle") });
const db = dbi as unknown as Db;

const seeded = await seedPriceCatalog(db);

const auth = createAuth(db, {
  secret: "dev-only-secret-never-in-production",
  baseURL: "http://localhost:8788",
  trustedOrigins: ["http://localhost:5173"],
});

const api = createApiApp({
  db,
  auth,
  adminEmails: ["dev@kostlens.local"],
  connections: { masterKey: "dev-only-master-key" },
});
const ingest = createIngestApp({
  db,
  eventStore: new PostgresEventStore(db),
  priceResolver: new PriceResolver(db),
});

const app = new Hono();

// Dev-only plan override. Without it, only the free plan is visible from one side
// and nothing from the other: subscribing requires Stripe, and checking what the
// free plan BLOCKS requires being able to go back to it after having left.
app.post("/dev/plan/:organizationId", async (c) => {
  const { plan } = (await c.req.json().catch(() => ({}))) as { plan?: string };
  if (!plan || !isPlanId(plan)) return c.json({ error: "invalid_plan" }, 400);
  const organizationId = c.req.param("organizationId");
  await db
    .insert(orgPlans)
    .values({ organizationId, plan })
    .onConflictDoUpdate({ target: orgPlans.organizationId, set: { plan } });
  return c.json({ ok: true, organizationId, plan });
});

// Dev-only demo seed: mirrors the approved prototype's July data.
app.post("/dev/seed-demo/:projectId", async (c) => {
  // Accepts BOTH ids. The public API returns the public id and never the internal
  // uuid, so demanding the uuid made this route unreachable from outside without
  // opening the database, which is exactly what it exists to avoid.
  //
  // The uuid only enters the comparison when the string LOOKS like a uuid: `id` is a
  // uuid column, and Postgres tries to convert both sides before evaluating the OR,
  // so a public id there brings the whole query down with a conversion error instead
  // of simply not matching.
  const given = c.req.param("projectId");
  const looksUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(given);
  const [found] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(looksUuid ? or(eq(projects.publicId, given), eq(projects.id, given)) : eq(projects.publicId, given))
    .limit(1);
  if (!found) return c.json({ error: "project_not_found", given }, 404);
  const projectId = found.id;
  const month = new Date().toISOString().slice(0, 7);
  const today = new Date().getUTCDate();
  const day = (d: number) => `${month}-${String(d).padStart(2, "0")}`;

  // Idempotent: wipe previous demo rows for this project first.
  await db.delete(usageDaily).where(eq(usageDaily.projectId, projectId));
  await db.delete(userDaily).where(eq(userDaily.projectId, projectId));
  await db.delete(alerts).where(eq(alerts.projectId, projectId));
  await db.delete(eventsTable).where(eq(eventsTable.projectId, projectId));

  const providers = [
    { provider: "openai", model: "gpt-5.4", share: 0.42 },
    { provider: "anthropic", model: "claude-sonnet-5", share: 0.36 },
    { provider: "google", model: "gemini-3.5-flash", share: 0.22 },
  ];
  const features = ["whatsapp-ai", "summary", "search", ""];
  const spikeDay = Math.max(3, Math.min(12, today - 4));

  const usageRows = [];
  const userRows = [];
  for (let d = 1; d <= Math.min(today, 28); d += 1) {
    const base = 52 + Math.sin(d * 1.7) * 14 + (d % 7 === 0 ? 18 : 0);
    const total = d === spikeDay ? base * 3.4 : base;
    for (const p of providers) {
      const cost = total * p.share;
      usageRows.push({
        projectId,
        day: day(d),
        provider: p.provider,
        model: p.model,
        feature: features[d % features.length]!,
        events: Math.round(total * 90),
        errors: d === spikeDay ? 42 : Math.round(total * 0.35),
        inputTokens: Math.round(cost * 310_000),
        outputTokens: Math.round(cost * 46_000),
        cachedTokens: Math.round(cost * 60_000),
        costUsd: cost.toFixed(8),
      });
    }
    for (const [i, cus] of ["cus_acme", "cus_beta", "cus_nimbus", "cus_orion"].entries()) {
      userRows.push({
        projectId,
        day: day(d),
        endUserId: cus,
        events: Math.round(total * (14 - i * 3)),
        costUsd: ((total * (0.34 - i * 0.07)) * (cus === "cus_acme" && d > spikeDay ? 1.5 : 1)).toFixed(8),
      });
    }
  }
  await db.insert(usageDaily).values(usageRows);
  await db.insert(userDaily).values(userRows);

  const [key] = await db
    .insert(apiKeys)
    .values({ projectId, keyHash: hashIngestKey(`kl_demo_${randomUUID()}`), label: "demo" })
    .returning({ id: apiKeys.id });
  const eventRows = [];
  for (let i = 0; i < 40; i += 1) {
    const p = providers[i % providers.length]!;
    eventRows.push({
      id: randomUUID(),
      projectId,
      apiKeyId: key!.id,
      ts: new Date(Date.now() - i * 9 * 60 * 1000),
      provider: p.provider,
      model: p.model,
      operation: "chat",
      inputTokens: 900 + i * 37,
      outputTokens: 180 + i * 11,
      cachedTokens: i % 3 === 0 ? 240 : 0,
      reasoningTokens: 0,
      status: i % 11 === 0 ? "error" : "ok",
      errorCode: i % 11 === 0 ? "rate_limit" : null,
      costUsd: (0.004 + i * 0.0007).toFixed(8),
      priceUnknown: false,
      endUserId: ["cus_acme", "cus_beta", "cus_nimbus"][i % 3]!,
      feature: features[i % 3]!,
      tags: { feature: features[i % 3]!, endUserId: ["cus_acme", "cus_beta", "cus_nimbus"][i % 3]! },
    });
  }
  await db.insert(eventsTable).values(eventRows);

  await db
    .insert(budgets)
    .values({ projectId, monthlyLimitUsd: "2000.00" })
    .onConflictDoUpdate({ target: budgets.projectId, set: { monthlyLimitUsd: "2000.00" } });
  await db.insert(alerts).values([
    {
      projectId,
      kind: "anomaly",
      dedupeKey: `demo-anomaly:${day(spikeDay)}`,
      title: "Spend anomaly",
      body: `${day(spikeDay)}: 3.4× your 7-day average.`,
      sentAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
    },
    {
      projectId,
      kind: "budget_80",
      dedupeKey: `demo-budget:${month}`,
      title: "Budget check",
      body: "Demo data loaded against a $2,000.00 monthly budget.",
      sentAt: new Date(Date.now() - 26 * 60 * 60 * 1000),
    },
  ]);

  return c.json({ ok: true, days: Math.min(today, 28), spikeDay: day(spikeDay) });
});

app.route("/", ingest); // POST /v1/events
app.route("/", api); // everything else, incl. /api/auth/*

const port = Number(process.env.PORT ?? 8788);
serve({ fetch: app.fetch, port }, (info) => {
  console.log(`\nKostLens dev (auth + api + ingest) on http://localhost:${info.port}`);
  console.log(`  prices: ${seeded.inserted} new, ${seeded.skipped} existing`);
  console.log(`  data:   ./.data/kostlens-dev`);
  console.log(`  web:    run \`yarn workspace @kostlens/web dev\` and open http://localhost:5173\n`);
});
