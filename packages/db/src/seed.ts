/**
 * Production seed of the price catalog: idempotent, run at deploy time:
 *   DATABASE_URL=... yarn workspace @kostlens/db db:seed
 */
import { createDb } from "./client.js";
import { seedPriceCatalog } from "./catalog.js";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}

const db = createDb(url);
const { inserted, skipped } = await seedPriceCatalog(db);
console.log(`price catalog: ${inserted} inserted, ${skipped} already present`);
process.exit(0);
