import "dotenv/config";
import { serve } from "@hono/node-server";
import { createDb, PostgresEventStore } from "@kostlens/db";
import { createApp } from "./app.js";
import { PriceResolver } from "./price-resolver.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}

const db = createDb(databaseUrl);
const app = createApp({
  db,
  eventStore: new PostgresEventStore(db),
  priceResolver: new PriceResolver(db),
});

const port = Number(process.env.PORT ?? 8787);
serve({ fetch: app.fetch, port }, (info) => {
  console.log(`kostlens ingest listening on :${info.port}`);
});
