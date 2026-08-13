import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import {
  alerts,
  importedUsageDaily,
  monthCloses,
  projects,
  providerConnections,
  usageDaily,
  schema,
  type Db,
} from "@kostlens/db";
import { checkClosedMonthsMoved, checkReconcileDrift } from "./reconcile-drift.js";
import type { AlertRouter } from "./notifier.js";

let db: Db;
let sent: { title: string; body: string }[];
const router: AlertRouter = {
  notifierFor: async () => ({
    send: async (a: { title: string; body: string }) => {
      sent.push({ title: a.title, body: a.body });
    },
  }),
} as unknown as AlertRouter;

const NOW = new Date("2026-08-06T04:00:00Z");
/** The month that has just closed, which is the only one this job looks at. */
const CLOSED = "2026-07";
const projectId = "00000000-0000-4000-8000-000000000001";
/** imported_usage_daily always belongs to a connection: the column is NOT NULL. */
let connectionId: string;

beforeAll(async () => {
  const pglite = drizzle(new PGlite(), { schema });
  await migrate(pglite, {
    migrationsFolder: path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../../packages/db/drizzle",
    ),
  });
  db = pglite as unknown as Db;
  await db.insert(projects).values({ id: projectId, publicId: "k3f9x2m7qd", name: "checkout" });
  const [conn] = await db
    .insert(providerConnections)
    .values({ projectId, provider: "openai", encryptedKey: "v1:irrelevant", label: "t" })
    .returning({ id: providerConnections.id });
  connectionId = conn!.id;
});

beforeEach(async () => {
  sent = [];
  await db.delete(alerts);
  await db.delete(usageDaily);
  await db.delete(importedUsageDaily);
  await db.delete(monthCloses);
});

async function seed(ours: string, theirs: string, month = CLOSED, billed?: string) {
  await db.insert(usageDaily).values({
    projectId, day: `${month}-14`, provider: "openai", model: "gpt-4o-mini", feature: "",
    events: 100, errors: 0, inputTokens: 1, outputTokens: 1, cachedTokens: 0,
    costUsd: ours, unpricedEvents: 0,
  });
  await db.insert(importedUsageDaily).values({
    projectId, connectionId, day: `${month}-14`, provider: "openai",
    model: "gpt-4o-mini", endUserId: "", inputTokens: 1, outputTokens: 1, cachedTokens: 0,
    costUsd: theirs, priceUnknown: false, billedUsd: billed ?? null,
  });
}

