import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { eq } from "drizzle-orm";
import { apiKeys, auditLog, events, orgPlans, projects, schema, type Db } from "@kostlens/db";
import { AUDIT_KEEP_DAYS, purgeExpiredAudit, purgeExpiredEvents } from "./retention.js";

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

describe("purgeExpiredEvents", () => {
  it("deletes only events past the plan window (free = 7 days) and spares dev projects", async () => {
    const [freeProject] = await db
      .insert(projects)
      .values({ name: "free-app", organizationId: "org_ret" }) // no org_plans row = free
      .returning({ id: projects.id });
    const [devProject] = await db
      .insert(projects)
      .values({ name: "dev-app" }) // org-less: never purged
      .returning({ id: projects.id });
    const [key] = await db
      .insert(apiKeys)
      .values({ projectId: freeProject!.id, keyHash: "z".repeat(64), label: "t" })
      .returning({ id: apiKeys.id });

    const base = {
      apiKeyId: key!.id,
      provider: "openai",
      model: "m",
      operation: "chat",
      inputTokens: 1,
      outputTokens: 1,
      cachedTokens: 0,
      reasoningTokens: 0,
      status: "ok",
      costUsd: "0.00000001",
      priceUnknown: false,
      tags: {},
    };
    await db.insert(events).values([
      // 8 days old on a 7-day plan → purged
      { ...base, id: randomUUID(), projectId: freeProject!.id, ts: new Date("2026-07-07T11:00:00Z") },
      // 2 days old → kept
      { ...base, id: randomUUID(), projectId: freeProject!.id, ts: new Date("2026-07-13T11:00:00Z") },
      // ancient but org-less → kept
      { ...base, id: randomUUID(), projectId: devProject!.id, ts: new Date("2026-01-01T00:00:00Z") },
    ]);

    const result = await purgeExpiredEvents(db, NOW);
    expect(result.deleted).toBe(1);

    const remaining = await db.select({ id: events.id, projectId: events.projectId }).from(events);
    expect(remaining).toHaveLength(2);

    // Idempotent: nothing left to purge.
    expect((await purgeExpiredEvents(db, NOW)).deleted).toBe(0);
  });

  it("keeps events inside the downgrade grace window, then purges once it ends", async () => {
    // An org that dropped from Scale (395d) to Free (7d) 5 days ago. The 30-day
    // grace holds the larger window, so a 100-day-old event survives, and that is
    // the "insurance" against a declined card the audit flagged with no direct
    // test of the purge. Asserts only on its own project (shared db).
    const orgId = "org_grace";
    await db.insert(orgPlans).values({
      organizationId: orgId,
      plan: "free",
      previousPlan: "scale",
      downgradedAt: new Date(NOW.getTime() - 5 * DAY_MS),
      updatedAt: NOW,
    });
    const [proj] = await db
      .insert(projects)
      .values({ name: "grace-app", organizationId: orgId })
      .returning({ id: projects.id });
    const [key] = await db
      .insert(apiKeys)
      .values({ projectId: proj!.id, keyHash: "g".repeat(64), label: "t" })
      .returning({ id: apiKeys.id });

    const base = {
      apiKeyId: key!.id,
      provider: "openai",
      model: "m",
      operation: "chat",
      inputTokens: 1,
      outputTokens: 1,
      cachedTokens: 0,
      reasoningTokens: 0,
      status: "ok",
      costUsd: "0.00000001",
      priceUnknown: false,
      tags: {},
    };
    await db.insert(events).values({
      ...base,
      id: randomUUID(),
      projectId: proj!.id,
      ts: new Date(NOW.getTime() - 100 * DAY_MS),
    });

    const eventsFor = async (pid: string) =>
      (await db.select({ id: events.id }).from(events).where(eq(events.projectId, pid))).length;

    // Inside the grace period: the Scale window (395d) protects it → kept.
    await purgeExpiredEvents(db, NOW);
    expect(await eventsFor(proj!.id)).toBe(1);

    // After the grace period (downgrade + 30d = NOW+25d; running at NOW+26d):
    // Free's 7 days apply again → the 100-day-old event is deleted.
    await purgeExpiredEvents(db, new Date(NOW.getTime() + 26 * DAY_MS));
    expect(await eventsFor(proj!.id)).toBe(0);
  });
});

