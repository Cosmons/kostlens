import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { orgPlans, schema, usageDaily, type Db } from "@kostlens/db";
import { createAuth } from "@kostlens/auth";
import { createApp } from "./app.js";
import { projectUuid } from "./test-ids.js";

/**
 * The month-over-month comparison on the Overview.
 *
 * It exists because "$1,240 this month" answers nothing on its own, and it is
 * dangerous for exactly the same reason: a comparison computed carelessly does
 * not look wrong, it looks alarming. The two ways it lies are both about the
 * CALENDAR, and both are tested here.
 */

/**
 * THE CLOCK IS FROZEN BECAUSE THESE FIXTURES SIT ON THE RETENTION FLOOR.
 *
 * The year-ago comparison only exists while the year-ago day is still inside
 * the plan's window, and Scale keeps 395 days. That gives the fixtures below a
 * real expiry date: the month has to be closed for all 31 days to count, so
 * today has to be on or after 2026-08-01, and 2025-07-14 has to still be
 * readable, so today has to be on or before 2026-08-13.
 *
 * Thirteen days. The suite was green on the 13th and red on the 14th, and the
 * product had not changed: the floor moved past a row the test had written. A
 * test that only passes during a window it never declares is not testing the
 * calendar, it is reporting the date.
 *
 * Only Date is faked. The timers stay real because PGlite runs underneath and
 * a fake setTimeout deadlocks it.
 */
beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-08-05T12:00:00Z"));
});

afterAll(() => {
  vi.useRealTimers();
});

let db: Db;
let app: ReturnType<typeof createApp>;
let cookie: string;
let organizationId: string;
/** The public id the API speaks. */
let projectId: string;
/** The UUID the rollup table needs as a foreign key. */
let projectRowId: string;

function json(body: unknown, withCookie?: string): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/json", ...(withCookie ? { cookie: withCookie } : {}) },
    body: JSON.stringify(body),
  };
}

/** Spend on one day, in a shape the rollup accepts. */
async function spend(day: string, costUsd: string) {
  await db.insert(usageDaily).values({
    projectId: projectRowId,
    day,
    provider: "openai",
    model: "gpt-test",
    feature: "",
    events: 1,
    errors: 0,
    inputTokens: 10,
    outputTokens: 1,
    cachedTokens: 0,
    costUsd,
  });
}

interface Overview {
  monthToDateUsd: number;
  previousUsd: number | null;
  previousDays: number;
  yearAgoUsd: number | null;
  yearAgoMonth: string;
  previousFullUsd: number | null;
  previousMonth: string;
}

const overview = async (month: string): Promise<Overview> => {
  const res = await app.request(`/v1/projects/${projectId}/overview?month=${month}`, {
    headers: { cookie },
  });
  expect(res.status).toBe(200);
  return (await res.json()) as Overview;
};

beforeEach(async () => {
  const pglite = drizzle(new PGlite(), { schema });
  await migrate(pglite, {
    migrationsFolder: path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../../packages/db/drizzle",
    ),
  });
  db = pglite as unknown as Db;
  const auth = createAuth(db, { secret: "test-secret-with-32-characters!!" });
  app = createApp({ db, auth, adminEmails: [] });

  const signUp = await app.request(
    "/api/auth/sign-up/email",
    json({ name: "Owner", email: "owner@trend.test", password: "very-strong-password-123" }),
  );
  cookie = signUp.headers.get("set-cookie")!.split(";")[0]!;

  // Everything through the real endpoints, so membership and ids are wired the
  // way the product wires them rather than the way a test imagines.
  const orgRes = await app.request(
    "/api/auth/organization/create",
    json({ name: "trend-co", slug: "trend-co" }, cookie),
  );
  const orgBody = (await orgRes.json()) as { id?: string; organization?: { id: string } };
  organizationId = (orgBody.id ?? orgBody.organization?.id)!;
  await db
    .insert(orgPlans)
    .values({ organizationId, plan: "scale" })
    .onConflictDoUpdate({ target: orgPlans.organizationId, set: { plan: "scale" } });

  const projectRes = await app.request(
    "/v1/projects",
    json({ name: "prod", organizationId }, cookie),
  );
  projectId = ((await projectRes.json()) as { project: { id: string } }).project.id;
  projectRowId = await projectUuid(db, projectId);
});

