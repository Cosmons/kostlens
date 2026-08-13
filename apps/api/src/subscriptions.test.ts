import { beforeEach, describe, expect, it } from "vitest";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { eq } from "drizzle-orm";
import { member, orgPlans, schema, subscriptions, usageDaily, user, type Db } from "@kostlens/db";
import { createAuth } from "@kostlens/auth";
import { createApp } from "./app.js";
import { projectUuid } from "./test-ids.js";

/**
 * Flat subscriptions: the declaration that stops the dashboard presenting
 * per-token equivalents as money owed.
 *
 * The thing under test is not arithmetic, it is whether the two numbers stay
 * SEPARATE. A bug here does not crash anything; it puts a figure on screen that
 * looks like a bill and is not one, which is the single failure this product
 * cannot recover from.
 */

let db: Db;
let app: ReturnType<typeof createApp>;
let cookie: string;
let memberCookie: string;
let organizationId: string;
let projectId: string;
let projectRowId: string;

function json(body: unknown, withCookie?: string, method = "POST"): RequestInit {
  return {
    method,
    headers: { "content-type": "application/json", ...(withCookie ? { cookie: withCookie } : {}) },
    body: JSON.stringify(body),
  };
}

const signUp = async (email: string) => {
  const res = await app.request(
    "/api/auth/sign-up/email",
    json({ name: email, email, password: "very-strong-password-123" }),
  );
  return res.headers.get("set-cookie")!.split(";")[0]!;
};

const add = (body: unknown, who = cookie) =>
  app.request(`/v1/projects/${projectId}/subscriptions`, json(body, who));

const list = async (who = cookie) => {
  const res = await app.request(`/v1/projects/${projectId}/subscriptions`, {
    headers: { cookie: who },
  });
  return (await res.json()) as { subscriptions: { id: string; label: string }[] };
};

const overview = async () => {
  const res = await app.request(`/v1/projects/${projectId}/overview`, {
    headers: { cookie },
  });
  return (await res.json()) as {
    monthToDateUsd: number;
    subscriptionMonthlyUsd: number;
    subscriptionSeats: number;
  };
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

  cookie = await signUp("owner@subs.test");
  memberCookie = await signUp("member@subs.test");

  const orgRes = await app.request(
    "/api/auth/organization/create",
    json({ name: "subs-co", slug: "subs-co" }, cookie),
  );
  const orgBody = (await orgRes.json()) as { id?: string; organization?: { id: string } };
  organizationId = (orgBody.id ?? orgBody.organization?.id)!;
  await db
    .insert(orgPlans)
    .values({ organizationId, plan: "pro" })
    .onConflictDoUpdate({ target: orgPlans.organizationId, set: { plan: "pro" } });

  const projectRes = await app.request(
    "/v1/projects",
    json({ name: "prod", organizationId }, cookie),
  );
  projectId = ((await projectRes.json()) as { project: { id: string } }).project.id;
  projectRowId = await projectUuid(db, projectId);
});

