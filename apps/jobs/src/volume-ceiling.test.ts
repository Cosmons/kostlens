import { beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { organization, orgPlans, projects, schema, usageDaily, type Db } from "@kostlens/db";
import { PLANS } from "@kostlens/shared";
import { checkVolumeCeiling } from "./volume-ceiling.js";
import { staticRouter, type AlertPayload, type Notifier } from "./notifier.js";

const NOW = new Date("2026-07-15T12:00:00Z");

class CollectingNotifier implements Notifier {
  public sent: AlertPayload[] = [];
  async send(alert: AlertPayload): Promise<void> {
    this.sent.push(alert);
  }
}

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

/** An organization on `plan` with one project per entry in `projectEvents`. */
async function seed(plan: "free" | "pro", projectEvents: { name: string; events: number }[]) {
  const organizationId = randomUUID();
  await db.insert(organization).values({
    id: organizationId,
    name: "Acme",
    slug: `acme-${organizationId.slice(0, 8)}`,
    createdAt: NOW,
  });
  await db.insert(orgPlans).values({ organizationId, plan });

  const ids: string[] = [];
  for (const p of projectEvents) {
    const projectId = randomUUID();
    ids.push(projectId);
    await db.insert(projects).values({ id: projectId, name: p.name, organizationId });
    // Two days, so the job is forced to SUM rather than read one row.
    for (const [i, day] of ["2026-07-02", "2026-07-03"].entries()) {
      await db.insert(usageDaily).values({
        projectId,
        day,
        provider: "openai",
        model: "gpt-test",
        feature: "",
        events: i === 0 ? Math.ceil(p.events / 2) : Math.floor(p.events / 2),
        errors: 0,
        inputTokens: 10,
        outputTokens: 1,
        cachedTokens: 0,
        costUsd: "1.00",
      });
    }
  }
  return { organizationId, ids };
}

const free = PLANS.free.maxMonthlyEvents;

describe("volume ceiling warning", () => {
  it("says nothing while the account is comfortably inside the ceiling", async () => {
    await seed("free", [{ name: "prod", events: Math.floor(free * 0.5) }]);
    const notifier = new CollectingNotifier();
    expect(await checkVolumeCeiling(db, staticRouter(notifier), NOW)).toBe(0);
    expect(notifier.sent).toHaveLength(0);
  });

  it("warns at 80%, while there is still time to ask for more", async () => {
    await seed("free", [{ name: "prod", events: Math.floor(free * 0.85) }]);
    const notifier = new CollectingNotifier();

    expect(await checkVolumeCeiling(db, staticRouter(notifier), NOW)).toBe(1);
    expect(notifier.sent[0]?.kind).toBe("volume_80");
    // The ceiling is a disk guard, so the message must not read as a paywall.
    expect(notifier.sent[0]?.body).toContain("storage guard");
  });

  it("reports that data has STOPPED once the ceiling is reached", async () => {
    await seed("free", [{ name: "prod", events: free + 10 }]);
    const notifier = new CollectingNotifier();

    expect(await checkVolumeCeiling(db, staticRouter(notifier), NOW)).toBe(1);
    expect(notifier.sent[0]?.kind).toBe("volume_100");
    // The whole point: the dashboard is now under-reporting, and saying so is
    // the difference between an alert and a decoration.
    expect(notifier.sent[0]?.body).toContain("missing from your dashboard");
  });

  it("sends one alert per organization, not one per project", async () => {
    // Six projects sharing a ceiling would have been six identical emails,
    // which is how people learn to filter our alerts.
    await seed("free", [
      { name: "a", events: Math.floor(free * 0.3) },
      { name: "b", events: Math.floor(free * 0.3) },
      { name: "c", events: Math.floor(free * 0.3) },
    ]);
    const notifier = new CollectingNotifier();

    expect(await checkVolumeCeiling(db, staticRouter(notifier), NOW)).toBe(1);
    expect(notifier.sent).toHaveLength(1);
  });

  it("sums the whole organization, so no single project has to be over on its own", async () => {
    // Each project is at 45%: neither would ever trigger alone, and together
    // they are the ones filling the disk.
    await seed("free", [
      { name: "a", events: Math.floor(free * 0.45) },
      { name: "b", events: Math.floor(free * 0.45) },
    ]);
    const notifier = new CollectingNotifier();
    expect(await checkVolumeCeiling(db, staticRouter(notifier), NOW)).toBe(1);
    expect(notifier.sent[0]?.kind).toBe("volume_80");
  });

  it("names the busiest project, because that is where the events come from", async () => {
    await seed("free", [
      { name: "quiet-staging", events: Math.floor(free * 0.05) },
      { name: "busy-prod", events: Math.floor(free * 0.8) },
    ]);
    const notifier = new CollectingNotifier();
    await checkVolumeCeiling(db, staticRouter(notifier), NOW);
    expect(notifier.sent[0]?.body).toContain("busy-prod");
  });

  it("never repeats itself within the month", async () => {
    await seed("free", [{ name: "prod", events: Math.floor(free * 0.85) }]);
    const notifier = new CollectingNotifier();

    expect(await checkVolumeCeiling(db, staticRouter(notifier), NOW)).toBe(1);
    // The pass runs every 5 minutes. Without dedupe this is an email every
    // 5 minutes for the rest of the month.
    expect(await checkVolumeCeiling(db, staticRouter(notifier), NOW)).toBe(0);
    expect(notifier.sent).toHaveLength(1);
  });

  it("still warns the paid plan, at its own much larger ceiling", async () => {
    // Same volume, different plan: what triggers on Free must be silent on Pro,
    // or the alert is measuring us rather than the customer.
    await seed("pro", [{ name: "prod", events: Math.floor(free * 0.9) }]);
    const notifier = new CollectingNotifier();
    expect(await checkVolumeCeiling(db, staticRouter(notifier), NOW)).toBe(0);

    await seed("pro", [{ name: "big", events: Math.floor(PLANS.pro.maxMonthlyEvents * 0.9) }]);
    expect(await checkVolumeCeiling(db, staticRouter(notifier), NOW)).toBe(1);
  });

  it("ignores volume from a different month", async () => {
    const { ids } = await seed("free", [{ name: "prod", events: 10 }]);
    await db.insert(usageDaily).values({
      projectId: ids[0]!,
      day: "2026-06-20",
      provider: "openai",
      model: "gpt-test",
      feature: "",
      events: free * 2,
      errors: 0,
      inputTokens: 10,
      outputTokens: 1,
      cachedTokens: 0,
      costUsd: "1.00",
    });

    const notifier = new CollectingNotifier();
    // June is over and its events no longer occupy this month's ceiling. A job
    // that summed everything would alert forever after one busy month.
    expect(await checkVolumeCeiling(db, staticRouter(notifier), NOW)).toBe(0);
  });

  it("survives a month with 30 days, where a literal day 31 is an invalid date", async () => {
    await seed("free", [{ name: "prod", events: Math.floor(free * 0.85) }]);
    const notifier = new CollectingNotifier();
    // Same trap the budget job hit: Postgres rejects "2026-06-31" outright.
    await expect(
      checkVolumeCeiling(db, staticRouter(notifier), new Date("2026-06-15T12:00:00Z")),
    ).resolves.toBeGreaterThanOrEqual(0);
  });
});
