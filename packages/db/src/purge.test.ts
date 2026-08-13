import { beforeEach, describe, expect, it } from "vitest";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import {
  alerts,
  apiKeys,
  auditLog,
  budgets,
  deploys,
  events,
  importedUsageDaily,
  modelPrices,
  monthCloses,
  orgPlans,
  projects,
  providerConnections,
  subscriptions,
  usageDaily,
  userDaily,
  schema,
  type Db,
} from "./index.js";
import { member, organization, user } from "./auth-schema.js";
import { purgeOrg, purgeUserOrgs } from "./purge.js";

/**
 * Account deletion never had a test, and that is how two leaks survived: the
 * Stripe subscription kept charging, and the customer's negotiated rate stayed
 * orphaned in the database forever.
 *
 * The main check here deliberately does NOT list tables by hand: it asks the
 * database itself which tables have a `project_id` and requires that none of
 * them left a row behind.
 *
 * That was written as "a new table joins the coverage on its own", and it was
 * half true, which is the worse half. A new table joined the COUNT on its own
 * and skipped the SEED, and an empty table leaves nothing behind whatever the
 * code does. Two tables reached production that way. The first test below is
 * what closes it: the seed has to cover the same list the count reads.
 */
let db: Db;
const ORG = "test-org";
let projectId: string;

beforeEach(async () => {
  const pglite = drizzle(new PGlite(), { schema });
  await migrate(pglite, {
    migrationsFolder: path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../drizzle"),
  });
  db = pglite as unknown as Db;

  await db.insert(organization).values({ id: ORG, name: "Acme", slug: "acme", createdAt: new Date() });
  const [p] = await db
    .insert(projects)
    .values({ name: "app", organizationId: ORG })
    .returning({ id: projects.id });
  projectId = p!.id;

  const [k] = await db
    .insert(apiKeys)
    .values({ projectId, keyHash: "hash", label: "prod" })
    .returning({ id: apiKeys.id });

  await db.insert(events).values({
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    projectId,
    apiKeyId: k!.id,
    ts: new Date("2026-07-01T00:00:00Z"),
    provider: "openai",
    model: "gpt-4o",
    operation: "chat",
    inputTokens: 10,
    outputTokens: 2,
    cachedTokens: 0,
    reasoningTokens: 0,
    status: "ok",
    costUsd: "0.001",
    priceUnknown: false,
    tags: {},
  });
  await db.insert(usageDaily).values({
    projectId, day: "2026-07-01", provider: "openai", model: "gpt-4o", feature: "",
    inputTokens: 10, outputTokens: 2, cachedTokens: 0,
    events: 1, errors: 0, costUsd: "0.001",
  });
  await db.insert(userDaily).values({
    projectId, day: "2026-07-01", endUserId: "ana@company.com",
    events: 1, costUsd: "0.001",
  });
  await db.insert(importedUsageDaily).values({
    connectionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", projectId,
    day: "2026-07-01", provider: "openai", model: "gpt-4o", endUserId: "",
    inputTokens: 1, outputTokens: 1, cachedTokens: 0, costUsd: "0.5", priceUnknown: false,
  });
  await db.insert(providerConnections).values({
    projectId, provider: "openai", encryptedKey: "v1:ciphertext", label: "account",
  });
  await db.insert(budgets).values({ projectId, monthlyLimitUsd: "100" });
  await db.insert(alerts).values({
    projectId, kind: "budget_80", dedupeKey: "budget_80|2026-07", title: "80%", body: "...",
  });
  await db.insert(deploys).values({ projectId, ts: new Date(), sha: "abc", label: "v1" });
  // A declared flat subscription, and a signed-off month. Both hang off the
  // project through ON DELETE CASCADE rather than through the list in
  // purge.ts, and both were invisible to this test until they were seeded
  // here: an empty table leaves no rows behind no matter what the code does.
  await db.insert(subscriptions).values({
    projectId, label: "Claude Max", seats: 3, monthlyUsdPerSeat: "100.00",
  });
  await db.insert(monthCloses).values({
    projectId, month: "2026-07", provider: "openai",
    trackedUsd: "4210.00", reportedUsd: "4200.00", deltaUsd: "10.00",
    closedBy: "ana@acme.test",
  });
  await db.insert(orgPlans).values({
    organizationId: ORG, plan: "pro", stripeCustomerId: "cus_1", stripeSubscriptionId: "sub_1",
  });
  // Carries a project_id and is deliberately NOT purged with the project, only
  // with the organization. Seeded so the coverage check below sees it, and so
  // that the org-level purge is proved to take it.
  await db.insert(auditLog).values({
    organizationId: ORG, projectId, actorEmail: "ana@acme.test",
    action: "project.created", target: "app",
  });
  // THIS customer's negotiated rate, and the public catalog rate beside it.
  await db.insert(modelPrices).values([
    {
      projectId, provider: "openai", model: "gpt-4o",
      inputPerMTok: "1.11", outputPerMTok: "2.22",
      effectiveFrom: new Date("2026-01-01T00:00:00Z"),
    },
    {
      provider: "openai", model: "gpt-4o",
      inputPerMTok: "2.5", outputPerMTok: "10",
      effectiveFrom: new Date("2026-01-01T00:00:00Z"),
    },
  ]);
});

