import { beforeAll, describe, expect, it } from "vitest";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { orgPlans, schema, usageDaily, type Db } from "@kostlens/db";
import { createAuth } from "@kostlens/auth";
import { createApp } from "./app.js";
import { projectUuid } from "./test-ids.js";

/**
 * THE PLAN'S WINDOW IS ABOUT READING, not about storage.
 *
 * The daily aggregations are never deleted, on purpose: whoever subscribes gets their
 * whole history back immediately. So what separates the plans cannot be what exists in
 * the database, it has to be how far the query can see.
 *
 * This has its own test because the defect is SILENT. Without the floor, every
 * endpoint keeps answering 200 with a nice number; what breaks is the product, which
 * starts giving away on Free the history only a paid plan buys. No screen turns red,
 * nobody notices, and the difference between the plans evaporates.
 */

let db: Db;
let app: ReturnType<typeof createApp>;
let cookie: string;
let organizationId: string;
let projectId: string;

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date();
const dayAgo = (days: number) => new Date(NOW.getTime() - days * DAY_MS).toISOString().slice(0, 10);

/** Today, inside every window. */
const TODAY = dayAgo(0);
/**
 * Outside Free's 7 days, inside Pro's 90, and in a CLOSED calendar month.
 *
 * This used to be `dayAgo(30)` and it was a bomb with a date on it: every test
 * below reads `LAST_MONTH.slice(0, 7)` as a MONTH key, and on the 31st of a
 * 31-day month a 30-day step lands on the 1st of the SAME month. The window
 * never hides the current month, so five tests went red on a day nobody had
 * touched the code. Anchoring to the middle of the previous month keeps the
 * distance between 15 and 46 days, which is outside 7 and inside 90 always.
 */
const LAST_MONTH = (() => {
  const d = new Date(Date.UTC(NOW.getUTCFullYear(), NOW.getUTCMonth() - 1, 15));
  return d.toISOString().slice(0, 10);
})();

function json(body: unknown, withCookie?: string): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/json", ...(withCookie ? { cookie: withCookie } : {}) },
    body: JSON.stringify(body),
  };
}

async function setPlan(plan: string, extra: Record<string, unknown> = {}) {
  await db
    .insert(orgPlans)
    .values({ organizationId, plan, ...extra })
    .onConflictDoUpdate({
      target: orgPlans.organizationId,
      set: { plan, previousPlan: null, downgradedAt: null, ...extra },
    });
}

/** The current month's total the dashboard returns, through the screen's real path. */
async function overviewTotal(month: string): Promise<number> {
  const res = await app.request(`/v1/projects/${projectId}/overview?month=${month}`, {
    headers: { cookie },
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { monthToDateUsd: number }).monthToDateUsd;
}

beforeAll(async () => {
  const pglite = drizzle(new PGlite(), { schema });
  await migrate(pglite, {
    migrationsFolder: path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../../packages/db/drizzle",
    ),
  });
  db = pglite as unknown as Db;

  const auth = createAuth(db, { secret: "test-secret-with-32-characters!!" });
  app = createApp({ db, auth });

  const signUp = await app.request(
    "/api/auth/sign-up/email",
    json({ name: "rita", email: "rita@retention.test", password: "very-strong-password-123" }),
  );
  cookie = signUp.headers.get("set-cookie")!.split(";")[0]!;

  const orgRes = await app.request(
    "/api/auth/organization/create",
    json({ name: "ret-co", slug: "ret-co" }, cookie),
  );
  const orgBody = (await orgRes.json()) as { id?: string; organization?: { id: string } };
  organizationId = (orgBody.id ?? orgBody.organization?.id)!;

  const projectRes = await app.request(
    "/v1/projects",
    json({ name: "ret-app", organizationId }, cookie),
  );
  projectId = ((await projectRes.json()) as { project: { id: string } }).project.id;
  const projectRow = await projectUuid(db, projectId);

  const row = {
    projectId: projectRow,
    provider: "openai",
    model: "gpt-any",
    feature: "",
    events: 1,
    errors: 0,
    inputTokens: 1000,
    outputTokens: 100,
    cachedTokens: 0,
  };
  await db.insert(usageDaily).values({ ...row, day: TODAY, costUsd: "1.00000000" });
  await db.insert(usageDaily).values({ ...row, day: LAST_MONTH, costUsd: "50.00000000" });
});

describe("history window by plan", () => {
  it("hides a closed month from Free without deleting anything", async () => {
    await setPlan("free");
    expect(await overviewTotal(TODAY.slice(0, 7))).toBe(1);
    expect(await overviewTotal(LAST_MONTH.slice(0, 7))).toBe(0);

    // The data is still in the database: the difference is in the reading, which is
    // why subscribing returns the history immediately, with nothing resent.
    const stored = await db.select().from(usageDaily);
    expect(stored).toHaveLength(2);
  });

  it("returns the history as soon as the org becomes paid", async () => {
    await setPlan("pro");
    expect(await overviewTotal(LAST_MONTH.slice(0, 7))).toBe(50);
  });

  it("keeps the old window during the downgrade grace period", async () => {
    // The grace period exists so a declined card does not destroy data. It would be
    // half a promise if it kept what the person cannot see: during it, the previous
    // plan's history still OPENS.
    await setPlan("free", { previousPlan: "pro", downgradedAt: new Date(NOW.getTime() - DAY_MS) });
    expect(await overviewTotal(LAST_MONTH.slice(0, 7))).toBe(50);
  });

  it("applies the new window once the grace period expires", async () => {
    await setPlan("free", {
      previousPlan: "pro",
      downgradedAt: new Date(NOW.getTime() - 31 * DAY_MS),
    });
    expect(await overviewTotal(LAST_MONTH.slice(0, 7))).toBe(0);
    expect(await overviewTotal(TODAY.slice(0, 7))).toBe(1);
  });

  it("also gates cost per customer, the request list and the simulator", async () => {
    // The floor has to apply at EVERY door that reads history. One without it hands
    // over the whole period by another route, and the plan becomes decoration.
    await db.delete(orgPlans).where(eq(orgPlans.organizationId, organizationId));

    const breakdown = await app.request(
      `/v1/projects/${projectId}/breakdown?by=day&from=${LAST_MONTH}&to=${TODAY}`,
      { headers: { cookie } },
    );
    const rows = ((await breakdown.json()) as { rows: { key: string }[] }).rows;
    expect(rows.map((r) => r.key)).toEqual([TODAY]);

    const simulate = await app.request(
      `/v1/projects/${projectId}/simulate?from=${LAST_MONTH}&to=${TODAY}`,
      { headers: { cookie } },
    );
    const simulated = ((await simulate.json()) as { rows: { costUsd: number }[] }).rows;
    expect(simulated.reduce((sum, r) => sum + r.costUsd, 0)).toBe(1);
  });
});
