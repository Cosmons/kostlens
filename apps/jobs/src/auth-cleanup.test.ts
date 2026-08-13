import { beforeAll, describe, expect, it } from "vitest";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { schema, session, user, verification, type Db } from "@kostlens/db";
import { purgeExpiredAuthRows } from "./auth-cleanup.js";

const NOW = new Date("2026-07-15T12:00:00Z");
const DAY_MS = 24 * 60 * 60 * 1000;

let db: Db;

beforeAll(async () => {
  const pglite = drizzle(new PGlite(), { schema });
  const migrationsFolder = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../../packages/db/drizzle",
  );
  await migrate(pglite, { migrationsFolder });
  db = pglite as unknown as Db;
});

describe("purgeExpiredAuthRows", () => {
  it("deletes a session expired over a day ago, keeping the valid and the just-expired ones", async () => {
    await db.insert(user).values({ id: "u1", name: "Owner", email: "owner@example.com" });

    const cases = [
      // Alive: expires in 3 days.
      { id: "s_alive", expiresIn: 3 * DAY_MS, survives: true },
      // Expired 2 hours ago: inside the one-day grace period, it stays.
      { id: "s_recent", expiresIn: -2 * 60 * 60 * 1000, survives: true },
      // Expired 3 days ago: it goes.
      { id: "s_old", expiresIn: -3 * DAY_MS, survives: false },
    ];
    for (const s of cases) {
      await db.insert(session).values({
        id: s.id,
        token: `tok_${s.id}`,
        userId: "u1",
        expiresAt: new Date(NOW.getTime() + s.expiresIn),
      });
    }

    // A verification token gets no grace period: expired is expired.
    await db.insert(verification).values([
      { id: "v_alive", identifier: "owner@example.com", value: "a", expiresAt: new Date(NOW.getTime() + 3600_000) },
      { id: "v_expired", identifier: "owner@example.com", value: "b", expiresAt: new Date(NOW.getTime() - 60_000) },
    ]);

    const result = await purgeExpiredAuthRows(db, NOW);
    expect(result).toEqual({ sessions: 1, tokens: 1 });

    const remaining = await db.select({ id: session.id }).from(session);
    expect(remaining.map((r) => r.id).sort()).toEqual(["s_alive", "s_recent"]);

    const tokens = await db.select({ id: verification.id }).from(verification);
    expect(tokens.map((t) => t.id)).toEqual(["v_alive"]);
  });

  it("deletes nothing when everything is current", async () => {
    const result = await purgeExpiredAuthRows(db, NOW);
    expect(result).toEqual({ sessions: 0, tokens: 0 });
  });
});
