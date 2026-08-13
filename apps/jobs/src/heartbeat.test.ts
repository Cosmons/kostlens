import { beforeEach, describe, expect, it } from "vitest";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { eq } from "drizzle-orm";
import { jobRuns, schema, type Db } from "@kostlens/db";
import { recordJobRun } from "./heartbeat.js";

let db: Db;

beforeEach(async () => {
  const pglite = drizzle(new PGlite(), { schema });
  await migrate(pglite, {
    migrationsFolder: path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../../packages/db/drizzle",
    ),
  });
  db = pglite as unknown as Db;
});

const read = async (name: string) =>
  (await db.select().from(jobRuns).where(eq(jobRuns.name, name)))[0];

describe("job heartbeat", () => {
  it("records the first success", async () => {
    const at = new Date("2026-07-31T10:00:00Z");
    await recordJobRun(db, "retention", { ok: true, at });

    const row = await read("retention");
    expect(row?.lastSuccessAt?.toISOString()).toBe(at.toISOString());
    expect(row?.consecutiveFailures).toBe(0);
    expect(row?.lastFailureAt).toBeNull();
  });

  it("counts consecutive failures, which is what separates a blip from an outage", async () => {
    for (let i = 1; i <= 3; i++) {
      await recordJobRun(db, "price-watch", {
        ok: false,
        at: new Date(`2026-07-31T0${i}:00:00Z`),
        error: new Error("source unreachable"),
      });
      expect((await read("price-watch"))?.consecutiveFailures).toBe(i);
    }
    expect((await read("price-watch"))?.lastError).toBe("source unreachable");
  });

  it("resets the counter on success, so the count means still broken", async () => {
    await recordJobRun(db, "budgets", {
      ok: false,
      at: new Date("2026-07-31T01:00:00Z"),
      error: new Error("connection reset"),
    });
    await recordJobRun(db, "budgets", { ok: true, at: new Date("2026-07-31T02:00:00Z") });

    const row = await read("budgets");
    expect(row?.consecutiveFailures).toBe(0);
    // The trail survives recovery: overnight, this message is the only record
    // that anything happened at all.
    expect(row?.lastError).toBe("connection reset");
    expect(row?.lastFailureAt?.toISOString()).toBe("2026-07-31T01:00:00.000Z");
  });

  it("keeps one row per job, never a growing history", async () => {
    for (let i = 0; i < 20; i++) {
      await recordJobRun(db, "anomalies", { ok: true, at: new Date(2026, 6, 31, i) });
    }
    expect(await db.select().from(jobRuns)).toHaveLength(1);
  });

  it("truncates a huge error instead of storing a whole query", async () => {
    await recordJobRun(db, "backfill", {
      ok: false,
      at: new Date(),
      error: new Error("x".repeat(5000)),
    });
    expect((await read("backfill"))?.lastError).toHaveLength(500);
  });

  it("accepts something thrown that is not an Error", async () => {
    // A driver can reject with a string or an object; the heartbeat must not be
    // the thing that turns that into a second failure.
    await recordJobRun(db, "auth-cleanup", { ok: false, at: new Date(), error: "socket hang up" });
    expect((await read("auth-cleanup"))?.lastError).toBe("socket hang up");
  });

  /**
   * The property that matters most. This runs inside the wrapper around EVERY
   * job, so a heartbeat that can throw would take down the retention purge the
   * first time the database was busy. Measuring must never break what it
   * measures.
   */
  it("never throws, even when the database is gone", async () => {
    const broken = {
      insert: () => {
        throw new Error("connection terminated");
      },
    } as unknown as Db;

    await expect(
      recordJobRun(broken, "retention", { ok: true, at: new Date() }),
    ).resolves.toBeUndefined();
    await expect(
      recordJobRun(broken, "retention", { ok: false, at: new Date(), error: new Error("x") }),
    ).resolves.toBeUndefined();
  });
});