describe("purging in batches", () => {
  it("deletes everything expired even when it exceeds one batch", async () => {
    // The DELETE used to be a single one, with no cap, returning the id of EVERY
    // row to Node. The dangerous day is when the window SHRINKS: the grace period
    // of a downgrade from Scale (395 days) to Free (7) runs out and the cut jumps
    // 388 days at once. On a high-volume customer that is tens of millions of
    // rows in one command. Here the volume is small on purpose: what this test
    // proves is that batching leaves nothing behind and deletes nothing it should
    // not.
    const [project] = await db
      .insert(projects)
      .values({ name: "many-events", organizationId: "org_batches" })
      .returning({ id: projects.id });
    const [key] = await db
      .insert(apiKeys)
      .values({ projectId: project!.id, keyHash: "l".repeat(64), label: "t" })
      .returning({ id: apiKeys.id });

    const base = {
      projectId: project!.id,
      apiKeyId: key!.id,
      provider: "openai",
      model: "m",
      operation: "chat",
      inputTokens: 1,
      outputTokens: 1,
      cachedTokens: 0,
      reasoningTokens: 0,
      status: "ok",
      costUsd: "0.00000000",
      tags: {},
    };

    // 40 vencidos (free = 7 dias) e 3 dentro da janela.
    const expired = Array.from({ length: 40 }, (_, i) => ({
      ...base,
      id: randomUUID(),
      ts: new Date(NOW.getTime() - (30 + i) * DAY_MS),
    }));
    const live = Array.from({ length: 3 }, (_, i) => ({
      ...base,
      id: randomUUID(),
      ts: new Date(NOW.getTime() - (i + 1) * DAY_MS),
    }));
    await db.insert(events).values([...expired, ...live]);

    // A batch of 10 so the 40 expired rows take FOUR commands: it is the loop
    // that needs exercising, not the single-batch case.
    const { deleted } = await purgeExpiredEvents(db, NOW, { batchSize: 10 });
    expect(deleted).toBe(40);

    const leftover = await db
      .select({ id: events.id })
      .from(events)
      .where(eq(events.projectId, project!.id));
    expect(leftover).toHaveLength(3);

    // A second pass finds nothing else for this project: the loop stops when the
    // batch comes back incomplete, instead of spinning for nothing.
    const secondPass = await purgeExpiredEvents(db, NOW, { batchSize: 10 });
    expect(secondPass.deleted).toBe(0);
    const stillThere = await db
      .select({ id: events.id })
      .from(events)
      .where(eq(events.projectId, project!.id));
    expect(stillThere).toHaveLength(3);
  });

  it("respects the per-pass ceiling instead of holding the process to the end", async () => {
    // The ceiling is what guarantees a huge purge does not become a half-hour
    // jobs pass. The rest goes out on later passes: the purge is allowed to take
    // its time, what it must not do is stall everyone's budget alerts.
    const [project] = await db
      .insert(projects)
      .values({ name: "capped-purge", organizationId: "org_cap" })
      .returning({ id: projects.id });
    const [key] = await db
      .insert(apiKeys)
      .values({ projectId: project!.id, keyHash: "t".repeat(64), label: "t" })
      .returning({ id: apiKeys.id });

    await db.insert(events).values(
      Array.from({ length: 25 }, (_, i) => ({
        id: randomUUID(),
        projectId: project!.id,
        apiKeyId: key!.id,
        ts: new Date(NOW.getTime() - (30 + i) * DAY_MS),
        provider: "openai",
        model: "m",
        operation: "chat",
        inputTokens: 1,
        outputTokens: 1,
        cachedTokens: 0,
        reasoningTokens: 0,
        status: "ok",
        costUsd: "0.00000000",
        tags: {},
      })),
    );

    // 5 per batch, 2 batches at most = 10 per pass, not all 25.
    const pass = await purgeExpiredEvents(db, NOW, { batchSize: 5, maxBatches: 2 });
    expect(pass.deleted).toBe(10);

    const left = await db
      .select({ id: events.id })
      .from(events)
      .where(eq(events.projectId, project!.id));
    expect(left).toHaveLength(15);
  });
});

describe("purgeExpiredAudit", () => {
  const entry = (organizationId: string, ts: Date) => ({
    organizationId,
    actorEmail: "who@company.com",
    action: "price.overridden",
    target: "openai/gpt-5",
    ts,
  });

  it("keeps what the biggest plan can still open, drops what no plan can", async () => {
    // The cut does not follow each organization's plan TODAY: subscribing returns
    // the history immediately, so cutting by the current plan would delete what
    // the company would get back tomorrow by upgrading. Past the ceiling of every
    // plan, the row is invisible to anyone who exists and only takes up disk.
    await db.insert(auditLog).values(entry("org-recent", new Date(NOW.getTime() - DAY_MS)));
    await db
      .insert(auditLog)
      .values(entry("org-at-the-limit", new Date(NOW.getTime() - (AUDIT_KEEP_DAYS - 1) * DAY_MS)));
    await db
      .insert(auditLog)
      .values(entry("org-expired", new Date(NOW.getTime() - (AUDIT_KEEP_DAYS + 1) * DAY_MS)));

    const { deleted } = await purgeExpiredAudit(db, NOW);
    expect(deleted).toBe(1);

    const left = (await db.select().from(auditLog)).map((r) => r.organizationId).sort();
    expect(left).toEqual(["org-at-the-limit", "org-recent"]);
  });

  it("covers the largest window that exists today, plus the downgrade grace", () => {
    // During the grace period the window is the PREVIOUS plan's, which can be the
    // largest of all: without adding that in, the purge would delete data the
    // screen still shows.
    expect(AUDIT_KEEP_DAYS).toBe(395 + 30);
  });

  it("respects the per-pass ceiling instead of holding the process to the end", async () => {
    // Same reason as the event purge: the first run after a long stretch with no
    // cleanup is the only one that can be big, and it must not bring down the
    // pass that does everything else.
    const old = new Date(NOW.getTime() - (AUDIT_KEEP_DAYS + 10) * DAY_MS);
    for (let i = 0; i < 5; i += 1) {
      await db.insert(auditLog).values(entry(`org-batch-${i}`, old));
    }

    const first = await purgeExpiredAudit(db, NOW, { batchSize: 2, maxBatches: 1 });
    expect(first.deleted).toBe(2);

    const rest = await purgeExpiredAudit(db, NOW, { batchSize: 2, maxBatches: 10 });
    expect(rest.deleted).toBe(3);
    expect(await db.select().from(auditLog)).toHaveLength(2);
  });
});
