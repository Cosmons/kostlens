/**
 * Local dev server: full ingest API backed by PGlite (embedded Postgres,
 * persisted to ./.data). Zero installs, zero services, zero cost: real
 * Postgres arrives only at deploy time, behind the same EventStore.
 *
 *   yarn workspace @kostlens/ingest dev:local
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { eq } from "drizzle-orm";
import {
  PostgresEventStore,
  apiKeys,
  projects,
  schema,
  seedPriceCatalog,
  type Db,
} from "@kostlens/db";
import { createHash } from "node:crypto";
import { createApp } from "./app.js";
import { PriceResolver } from "./price-resolver.js";

const DEV_KEY = "kl_dev_local_key";
const DEV_PROJECT = "local-dev";

// Prices come from the versioned catalog in @kostlens/db (sources included).

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const dataDir = path.join(root, ".data", "kostlens-dev");
fs.mkdirSync(dataDir, { recursive: true });
// PGlite expects forward slashes even on Windows.
const client = new PGlite(dataDir.replaceAll("\\", "/"));
const pglite = drizzle(client, { schema });
await migrate(pglite, { migrationsFolder: path.join(root, "packages", "db", "drizzle") });
const db = pglite as unknown as Db;

// Idempotent seed: safe to restart as many times as you want.
let [project] = await db.select().from(projects).where(eq(projects.name, DEV_PROJECT));
if (!project) {
  [project] = await db.insert(projects).values({ name: DEV_PROJECT }).returning();
}
const keyHash = createHash("sha256").update(DEV_KEY, "utf8").digest("hex");
const [existingKey] = await db.select().from(apiKeys).where(eq(apiKeys.keyHash, keyHash));
if (!existingKey) {
  await db.insert(apiKeys).values({ projectId: project!.id, keyHash, label: "dev" });
}
const seeded = await seedPriceCatalog(db);

const app = createApp({
  db,
  eventStore: new PostgresEventStore(db),
  priceResolver: new PriceResolver(db),
});

const port = Number(process.env.PORT ?? 8787);
serve({ fetch: app.fetch, port }, (info) => {
  console.log(`\nKostLens dev ingest on http://localhost:${info.port}`);
  console.log(`  project:    ${DEV_PROJECT}`);
  console.log(`  ingest key: ${DEV_KEY}`);
  console.log(`  data dir:   ./.data/kostlens-dev`);
  console.log(
    `  prices:     catalog seeded (${seeded.inserted} new, ${seeded.skipped} existing) - sources in packages/db/src/catalog.ts\n`,
  );
});
