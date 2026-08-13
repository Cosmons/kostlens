import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { eq } from "drizzle-orm";
import {
  PostgresEventStore,
  apiKeys,
  budgets,
  events as eventsTable,
  modelPrices,
  projects,
  schema,
  usageDaily,
  userDaily,
  type Db,
} from "@kostlens/db";
import { checkAnomalies } from "./anomaly.js";
import { checkBudgets } from "./budgets.js";
import { backfillUnknownPrices } from "./backfill.js";
import { staticRouter, type AlertPayload, type Notifier } from "./notifier.js";

const NOW = new Date("2026-07-15T12:00:00Z");

class CollectingNotifier implements Notifier {
  public sent: AlertPayload[] = [];
  async send(alert: AlertPayload): Promise<void> {
    this.sent.push(alert);
  }
}

/** Every project delivers to the same collector in these tests. */
const routed = (notifier: Notifier) => staticRouter(notifier);

let db: Db;

function daysRow(projectId: string, day: string, costUsd: string) {
  return {
    projectId,
    day,
    provider: "openai",
    model: "gpt-test",
    feature: "",
    events: 10,
    errors: 0,
    inputTokens: 1000,
    outputTokens: 100,
    cachedTokens: 0,
    costUsd,
  };
}

async function newProject(name: string): Promise<string> {
  const [p] = await db.insert(projects).values({ name }).returning({ id: projects.id });
  return p!.id;
}

beforeAll(async () => {
  const pglite = drizzle(new PGlite(), { schema });
  const migrationsFolder = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../../packages/db/drizzle",
  );
  await migrate(pglite, { migrationsFolder });
  db = pglite as unknown as Db;
});

describe("checkAnomalies", () => {
  it("alerts when today is 3x the 7-day average - exactly once", async () => {
    const projectId = await newProject("anomaly-project");
    // Baseline: $10/day for the previous 7 days; today: $100 (10x).
    const rows = [];
    for (let i = 1; i <= 7; i += 1) {
      const d = new Date(NOW);
      d.setUTCDate(d.getUTCDate() - i);
      rows.push(daysRow(projectId, d.toISOString().slice(0, 10), "10.00000000"));
    }
    rows.push(daysRow(projectId, "2026-07-15", "100.00000000"));
    await db.insert(usageDaily).values(rows);

    const notifier = new CollectingNotifier();
    expect(await checkAnomalies(db, routed(notifier), NOW)).toBe(1);
    expect(notifier.sent[0]!.kind).toBe("anomaly");
    expect(notifier.sent[0]!.body).toContain("10.0×");

    // Job runs every 5 minutes: the second pass must be silent.
    expect(await checkAnomalies(db, routed(notifier), NOW)).toBe(0);
    expect(notifier.sent).toHaveLength(1);
  });

  it("stays silent without a baseline (new project)", async () => {
    const projectId = await newProject("new-project");
    await db.insert(usageDaily).values([daysRow(projectId, "2026-07-15", "500.00000000")]);

    const notifier = new CollectingNotifier();
    expect(await checkAnomalies(db, routed(notifier), NOW)).toBe(0);
  });

  it("stays silent on the second day, when the average is one number", async () => {
    // Shipped a false alert in production: one day of history ($11.62) was
    // divided by a fixed 7, so a $5.13 day (LESS than the day before) came
    // out as "3.1× your 7-day average of $1.66/day".
    const projectId = await newProject("second-day-project");
    await db.insert(usageDaily).values([
      daysRow(projectId, "2026-07-14", "11.62000000"),
      daysRow(projectId, "2026-07-15", "5.13000000"),
    ]);

    const notifier = new CollectingNotifier();
    expect(await checkAnomalies(db, routed(notifier), NOW)).toBe(0);
    expect(notifier.sent).toHaveLength(0);
  });

  it("divides by the days that had spend, not by seven", async () => {
    // Weekdays only: $30 over 3 days is $10/day, not $30/7 = $4.29. At the
    // wrong divisor a $25 day is 5.8× "normal" and alerts; at the right one
    // it is 2.5× and stays quiet.
    const projectId = await newProject("weekday-project");
    const rows = [];
    for (const back of [1, 2, 3]) {
      const d = new Date(NOW);
      d.setUTCDate(d.getUTCDate() - back);
      rows.push(daysRow(projectId, d.toISOString().slice(0, 10), "10.00000000"));
    }
    rows.push(daysRow(projectId, "2026-07-15", "25.00000000"));
    await db.insert(usageDaily).values(rows);

    const notifier = new CollectingNotifier();
    expect(await checkAnomalies(db, routed(notifier), NOW)).toBe(0);
  });

  it("names how many days the average came from", async () => {
    const projectId = await newProject("named-baseline-project");
    const rows = [];
    for (const back of [1, 2, 3]) {
      const d = new Date(NOW);
      d.setUTCDate(d.getUTCDate() - back);
      rows.push(daysRow(projectId, d.toISOString().slice(0, 10), "10.00000000"));
    }
    rows.push(daysRow(projectId, "2026-07-15", "100.00000000"));
    await db.insert(usageDaily).values(rows);

    const notifier = new CollectingNotifier();
    expect(await checkAnomalies(db, routed(notifier), NOW)).toBe(1);
    expect(notifier.sent[0]!.body).toContain("$10.00/day over the previous 3 days");
  });
});

