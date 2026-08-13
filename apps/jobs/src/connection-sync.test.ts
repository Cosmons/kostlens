import { beforeEach, describe, expect, it, vi } from "vitest";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { projects, providerConnections, schema, type Db } from "@kostlens/db";
import { encryptSecret } from "@kostlens/connectors";
import { syncDueConnections } from "./connection-sync.js";

const MASTER_KEY = "master-key-for-tests-long-enough";
const NOW = new Date("2026-07-22T12:00:00Z");

let db: Db;
let projectId: string;

/** An OpenAI usage page with nothing in it: the sync path runs, no rows. */
const emptyUsage = () =>
  vi.fn(async () => ({ ok: true, json: async () => ({ data: [], has_more: false }) })) as never;

/** A connection that tried and succeeded at `at`: both dates move together. */
async function connection(at: Date | null): Promise<string> {
  const [row] = await db
    .insert(providerConnections)
    .values({
      projectId,
      provider: "openai",
      encryptedKey: encryptSecret("sk-admin-test", MASTER_KEY),
      label: "account",
      lastSyncedAt: at,
      lastAttemptAt: at,
    })
    .returning({ id: providerConnections.id });
  return row!.id;
}

beforeEach(async () => {
  const pglite = drizzle(new PGlite(), { schema });
  await migrate(pglite, {
    migrationsFolder: path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../../packages/db/drizzle",
    ),
  });
  db = pglite as unknown as Db;
  const [project] = await db.insert(projects).values({ name: "app" }).returning({ id: projects.id });
  projectId = project!.id;
});

describe("syncDueConnections", () => {
  it("picks up a connection that has never synced", async () => {
    await connection(null);
    const result = await syncDueConnections(db, {
      masterKey: MASTER_KEY,
      now: NOW,
      fetchFn: emptyUsage(),
    });
    expect(result.synced).toBe(1);
    expect(result.failed).toBe(0);
  });

  it("skips one synced recently - the throttle lives in lastSyncedAt", async () => {
    // The jobs pass runs every 5 minutes; without this the provider's usage
    // API would be called 288 times a day per connection.
    const fresh = new Date(NOW.getTime() - 2 * 60 * 60 * 1000); // 2h ago
    const id = await connection(fresh);

    const result = await syncDueConnections(db, {
      masterKey: MASTER_KEY,
      now: NOW,
      fetchFn: emptyUsage(),
    });

    expect(result.synced).toBe(0);
    const [row] = await db
      .select({ lastSyncedAt: providerConnections.lastSyncedAt })
      .from(providerConnections)
      .where(eq(providerConnections.id, id));
    expect(row!.lastSyncedAt?.getTime()).toBe(fresh.getTime());
  });

  it("picks it up again once the window has passed", async () => {
    await connection(new Date(NOW.getTime() - 13 * 60 * 60 * 1000)); // 13h ago
    const result = await syncDueConnections(db, {
      masterKey: MASTER_KEY,
      now: NOW,
      fetchFn: emptyUsage(),
    });
    expect(result.synced).toBe(1);
  });

  it("keeps going when one connection fails", async () => {
    // A revoked key on one customer must not freeze every other import.
    await connection(null);
    await connection(null);
    let call = 0;
    const flaky = vi.fn(async () => {
      call += 1;
      if (call === 1) return { ok: false, status: 401, json: async () => ({}) };
      return { ok: true, json: async () => ({ data: [], has_more: false }) };
    }) as never;

    const result = await syncDueConnections(db, {
      masterKey: MASTER_KEY,
      now: NOW,
      fetchFn: flaky,
    });

    expect(result.failed).toBe(1);
    expect(result.synced).toBe(1);
  });

  it("does nothing when there are no connections", async () => {
    const result = await syncDueConnections(db, {
      masterKey: MASTER_KEY,
      now: NOW,
      fetchFn: emptyUsage(),
    });
    expect(result).toEqual({ synced: 0, failed: 0, rows: 0, broken: [], billedUnavailable: 0 });
  });

  it("does not retry the failed one on every 5-minute pass", async () => {
    // While scheduling looked only at the last SUCCESS, a revoked key never aged: 288
    // calls a day with a refused credential.
    const id = await connection(null);
    const dead = vi.fn(async () => ({ ok: false, status: 401, json: async () => ({}) })) as never;

    const first = await syncDueConnections(db, { masterKey: MASTER_KEY, now: NOW, fetchFn: dead });
    expect(first.failed).toBe(1);

    const fiveMinutes = new Date(NOW.getTime() + 5 * 60 * 1000);
    const second = await syncDueConnections(db, {
      masterKey: MASTER_KEY,
      now: fiveMinutes,
      fetchFn: dead,
    });
    expect(second.failed).toBe(0); // it stayed out of the queue

    const [row] = await db
      .select({ attempt: providerConnections.lastAttemptAt, synced: providerConnections.lastSyncedAt })
      .from(providerConnections)
      .where(eq(providerConnections.id, id));
    expect(row!.attempt?.getTime()).toBe(NOW.getTime());
    expect(row!.synced).toBeNull(); // it tried, but never succeeded
  });

  it("stores the reason and warns on the SECOND consecutive failure, not the first", async () => {
    const id = await connection(null);
    const dead = vi.fn(async () => ({ ok: false, status: 401, json: async () => ({}) })) as never;

    const first = await syncDueConnections(db, { masterKey: MASTER_KEY, now: NOW, fetchFn: dead });
    expect(first.broken).toEqual([]); // one blink does not become an alert

    let [row] = await db
      .select({ count: providerConnections.failureCount, err: providerConnections.lastError, status: providerConnections.status })
      .from(providerConnections)
      .where(eq(providerConnections.id, id));
    expect(row!.count).toBe(1);
    expect(row!.err).toMatch(/HTTP 401/);
    expect(row!.status).toBe("active");
    expect(row!.err).not.toContain("sk-admin-test");

    const after = new Date(NOW.getTime() + 13 * 60 * 60 * 1000);
    const second = await syncDueConnections(db, { masterKey: MASTER_KEY, now: after, fetchFn: dead });
    expect(second.broken).toHaveLength(1);
    expect(second.broken[0]).toMatchObject({ id, projectId, provider: "openai" });

    [row] = await db
      .select({ count: providerConnections.failureCount, err: providerConnections.lastError, status: providerConnections.status })
      .from(providerConnections)
      .where(eq(providerConnections.id, id));
    expect(row!.count).toBe(2);
    expect(row!.status).toBe("error");

    // a third failure does not warn again: a repeated warning becomes an ignored one
    const later = new Date(after.getTime() + 13 * 60 * 60 * 1000);
    const third = await syncDueConnections(db, { masterKey: MASTER_KEY, now: later, fetchFn: dead });
    expect(third.broken).toEqual([]);
  });

  it("clears the error once the connection works again", async () => {
    const id = await connection(null);
    const dead = vi.fn(async () => ({ ok: false, status: 401, json: async () => ({}) })) as never;
    await syncDueConnections(db, { masterKey: MASTER_KEY, now: NOW, fetchFn: dead });

    const after = new Date(NOW.getTime() + 13 * 60 * 60 * 1000);
    await syncDueConnections(db, { masterKey: MASTER_KEY, now: after, fetchFn: emptyUsage() });

    const [row] = await db
      .select({ count: providerConnections.failureCount, err: providerConnections.lastError, status: providerConnections.status })
      .from(providerConnections)
      .where(eq(providerConnections.id, id));
    expect(row!.count).toBe(0);
    expect(row!.err).toBe("");
    expect(row!.status).toBe("active");
  });
});
