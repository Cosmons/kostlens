import { beforeEach, describe, expect, it } from "vitest";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { orgPlans, schema, usageDaily, userDaily, type Db } from "@kostlens/db";
import { PLANS, retentionFloorDay } from "@kostlens/shared";
import { createAuth } from "@kostlens/auth";
import { createApp } from "./app.js";
import { projectUuid } from "./test-ids.js";

/**
 * The unattributed share compared against the window before it.
 *
 * Stating the gap answers "how much of this period has no customer on it".
 * It does not answer "did that just get worse", and the second question is the
 * one a regression shows up in: somebody ships a call path that forgets to pass
 * the id, and the share grows on its own while the number is still far too
 * small for the screen to say anything about it.
 *
 * This has its own file because both ways it can lie are about the CALENDAR,
 * and neither of them looks wrong. A previous window reaching past the plan's
 * retention floor reads as zero spend and invents a spike out of a plan limit.
 * A previous window with no spend at all reads as a rise out of nothing, on
 * every project's first month.
 */

let db: Db;
let app: ReturnType<typeof createApp>;
let cookie: string;
let organizationId: string;
/** The public id the API speaks. */
let projectId: string;
/** The UUID the rollup tables need as a foreign key. */
let projectRowId: string;

const MS_PER_DAY = 86_400_000;
const NOW = new Date();
const dayAgo = (days: number) =>
  new Date(NOW.getTime() - days * MS_PER_DAY).toISOString().slice(0, 10);
const shiftDay = (day: string, by: number) =>
  new Date(new Date(`${day}T00:00:00Z`).getTime() + by * MS_PER_DAY).toISOString().slice(0, 10);

function json(body: unknown, withCookie?: string): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/json", ...(withCookie ? { cookie: withCookie } : {}) },
    body: JSON.stringify(body),
  };
}

/** Project spend on a day, whether or not any customer is named on it. */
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

/** The part of that spend a customer id was attached to. */
async function attributed(day: string, endUserId: string, costUsd: string) {
  await db.insert(userDaily).values({
    projectId: projectRowId,
    day,
    endUserId,
    events: 1,
    costUsd,
  });
}

interface Users {
  totalUsd: number;
  unattributedUsd: number;
  previousTotalUsd: number | null;
  previousUnattributedUsd: number | null;
}

const users = async (query: string): Promise<Users> => {
  const res = await app.request(`/v1/projects/${projectId}/users${query}`, {
    headers: { cookie },
  });
  expect(res.status).toBe(200);
  return (await res.json()) as Users;
};

async function setPlan(plan: string) {
  await db
    .insert(orgPlans)
    .values({ organizationId, plan })
    .onConflictDoUpdate({ target: orgPlans.organizationId, set: { plan } });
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
  const auth = createAuth(db, { secret: "test-secret-with-32-characters!!" });
  app = createApp({ db, auth, adminEmails: [] });

  const signUp = await app.request(
    "/api/auth/sign-up/email",
    json({ name: "Owner", email: "owner@gap.test", password: "very-strong-password-123" }),
  );
  cookie = signUp.headers.get("set-cookie")!.split(";")[0]!;

  const orgRes = await app.request(
    "/api/auth/organization/create",
    json({ name: "gap-co", slug: "gap-co" }, cookie),
  );
  const orgBody = (await orgRes.json()) as { id?: string; organization?: { id: string } };
  organizationId = (orgBody.id ?? orgBody.organization?.id)!;
  await setPlan("scale");

  const projectRes = await app.request(
    "/v1/projects",
    json({ name: "prod", organizationId }, cookie),
  );
  projectId = ((await projectRes.json()) as { project: { id: string } }).project.id;
  projectRowId = await projectUuid(db, projectId);
});

describe("the unattributed share against the window before", () => {
  it("measures the window of the same length ending the day before this one", async () => {
    // Previous week: $1,000 spent, $996 of it named, so 0.4% belongs to nobody.
    await spend(dayAgo(10), "1000.00");
    await attributed(dayAgo(10), "cus_1", "996.00");
    // This week: same spend, $986 named, so 1.4%. Nothing on the level rule
    // would say a word about that, and it is a call path that stopped tagging.
    await spend(dayAgo(3), "1000.00");
    await attributed(dayAgo(3), "cus_1", "986.00");

    const body = await users(`?from=${dayAgo(6)}&to=${dayAgo(0)}`);
    expect(body.totalUsd).toBe(1000);
    expect(body.unattributedUsd).toBe(14);
    expect(body.previousTotalUsd).toBe(1000);
    expect(body.previousUnattributedUsd).toBe(4);
  });

  it("does not reach into the window before the one being read", async () => {
    // The day BEFORE the previous window. A comparison that swallowed it would
    // report a previous total of $1,300 and a share that never existed.
    await spend(dayAgo(14), "300.00");
    await spend(dayAgo(10), "1000.00");
    await attributed(dayAgo(10), "cus_1", "996.00");
    await spend(dayAgo(3), "1000.00");

    const body = await users(`?from=${dayAgo(6)}&to=${dayAgo(0)}`);
    expect(body.previousTotalUsd).toBe(1000);
  });

  it("has nothing to compare against on an unbounded period", async () => {
    await spend(dayAgo(3), "1000.00");
    const body = await users("");
    // "All time" has no window before it. Null is the answer, and inventing a
    // zero there would print a rise from nothing on every project.
    expect(body.previousTotalUsd).toBeNull();
    expect(body.previousUnattributedUsd).toBeNull();
  });

  it("has nothing to compare against when the window before had no spend", async () => {
    await spend(dayAgo(3), "1000.00");
    await attributed(dayAgo(3), "cus_1", "986.00");
    const body = await users(`?from=${dayAgo(6)}&to=${dayAgo(0)}`);
    expect(body.unattributedUsd).toBe(14);
    // 0/0 is not zero percent, it is no answer. A project's first month must
    // not report a regression.
    expect(body.previousTotalUsd).toBeNull();
    expect(body.previousUnattributedUsd).toBeNull();
  });

  it("refuses to compare against days the plan cannot read", async () => {
    /**
     * The dangerous one, and the reason this is not just arithmetic.
     *
     * On a short retention window the previous period sits outside what the
     * plan is allowed to see. Querying it anyway would leak history the plan
     * does not buy; querying it WITH the floor applied returns zero, which
     * reads as a period where everything was attributed, so the screen invents
     * a spike out of a plan limit, on the plan least able to tell the
     * difference.
     *
     * The floor comes from the same function the API uses. A test that
     * rederived the calendar rule here would be a copy of it that goes stale.
     */
    await setPlan("free");
    const floor = retentionFloorDay(PLANS.free.retentionDays, NOW)!;
    expect(floor).not.toBeNull();

    // Real spend on both sides, so the null below is the guard and not an
    // empty database.
    await spend(shiftDay(floor, -3), "1000.00");
    await attributed(shiftDay(floor, -3), "cus_1", "1000.00");
    await spend(floor, "1000.00");
    await attributed(floor, "cus_1", "900.00");

    const body = await users(`?from=${floor}&to=${shiftDay(floor, 2)}`);
    expect(body.totalUsd).toBe(1000);
    expect(body.previousTotalUsd).toBeNull();
    expect(body.previousUnattributedUsd).toBeNull();
  });
});