describe("checkBudgets", () => {
  it("warns at 80%, alerts at 100%, each once per month", async () => {
    const projectId = await newProject("budget-project");
    await db.insert(budgets).values({ projectId, monthlyLimitUsd: "100.00" });
    await db.insert(usageDaily).values([daysRow(projectId, "2026-07-10", "85.00000000")]);

    const notifier = new CollectingNotifier();
    expect(await checkBudgets(db, routed(notifier), NOW)).toBe(1);
    expect(notifier.sent[0]!.kind).toBe("budget_80");
    expect(await checkBudgets(db, routed(notifier), NOW)).toBe(0); // dedupe

    // Spend crosses the limit later in the month.
    await db.insert(usageDaily).values([daysRow(projectId, "2026-07-12", "35.00000000")]);
    expect(await checkBudgets(db, routed(notifier), NOW)).toBe(1);
    expect(notifier.sent[1]!.kind).toBe("budget_100");
    expect(await checkBudgets(db, routed(notifier), NOW)).toBe(0); // dedupe again
  });
});

describe("backfillUnknownPrices", () => {
  it("reprices flagged events and applies the delta to rollups", async () => {
    const projectId = await newProject("backfill-project");
    const [key] = await db
      .insert(apiKeys)
      .values({ projectId, keyHash: "y".repeat(64), label: "t" })
      .returning({ id: apiKeys.id });

    // Ingest an event for a model that has no price yet.
    const store = new PostgresEventStore(db);
    const eventId = randomUUID();
    await store.insertBatch(projectId, key!.id, [
      {
        id: eventId,
        ts: new Date("2026-07-14T10:00:00Z"),
        provider: "openai",
        model: "gpt-brand-new",
        operation: "chat",
        inputTokens: 1_000_000,
        outputTokens: 100_000,
        cachedTokens: 0,
        reasoningTokens: 0,
        cacheWriteTokens: 0,
        cacheWrite1hTokens: 0,
        tier: "standard" as const,
        status: "ok",
        tags: { endUserId: "cus_9", feature: "chat" },
        costUsd: 0,
        priceUnknown: true,
      },
    ]);

    // Nothing to reprice while the price is missing.
    let result = await backfillUnknownPrices(db);
    expect(result).toEqual({ repriced: 0, remaining: 1 });

    // The rollup MUST carry the flag while the price is missing. Costs and
    // Overview add up from here: without this count the event is worth $0 inside
    // the total and disappears, not as an error but as a cheaper month than it was.
    const before = await db.select().from(usageDaily).where(eq(usageDaily.projectId, projectId));
    expect(before[0]!.unpricedEvents).toBe(1);
    expect(Number(before[0]!.costUsd)).toBe(0);

    // Price lands ($2/M input, $10/M output) → expected cost 2 + 1 = $3.
    await db.insert(modelPrices).values({
      provider: "openai",
      model: "gpt-brand-new",
      inputPerMTok: "2",
      outputPerMTok: "10",
      effectiveFrom: new Date("2026-01-01T00:00:00Z"),
    });

    result = await backfillUnknownPrices(db);
    expect(result).toEqual({ repriced: 1, remaining: 0 });

    const [event] = await db.select().from(eventsTable).where(eq(eventsTable.id, eventId));
    expect(event!.priceUnknown).toBe(false);
    expect(Number(event!.costUsd)).toBe(3);

    const rollups = await db
      .select()
      .from(usageDaily)
      .where(eq(usageDaily.projectId, projectId));
    expect(rollups).toHaveLength(1);
    expect(Number(rollups[0]!.costUsd)).toBe(3);
    // And the flag has to CLEAR on its own. A warning that never goes away is a
    // warning people learn to ignore, including next time, when it is real.
    expect(rollups[0]!.unpricedEvents).toBe(0);

    const perUser = await db.select().from(userDaily).where(eq(userDaily.projectId, projectId));
    expect(Number(perUser[0]!.costUsd)).toBe(3);

    // Idempotent: a second pass finds nothing to do.
    expect(await backfillUnknownPrices(db)).toEqual({ repriced: 0, remaining: 0 });
  });
});