/** Every table in the schema carrying a project_id, asked of the database. */
async function tablesWithProjectId(): Promise<string[]> {
  const { rows } = (await db.execute(sql`
    SELECT table_name FROM information_schema.columns
     WHERE table_schema = 'public' AND column_name = 'project_id'
  `)) as unknown as { rows: { table_name: string }[] };
  return rows.map((r) => r.table_name).sort();
}

/** Of those, the ones still holding a row for this project. */
async function leftoverRows(): Promise<Record<string, number>> {
  const left: Record<string, number> = {};
  for (const table of await tablesWithProjectId()) {
    const r = (await db.execute(
      sql.raw(`SELECT count(*)::int AS n FROM "${table}" WHERE project_id = '${projectId}'`),
    )) as unknown as { rows: { n: number }[] };
    if (r.rows[0]!.n > 0) left[table] = r.rows[0]!.n;
  }
  return left;
}

describe("purgeOrg", () => {
  /**
   * The check that makes the one below mean anything.
   *
   * "Not one row left behind" is trivially true for a table that never had a
   * row, so asking the database for the table list was only half the job: a
   * new table joined the COUNT on its own and skipped the SEED, and passed
   * without ever being deleted. That is exactly what happened to month_closes
   * and subscriptions, which reached production covered by nothing but an
   * ON DELETE CASCADE nobody had verified.
   *
   * So the seed has to be complete too, and this is what says so. Adding a
   * table with a project_id now fails here, by name, until somebody seeds it.
   */
  it("seeds every table the purge has to account for", async () => {
    expect(Object.keys(await leftoverRows()).sort()).toEqual(await tablesWithProjectId());
  });

  it("leaves not one row behind in ANY table with a project_id", async () => {
    // This is the check that would have caught the negotiated rate going orphan.
    await purgeOrg(db, ORG);
    expect(await leftoverRows()).toEqual({});
  });

  it("deletes the customer's rate and PRESERVES the public catalog", async () => {
    await purgeOrg(db, ORG);
    const prices = await db.select().from(modelPrices);
    expect(prices).toHaveLength(1);
    expect(prices[0]!.projectId).toBeNull();
    expect(Number(prices[0]!.inputPerMTok)).toBe(2.5);
  });

  it("takes the plan, the org and the memberships with it", async () => {
    await purgeOrg(db, ORG);
    expect(await db.select().from(orgPlans)).toHaveLength(0);
    expect(await db.select().from(organization)).toHaveLength(0);
    expect(await db.select().from(member)).toHaveLength(0);
  });
});

describe("purgeUserOrgs", () => {
  beforeEach(async () => {
    await db.insert(user).values({
      id: "user-1", name: "Ana", email: "ana@company.com", emailVerified: true,
      createdAt: new Date(), updatedAt: new Date(),
    });
    await db.insert(member).values({
      id: "m1", organizationId: ORG, userId: "user-1", role: "owner", createdAt: new Date(),
    });
  });

  it("tells billing BEFORE deleting, while the subscription id still exists", async () => {
    // After the purge the row holding stripeSubscriptionId is already gone, and
    // the customer's card would keep being charged with no record at all.
    const seen: { orgId: string; subscriptionStillInDb: string | null }[] = [];
    await purgeUserOrgs(db, "user-1", async (orgId) => {
      const [row] = await db.select().from(orgPlans);
      seen.push({ orgId, subscriptionStillInDb: row?.stripeSubscriptionId ?? null });
    });

    expect(seen).toEqual([{ orgId: ORG, subscriptionStillInDb: "sub_1" }]);
    expect(await db.select().from(organization)).toHaveLength(0);
  });

  it("when other members remain, the org stays and only the membership goes", async () => {
    await db.insert(user).values({
      id: "user-2", name: "Bruno", email: "bruno@company.com", emailVerified: true,
      createdAt: new Date(), updatedAt: new Date(),
    });
    await db.insert(member).values({
      id: "m2", organizationId: ORG, userId: "user-2", role: "member", createdAt: new Date(),
    });

    const calls: string[] = [];
    const { purgedOrgs } = await purgeUserOrgs(db, "user-1", async (o) => {
      calls.push(o);
    });

    expect(purgedOrgs).toBe(0);
    expect(calls).toEqual([]); // must not cancel the subscription of who stays
    expect(await db.select().from(organization)).toHaveLength(1);
    // and whoever remains becomes owner, or the org has nobody to manage billing
    const [remaining] = await db.select().from(member);
    expect(remaining).toMatchObject({ userId: "user-2", role: "owner" });
  });
});