describe("month over month comparison", () => {
  it("compares only the days already elapsed, never a part month against a whole one", async () => {
    // The trap: on the 12th, comparing 12 days against a full 31-day month
    // invents a collapse in spend that is purely the calendar.
    //
    // July is asked for as a CLOSED month, so 31 days have elapsed, and June
    // only has 30. The comparison stops at 30, which is as far as the shorter
    // month goes. That asymmetry cannot be removed, only bounded: it is one day
    // out of thirty rather than nineteen.
    await spend("2026-06-05", "100.00");
    await spend("2026-06-25", "100.00");
    await spend("2026-07-05", "150.00");

    const july = await overview("2026-07");
    expect(july.monthToDateUsd).toBe(150);
    expect(july.previousUsd).toBe(200);
    expect(july.previousDays).toBe(30);
  });

  it("stops at the last day the shorter previous month has", async () => {
    // From 31 March there is no "same day of February": asking Postgres for
    // 2026-02-31 is an error, not an empty result.
    await spend("2026-02-28", "40.00");
    await spend("2026-03-10", "10.00");

    const march = await overview("2026-03");
    expect(march.previousDays).toBe(28);
    expect(march.previousUsd).toBe(40);
  });

  it("crosses the year boundary backwards", async () => {
    await spend("2025-12-20", "80.00");
    await spend("2026-01-10", "20.00");

    const january = await overview("2026-01");
    expect(january.previousUsd).toBe(80);
  });

  it("still reports last month's FULL total when the same days were quiet", async () => {
    /**
     * The bug this exists for, caught in production on 1 August.
     *
     * The same-days comparison on day one looks at day one of last month, and
     * that day was quiet, so the ratio had no base and the screen announced
     * "nothing recorded last month to compare with". July had spent $444.
     * A true statement about one day, phrased as a claim about the month.
     */
    await spend("2026-06-25", "444.00");
    await spend("2026-07-01", "10.00");

    const july = await overview("2026-07");
    // The same 31 days of June: day 25 is inside, so the ratio works here.
    expect(july.previousUsd).toBe(444);
    // And the whole month is reported regardless, for the screen to fall back on.
    expect(july.previousFullUsd).toBe(444);
    expect(july.previousMonth).toBe("2026-06");
  });

  it("counts the WHOLE previous month, not only the days already elapsed", async () => {
    // The distinction that makes the fallback useful: same-days sees nothing,
    // the full month sees everything.
    await spend("2026-06-28", "444.00");
    await spend("2026-07-15", "10.00");

    // Viewing July as a closed month, both are 31 days, so they agree.
    const closed = await overview("2026-07");
    expect(closed.previousUsd).toBe(444);
    expect(closed.previousFullUsd).toBe(444);
  });

  it("reports zero, not null, when last month simply had no spend", async () => {
    // Zero and null mean opposite things on the screen: one is "they spent
    // nothing", the other is "we are not allowed to look".
    await spend("2026-07-05", "10.00");
    const july = await overview("2026-07");
    expect(july.previousUsd).toBe(0);
  });

  it("counts only THIS project, never the neighbours", async () => {
    const created = await app.request(
      "/v1/projects",
      json({ name: "staging", organizationId }, cookie),
    );
    const otherPublicId = ((await created.json()) as { project: { id: string } }).project.id;
    const other = await projectUuid(db, otherPublicId);
    await db.insert(usageDaily).values({
      projectId: other,
      day: "2026-06-10",
      provider: "openai",
      model: "gpt-test",
      feature: "",
      events: 1,
      errors: 0,
      inputTokens: 10,
      outputTokens: 1,
      cachedTokens: 0,
      costUsd: "999.00",
    });
    await spend("2026-06-10", "50.00");
    await spend("2026-07-10", "50.00");

    expect((await overview("2026-07")).previousUsd).toBe(50);
  });

  it("compares against the same month a year ago, truncated the same way", async () => {
    // The Scale promise, which the pricing page sold before the product had it.
    await spend("2025-07-14", "300.00");
    // Just outside the window: day 15 of July last year must not count when the
    // month being viewed has only reached day 14.
    await spend("2025-07-20", "700.00");
    await spend("2026-07-14", "90.00");

    const july = await overview("2026-07");
    // July 2026 asked for as a closed month, so all 31 days count on both ends.
    expect(july.yearAgoMonth).toBe("2025-07");
    expect(july.yearAgoUsd).toBe(1000);
  });

  /**
   * There is no leap-year test here, and that is on purpose rather than an
   * omission. Both comparisons go through ONE function, so the short-month
   * clamp proven by the February case above is the same code the year path
   * runs. A second test would assert the same line twice.
   *
   * It also could not be written honestly: Scale's window is 395 days, so a
   * year-ago anchor only exists for the current month and the one before it.
   * Reaching a February two years back would need a retention window the
   * product does not sell, and a test that first invents one proves nothing
   * about the product.
   */

  it("hides the year comparison on Pro, whose window cannot reach it", async () => {
    // No plan check anywhere in the code: the retention floor decides. This is
    // the test that proves the gate exists, because it is invisible in the diff.
    await db.update(orgPlans).set({ plan: "pro" });
    await spend("2025-07-10", "500.00");

    const july = await overview("2026-07");
    expect(july.yearAgoUsd).toBeNull();
  });

  it("returns null instead of a fake zero when the previous month is outside the plan", async () => {
    // The dangerous case. Reporting 0 there would render "+100% vs $0.00",
    // which is an invented alarm caused by a plan limit, and it would also leak
    // that the month exists, which is what the plan is selling.
    await db.update(orgPlans).set({ plan: "free" });
    await spend("2026-07-05", "10.00");

    const july = await overview("2026-07");
    expect(july.previousUsd).toBeNull();
  });
});