describe("backfill under volume: one unsolvable model must not hold up the queue", () => {
  it("reaches the new event even with the batch full of impossible rows", async () => {
    // The case only shows up with volume, which is why it went unnoticed. A model
    // the catalog source has not published yet leaves its rows at priceUnknown
    // forever. Being the OLDEST, they took every slot on every pass: today's
    // event, whose price landed this morning, was never reached, and the
    // customer's dashboard kept a permanent hole because of a model that was not
    // even theirs.
    const projectId = await newProject("backfill-queue");
    const [key] = await db
      .insert(apiKeys)
      .values({ projectId, keyHash: "q".repeat(64), label: "t" })
      .returning({ id: apiKeys.id });

    const store = new PostgresEventStore(db);
    const base = {
      operation: "chat" as const,
      inputTokens: 1_000_000,
      outputTokens: 0,
      cachedTokens: 0,
      reasoningTokens: 0,
      cacheWriteTokens: 0,
      cacheWrite1hTokens: 0,
      tier: "standard" as const,
      status: "ok" as const,
      tags: {},
      costUsd: 0,
      priceUnknown: true,
    };

    // Three old rows for a model nobody can price.
    for (let i = 0; i < 3; i += 1) {
      await store.insertBatch(projectId, key!.id, [
        {
          ...base,
          id: randomUUID(),
          ts: new Date(`2026-07-0${i + 1}T10:00:00Z`),
          provider: "openai",
          model: "model-nobody-publishes",
        },
      ]);
    }

    // And one NEW row for a model that does have a price.
    const newId = randomUUID();
    await db.insert(modelPrices).values({
      provider: "openai",
      model: "gpt-with-a-price",
      inputPerMTok: "3",
      outputPerMTok: "0",
      effectiveFrom: new Date("2026-01-01T00:00:00Z"),
    });
    await store.insertBatch(projectId, key!.id, [
      {
        ...base,
        id: newId,
        ts: new Date("2026-07-14T10:00:00Z"),
        provider: "openai",
        model: "gpt-with-a-price",
      },
    ]);

    // A batch of 3: exactly the size of the block of unsolvable rows. Ordered by
    // `ts` alone, they filled the batch and the new event never got in.
    const first = await backfillUnknownPrices(db, 3);
    expect(first.repriced).toBe(0);

    // Second pass: the unsolvable ones now count one attempt and sink, making
    // room for the event that DOES have a price.
    const secondRun = await backfillUnknownPrices(db, 3);
    expect(secondRun.repriced).toBe(1);

    const [latest] = await db.select().from(eventsTable).where(eq(eventsTable.id, newId));
    expect(latest!.priceUnknown).toBe(false);
    expect(Number(latest!.costUsd)).toBe(3);

    // And the unsolvable ones stay in the queue, just without priority: they
    // never stop being tried, and the day a price appears they get rated.
    expect(secondRun.remaining).toBe(3);
  });
});

describe("checkAnomalies across several projects", () => {
  it("names the right project by looking only at who spent today", async () => {
    // The loop is now driven by who spent, not by the whole `projects` table.
    // The risk in that change is picking the wrong name or losing a project along
    // the way, so the test puts noise around it: three projects with no spend at
    // all and a fourth with spend below the floor.
    const target = await newProject("the-one-that-fired");
    const belowFloor = await newProject("spent-little");
    await newProject("quiet-1");
    await newProject("quiet-2");
    await newProject("quiet-3");

    const rows = [];
    for (let i = 1; i <= 7; i += 1) {
      const d = new Date(NOW);
      d.setUTCDate(d.getUTCDate() - i);
      rows.push(daysRow(target, d.toISOString().slice(0, 10), "10.00000000"));
      // The one below the floor has a baseline too, to prove what holds it back
      // is the noise floor and not a lack of history.
      rows.push(daysRow(belowFloor, d.toISOString().slice(0, 10), "0.01000000"));
    }
    rows.push(daysRow(target, "2026-07-15", "100.00000000"));
    // $0.50 today against a $0.01/day baseline = 50x, but below the $1 floor.
    rows.push(daysRow(belowFloor, "2026-07-15", "0.50000000"));
    await db.insert(usageDaily).values(rows);

    const notifier = new CollectingNotifier();
    expect(await checkAnomalies(db, routed(notifier), NOW)).toBe(1);
    expect(notifier.sent).toHaveLength(1);
    expect(notifier.sent[0]!.title).toContain("the-one-that-fired");
    expect(notifier.sent[0]!.projectId).toBe(target);
  });

  it("does not break on a day when nobody spent anything", async () => {
    const notifier = new CollectingNotifier();
    // A day with no rollup rows at all: the "zero candidates" shortcut has to
    // return 0, not blow up on an empty IN clause.
    const emptyDay = new Date("2026-09-09T12:00:00Z");
    expect(await checkAnomalies(db, routed(notifier), emptyDay)).toBe(0);
    expect(notifier.sent).toHaveLength(0);
  });
});