describe("declaring a flat subscription", () => {
  it("stores seats and the per-seat price, and totals them on the overview", async () => {
    expect((await add({ label: "Claude Max", seats: 4, monthlyUsdPerSeat: 200 })).status).toBe(200);

    const o = await overview();
    expect(o.subscriptionMonthlyUsd).toBe(800);
    expect(o.subscriptionSeats).toBe(4);
  });

  it("adds up several subscriptions on one project", async () => {
    await add({ label: "Claude Max", seats: 2, monthlyUsdPerSeat: 200 });
    await add({ label: "Cursor Pro", seats: 3, monthlyUsdPerSeat: 20 });

    const o = await overview();
    expect(o.subscriptionMonthlyUsd).toBe(460);
    expect(o.subscriptionSeats).toBe(5);
  });

  it("keeps the flat cost SEPARATE from tracked per-token spend", async () => {
    /**
     * The property the whole feature exists for. Declaring what the seats cost
     * must never touch what the calls are priced at: one is money, the other is
     * what that usage would have cost on the API, and the moment they are added
     * together the number becomes meaningless in both directions.
     */
    const today = new Date().toISOString().slice(0, 10);
    await db.insert(usageDaily).values({
      projectId: projectRowId,
      day: today,
      provider: "anthropic",
      model: "claude-opus-5",
      feature: "",
      events: 10,
      errors: 0,
      inputTokens: 1000,
      outputTokens: 100,
      cachedTokens: 0,
      costUsd: "467.79",
    });

    const before = await overview();
    expect(before.monthToDateUsd).toBe(467.79);

    await add({ label: "Claude Max", seats: 1, monthlyUsdPerSeat: 200 });

    const after = await overview();
    expect(after.monthToDateUsd).toBe(467.79);
    expect(after.subscriptionMonthlyUsd).toBe(200);
  });

  it("reports zero when nothing is declared, so the card can stay hidden", async () => {
    const o = await overview();
    expect(o.subscriptionMonthlyUsd).toBe(0);
    expect(o.subscriptionSeats).toBe(0);
  });

  it("removes one without touching the others", async () => {
    await add({ label: "Claude Max", seats: 1, monthlyUsdPerSeat: 200 });
    const created = await add({ label: "Cursor Pro", seats: 1, monthlyUsdPerSeat: 20 });
    const { subscription } = (await created.json()) as { subscription: { id: string } };

    const res = await app.request(
      `/v1/projects/${projectId}/subscriptions/${subscription.id}`,
      { method: "DELETE", headers: { cookie } },
    );
    expect(res.status).toBe(200);

    const { subscriptions: left } = await list();
    expect(left).toHaveLength(1);
    expect(left[0]?.label).toBe("Claude Max");
  });

  it("refuses an id belonging to another project", async () => {
    // Without scoping the delete by project, an id from anywhere would remove a
    // row the caller has no business touching.
    const other = await app.request(
      "/v1/projects",
      json({ name: "staging", organizationId }, cookie),
    );
    const otherId = ((await other.json()) as { project: { id: string } }).project.id;
    const created = await add({ label: "Claude Max", seats: 1, monthlyUsdPerSeat: 200 });
    const { subscription } = (await created.json()) as { subscription: { id: string } };

    const res = await app.request(`/v1/projects/${otherId}/subscriptions/${subscription.id}`, {
      method: "DELETE",
      headers: { cookie },
    });
    expect(res.status).toBe(404);
    expect(await db.select().from(subscriptions)).toHaveLength(1);
  });

  it("rejects nonsense that would swamp every ratio on the screen", async () => {
    for (const body of [
      { label: "x", seats: 0, monthlyUsdPerSeat: 10 },
      { label: "x", seats: -1, monthlyUsdPerSeat: 10 },
      { label: "x", seats: 1.5, monthlyUsdPerSeat: 10 },
      { label: "x", seats: 99_999, monthlyUsdPerSeat: 10 },
      { label: "x", seats: 1, monthlyUsdPerSeat: -5 },
      { label: "", seats: 1, monthlyUsdPerSeat: 10 },
    ]) {
      expect((await add(body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(await db.select().from(subscriptions)).toHaveLength(0);
  });

  it("accepts a free seat, because zero is a plan people are really on", async () => {
    // A seat on someone else's plan, or a trial. Not an error to refuse.
    expect((await add({ label: "Trial", seats: 1, monthlyUsdPerSeat: 0 })).status).toBe(200);
  });
});

describe("who may declare one", () => {
  beforeEach(async () => {
    const [who] = await db
      .select({ id: user.id })
      .from(user)
      .where(eq(user.email, "member@subs.test"));
    await db.insert(member).values({
      id: "m-sub",
      organizationId,
      userId: who!.id,
      role: "member",
      createdAt: new Date(),
    });
  });

  it("lets any member READ what the team pays", async () => {
    await add({ label: "Claude Max", seats: 1, monthlyUsdPerSeat: 200 });
    const { subscriptions: rows } = await list(memberCookie);
    expect(rows).toHaveLength(1);
  });

  it("refuses a plain member the WRITE, like budgets and negotiated rates", async () => {
    // Same bar as the budget: the number changes how every other figure on the
    // Overview should be read, so it is not a settings tweak.
    expect((await add({ label: "x", seats: 1, monthlyUsdPerSeat: 1 }, memberCookie)).status).toBe(
      404,
    );
    expect(await db.select().from(subscriptions)).toHaveLength(0);
  });
});