describe("checkReconcileDrift", () => {
  it("alerts on a closed month, naming both numbers and the direction", async () => {
    await seed("1100.00", "1000.00");
    expect(await checkReconcileDrift(db, router, NOW)).toBe(1);

    expect(sent[0]!.title).toContain(CLOSED);
    expect(sent[0]!.body).toContain("$1100.00");
    expect(sent[0]!.body).toContain("$1000.00");
    // Direction matters: over and under mean different things to whoever reads it.
    expect(sent[0]!.body).toContain("more on our side");
    // And it must not send anyone looking at rates: both sides use one catalog.
    expect(sent[0]!.body).toContain("token counts, not the rates");
  });

  /**
   * The only alert in the product that can catch a wrong RATE.
   *
   * Every other comparison here has both sides priced by our own catalog, so a
   * bad rate moves them together and cancels out. This one reads the provider's
   * own money, which is why it exists and why its body has to say the opposite
   * of what the other one says.
   */
  it("alerts when OUR figure disagrees with what the provider BILLED", async () => {
    // Token counts agree exactly, so the other alert has nothing to say. Only
    // the billed figure is out, which can only be a rate.
    await seed("1000.00", "1000.00", CLOSED, "800.00");
    expect(await checkReconcileDrift(db, router, NOW)).toBe(1);

    expect(sent[0]!.body).toContain("$1000.00");
    expect(sent[0]!.body).toContain("$800.00");
    expect(sent[0]!.body).toContain("more on our side");
    // The whole point: this one must send somebody to look at rates, which is
    // exactly where the other alert tells them NOT to look.
    expect(sent[0]!.body).toContain("CAN be a rate");
    // And it still must not claim to be the invoice.
    expect(sent[0]!.body).toContain("not the invoice");
  });

  it("sends BOTH when the token counts and the billed figure are each out", async () => {
    await seed("1200.00", "1000.00", CLOSED, "800.00");
    expect(await checkReconcileDrift(db, router, NOW)).toBe(2);
    // They are separate facts under separate dedupe keys, so neither silences
    // the other. Asserted through the bodies rather than the keys: this
    // router only records what a person would receive, and the two messages
    // say opposite things about where to look.
    expect(sent).toHaveLength(2);
    expect(sent.filter((s) => s.body.includes("token counts, not the rates"))).toHaveLength(1);
    expect(sent.filter((s) => s.body.includes("CAN be a rate"))).toHaveLength(1);
  });

  it("says nothing about billing for a provider that publishes no cost report", async () => {
    // billedUsd null is the normal state everywhere except OpenAI. Reading it
    // as zero would invent a 100% discrepancy for every other provider.
    await seed("1000.00", "1000.00");
    expect(await checkReconcileDrift(db, router, NOW)).toBe(0);
  });

  it("waits while their cost report still covers less of the month than their usage report", async () => {
    await seed("1000.00", "1000.00", CLOSED, "800.00");
    // A second day of usage with no cost figure yet: the bill is still
    // settling, and that lag is ours to wait out, not a discrepancy to report.
    await db.insert(importedUsageDaily).values({
      projectId, connectionId, day: `${CLOSED}-15`, provider: "openai",
      model: "gpt-4o-mini", endUserId: "", inputTokens: 1, outputTokens: 1, cachedTokens: 0,
      costUsd: "0.00", priceUnknown: false, billedUsd: null,
    });
    expect(await checkReconcileDrift(db, router, NOW)).toBe(0);
  });

  it("stays quiet on a big PERCENTAGE of a small amount", async () => {
    // 50% out, and the whole month is $6. That is arithmetic, not money, and an
    // alert about it teaches the reader to ignore the next one.
    await seed("9.00", "6.00");
    expect(await checkReconcileDrift(db, router, NOW)).toBe(0);
  });

  it("stays quiet on a small percentage of a big amount", async () => {
    // $30 out of $10,000 clears the absolute floor but is 0.3%: inside the
    // settling noise of a usage API, not a drift.
    await seed("10030.00", "10000.00");
    expect(await checkReconcileDrift(db, router, NOW)).toBe(0);
  });

  it("ignores the month still in progress", async () => {
    await seed("1100.00", "1000.00", "2026-08");
    expect(await checkReconcileDrift(db, router, NOW)).toBe(0);
  });

  it("says nothing when only one side exists", async () => {
    await db.insert(usageDaily).values({
      projectId, day: `${CLOSED}-14`, provider: "openai", model: "gpt-4o-mini", feature: "",
      events: 100, errors: 0, inputTokens: 1, outputTokens: 1, cachedTokens: 0,
      costUsd: "5000.00", unpricedEvents: 0,
    });
    expect(await checkReconcileDrift(db, router, NOW)).toBe(0);
  });

  it("fires once per month per provider, however often the job runs", async () => {
    await seed("1100.00", "1000.00");
    expect(await checkReconcileDrift(db, router, NOW)).toBe(1);
    // This runs every five minutes. Repeating for thirty days would teach the
    // reader to filter the sender, which costs the true alert too.
    expect(await checkReconcileDrift(db, router, NOW)).toBe(0);
  });
});

