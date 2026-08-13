import { drizzle } from "drizzle-orm/node-postgres";
import type { PgDatabase } from "drizzle-orm/pg-core";
import pg from "pg";
import * as schema from "./all-schema.js";

/**
 * Structural type instead of the node-postgres concrete type so the same
 * EventStore code runs against real Postgres (prod) and PGlite (tests).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Db = PgDatabase<any, typeof schema>;

export function createDb(databaseUrl: string): Db {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 10 });
  return drizzle(pool, { schema });
}