/** Signs a month off at whatever figure the caller says was agreed. */
async function signOff(month: string, signedUsd: string, closedAt: Date) {
  await db.insert(monthCloses).values({
    projectId,
    month,
    provider: "openai",
    trackedUsd: signedUsd,
    reportedUsd: signedUsd,
    deltaUsd: "0",
    closedAt,
    closedBy: "ana@company.test",
  });
}

/** Only usage_daily, which is what a closed month is measured against. */
async function tracked(month: string, costUsd: string, day = "14") {
  await db.insert(usageDaily).values({
    projectId, day: `${month}-${day}`, provider: "openai", model: "gpt-4o-mini", feature: "",
    events: 100, errors: 0, inputTokens: 1, outputTokens: 1, cachedTokens: 0,
    costUsd, unpricedEvents: 0,
  });
}

describe("checkClosedMonthsMoved", () => {
  const SIGNED_AT = new Date("2026-08-01T10:00:00Z");

  it("names who signed, both figures and the direction", async () => {
    await signOff(CLOSED, "4210.00", SIGNED_AT);
    await tracked(CLOSED, "4350.00");
    expect(await checkClosedMonthsMoved(db, router)).toBe(1);

    expect(sent[0]!.title).toContain(CLOSED);
    expect(sent[0]!.body).toContain("ana@company.test");
    expect(sent[0]!.body).toContain("$4210.00");
    expect(sent[0]!.body).toContain("$4350.00");
    expect(sent[0]!.body).toContain("up $140.00");
    // Nobody should read this as a fault. The backfill moving an old month is
    // the product working, and the e-mail has to say so or it reads as an
    // incident.
    expect(sent[0]!.body).toContain("Nothing is broken");
  });

  it("reports a month that got CHEAPER too", async () => {
    // A correction downwards is the same news: the books say one thing and the
    // product now says another.
    await signOff(CLOSED, "4210.00", SIGNED_AT);
    await tracked(CLOSED, "4000.00");
    expect(await checkClosedMonthsMoved(db, router)).toBe(1);
    expect(sent[0]!.body).toContain("down $210.00");
  });

  it("stays quiet when the figure has not really moved", async () => {
    await signOff(CLOSED, "4210.00", SIGNED_AT);
    await tracked(CLOSED, "4212.50");
    expect(await checkClosedMonthsMoved(db, router)).toBe(0);
  });

  it("stays quiet on a month nobody signed", async () => {
    // The unsigned months are the drift check's job, on a different threshold.
    await tracked(CLOSED, "9999.00");
    expect(await checkClosedMonthsMoved(db, router)).toBe(0);
  });

  it("alerts once per SIGNATURE, and arms again when the month is re-signed", async () => {
    await signOff(CLOSED, "4210.00", SIGNED_AT);
    await tracked(CLOSED, "4350.00");
    expect(await checkClosedMonthsMoved(db, router)).toBe(1);
    // Every five minutes for the rest of the month otherwise.
    expect(await checkClosedMonthsMoved(db, router)).toBe(0);

    // The person looked, agreed, and signed the new figure. A LATER move has
    // to be able to reach them, so the dedupe key carries the signature and
    // not just the month.
    await db.delete(monthCloses);
    await signOff(CLOSED, "4350.00", new Date("2026-08-05T09:00:00Z"));
    expect(await checkClosedMonthsMoved(db, router)).toBe(0);

    await db.delete(usageDaily);
    await tracked(CLOSED, "4600.00");
    expect(await checkClosedMonthsMoved(db, router)).toBe(1);
  });

  it("does not choke on a month whose last day is not the 31st", async () => {
    // February. The range used to be built as `${month}-31`, and Postgres
    // rejects that date outright rather than simply matching no rows, so the
    // whole job would have thrown for anyone who closed a short month.
    await signOff("2026-02", "500.00", SIGNED_AT);
    await tracked("2026-02", "700.00", "28");
    expect(await checkClosedMonthsMoved(db, router)).toBe(1);
    expect(sent[0]!.body).toContain("up $200.00");
  });
});
