import { beforeAll, describe, expect, it } from "vitest";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { eq } from "drizzle-orm";
import {
  apiKeys,
  events,
  findPriceAt,
  invitation,
  member,
  modelPrices,
  orgPlans,
  organization,
  projects,
  schema,
  usageDaily,
  type Db,
} from "@kostlens/db";
import { createAuth } from "@kostlens/auth";
import { createApp } from "./app.js";
import { projectUuid } from "./test-ids.js";

/** Second round of pre-launch audit fixes: cross-site writes and org purge. */

let db: Db;
let app: ReturnType<typeof createApp>;

const PASSWORD = "very-strong-password-123";
const APP_ORIGIN = "https://app.kostlens.com";

function json(body: unknown, headers: Record<string, string> = {}): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  };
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
  app = createApp({ db, auth, appOrigin: APP_ORIGIN });
});

async function signUp(email: string): Promise<string> {
  const res = await app.request(
    "/api/auth/sign-up/email",
    json({ name: email.split("@")[0], email, password: PASSWORD }),
  );
  expect(res.status).toBe(200);
  return res.headers.get("set-cookie")!.split(";")[0]!;
}

describe("cross-site write guard", () => {
  it("rejects a write carrying a foreign Origin", async () => {
    const cookie = await signUp("origin@kostlens.test");
    const res = await app.request(
      "/v1/projects",
      json({ name: "x", organizationId: "org" }, { cookie, origin: "https://evil.example" }),
    );
    expect(res.status).toBe(403);
  });

  it("also blocks another kostlens.com subdomain (sameSite=lax would not)", async () => {
    const cookie = await signUp("subdomain@kostlens.test");
    const res = await app.request(
      "/v1/projects",
      json({ name: "x", organizationId: "org" }, { cookie, origin: "https://kostlens.com" }),
    );
    expect(res.status).toBe(403);
  });

  it("allows the dashboard's own origin and requests with no Origin", async () => {
    const cookie = await signUp("allowed@kostlens.test");
    const headerSets: Record<string, string>[] = [{ cookie, origin: APP_ORIGIN }, { cookie }];
    for (const headers of headerSets) {
      const res = await app.request("/v1/projects", json({ name: "" }, headers));
      expect(res.status).not.toBe(403); // 400 for the empty name - reached the handler
    }
  });

  it("never blocks reads", async () => {
    const cookie = await signUp("reader@kostlens.test");
    const res = await app.request("/v1/projects", {
      headers: { cookie, origin: "https://evil.example" },
    });
    expect(res.status).toBe(200);
  });
});

describe("organization deletion purges the tenant", () => {
  it("removes projects and API keys instead of leaving them authenticating", async () => {
    const cookie = await signUp("orgdel@kostlens.test");
    const orgRes = await app.request(
      "/api/auth/organization/create",
      json({ name: "purge-co", slug: "purge-co" }, { cookie, origin: APP_ORIGIN }),
    );
    expect(orgRes.status).toBe(200);
    const orgBody = (await orgRes.json()) as { id?: string; organization?: { id: string } };
    const orgId = (orgBody.id ?? orgBody.organization?.id)!;

    const projectRes = await app.request(
      "/v1/projects",
      json({ name: "doomed", organizationId: orgId }, { cookie, origin: APP_ORIGIN }),
    );
    expect(projectRes.status).toBe(201);
    const projectId = ((await projectRes.json()) as { project: { id: string } }).project.id;
    const projectRow = await projectUuid(db, projectId);

    const keyRes = await app.request(
      `/v1/projects/${projectId}/keys`,
      json({ label: "prod" }, { cookie, origin: APP_ORIGIN }),
    );
    expect(keyRes.status).toBe(201);

    const del = await app.request(
      "/api/auth/organization/delete",
      json({ organizationId: orgId }, { cookie, origin: APP_ORIGIN }),
    );
    expect(del.status).toBe(200);

    expect(await db.select().from(organization).where(eq(organization.id, orgId))).toHaveLength(0);
    expect(await db.select().from(projects).where(eq(projects.id, projectRow))).toHaveLength(0);
    // The one that matters: a surviving key would keep accepting ingest
    // traffic for a tenant nobody can see.
    expect(await db.select().from(apiKeys).where(eq(apiKeys.projectId, projectRow))).toHaveLength(0);
  });
});

describe("understated spend is declared, not hidden", () => {
  it("lists the models it could not price in the overview", async () => {
    const cookie = await signUp("unpriced@kostlens.test");
    const orgRes = await app.request(
      "/api/auth/organization/create",
      json({ name: "unpriced-co", slug: "unpriced-co" }, { cookie, origin: APP_ORIGIN }),
    );
    const orgBody = (await orgRes.json()) as { id?: string; organization?: { id: string } };
    const orgId = (orgBody.id ?? orgBody.organization?.id)!;
    const projectRes = await app.request(
      "/v1/projects",
      json({ name: "unpriced", organizationId: orgId }, { cookie, origin: APP_ORIGIN }),
    );
    const projectId = ((await projectRes.json()) as { project: { id: string } }).project.id;
    const projectRow = await projectUuid(db, projectId);

    const keyRes = await app.request(
      `/v1/projects/${projectId}/keys`,
      json({ label: "k" }, { cookie, origin: APP_ORIGIN }),
    );
    const apiKeyId = ((await keyRes.json()) as { key: { id: string } }).key.id;

    /**
     * Now, not the 1st of the month.
     *
     * The dashboard only reads inside the plan's window, and this organization is on
     * the free plan (seven days). Anchored to the 1st, the test passed early in the
     * month and failed from the 8th onwards without anyone having touched anything.
     * What it proves is that an unpriced model shows up declared in the summary; the
     * date is incidental, so let it be the one date that is always inside every window.
     */
    const unknown = {
      projectId: projectRow,
      apiKeyId,
      provider: "openai",
      model: "some-model-we-never-heard-of",
      operation: "chat",
      inputTokens: 1000,
      outputTokens: 100,
      cachedTokens: 0,
      reasoningTokens: 0,
      status: "ok",
      costUsd: "0", // the whole point: no price, so it lands at zero
      priceUnknown: true,
      tags: {},
    };
    // One at a time: Db is a union (node-postgres | PGlite) and the array
    // overload of .values() does not resolve through it.
    await db
      .insert(events)
      .values({ ...unknown, id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1", ts: new Date() });
    await db
      .insert(events)
      .values({ ...unknown, id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2", ts: new Date() });

    const res = await app.request(`/v1/projects/${projectId}/overview`, { headers: { cookie } });
    const body = (await res.json()) as {
      unpricedModels: { provider: string; model: string; events: number }[];
    };
    expect(body.unpricedModels).toEqual([
      { provider: "openai", model: "some-model-we-never-heard-of", events: 2 },
    ]);
  });
});

describe("alert delivery settings", () => {
  it("stores the destination per project and never returns the webhook", async () => {
    const cookie = await signUp("alerts@kostlens.test");
    const orgRes = await app.request(
      "/api/auth/organization/create",
      json({ name: "alert-co", slug: "alert-co" }, { cookie, origin: APP_ORIGIN }),
    );
    const orgBody = (await orgRes.json()) as { id?: string; organization?: { id: string } };
    const orgId = (orgBody.id ?? orgBody.organization?.id)!;
    const projectRes = await app.request(
      "/v1/projects",
      json({ name: "alerts", organizationId: orgId }, { cookie, origin: APP_ORIGIN }),
    );
    const projectId = ((await projectRes.json()) as { project: { id: string } }).project.id;
    const projectRow = await projectUuid(db, projectId);

    const put = await app.request(`/v1/projects/${projectId}/notifications`, {
      method: "PUT",
      headers: { "content-type": "application/json", cookie, origin: APP_ORIGIN },
      body: JSON.stringify({
        alertEmail: "ops@customer.com",
        financeEmail: "finance@customer.com",
        slackWebhookUrl: "https://hooks.slack.com/services/T/B/C",
      }),
    });
    expect(put.status).toBe(200);

    const get = await app.request(`/v1/projects/${projectId}/notifications`, { headers: { cookie } });
    expect(await get.json()).toEqual({
      alertEmail: "ops@customer.com",
      financeEmail: "finance@customer.com",
      slackWebhookSet: true,
    });

    const bad = await app.request(`/v1/projects/${projectId}/notifications`, {
      method: "PUT",
      headers: { "content-type": "application/json", cookie, origin: APP_ORIGIN },
      body: JSON.stringify({ alertEmail: "not-an-email" }),
    });
    expect(bad.status).toBe(400);

    // Its own code, not the generic one: the screen has two address fields and
    // has to know which of them to put the message under.
    const badFinance = await app.request(`/v1/projects/${projectId}/notifications`, {
      method: "PUT",
      headers: { "content-type": "application/json", cookie, origin: APP_ORIGIN },
      body: JSON.stringify({ financeEmail: "also-not-an-email" }),
    });
    expect(badFinance.status).toBe(400);
    expect(await badFinance.json()).toEqual({ error: "invalid_finance_email" });

    // Clearing one must not touch the other: they are separate people.
    const clear = await app.request(`/v1/projects/${projectId}/notifications`, {
      method: "PUT",
      headers: { "content-type": "application/json", cookie, origin: APP_ORIGIN },
      body: JSON.stringify({ financeEmail: "" }),
    });
    expect(clear.status).toBe(200);
    const after = await app.request(`/v1/projects/${projectId}/notifications`, {
      headers: { cookie },
    });
    expect(await after.json()).toMatchObject({
      alertEmail: "ops@customer.com",
      financeEmail: null,
    });
  });

  it("is invisible to a non-member (404, never 403)", async () => {
    const outsider = await signUp("outsider@kostlens.test");
    const [row] = await db.select({ id: projects.id }).from(projects).limit(1);
    const res = await app.request(`/v1/projects/${row!.id}/notifications`, {
      headers: { cookie: outsider },
    });
    expect(res.status).toBe(404);
  });
});

describe("team invitations", () => {
  it("lets a second person join an organization and see its projects", async () => {
    const ownerCookie = await signUp("owner@kostlens.test");
    const orgRes = await app.request(
      "/api/auth/organization/create",
      json({ name: "team-co", slug: "team-co" }, { cookie: ownerCookie, origin: APP_ORIGIN }),
    );
    const orgBody = (await orgRes.json()) as { id?: string; organization?: { id: string } };
    const orgId = (orgBody.id ?? orgBody.organization?.id)!;
    // Pro, and this is not housekeeping: without this line the test passed on a FREE
    // organization, which is to say it asserted in green that a second person joins a
    // one-person plan. It was the defect itself, signed off as expected behaviour.
    await db.insert(orgPlans).values({ organizationId: orgId, plan: "pro" });

    const projectRes = await app.request(
      "/v1/projects",
      json({ name: "shared", organizationId: orgId }, { cookie: ownerCookie, origin: APP_ORIGIN }),
    );
    const projectId = ((await projectRes.json()) as { project: { id: string } }).project.id;
    const projectRow = await projectUuid(db, projectId);

    // Before joining, the teammate cannot see it at all: 404, never 403.
    const mateCookie = await signUp("mate@kostlens.test");
    const before = await app.request(`/v1/projects/${projectId}/overview`, {
      headers: { cookie: mateCookie },
    });
    expect(before.status).toBe(404);

    const inviteRes = await app.request(
      "/api/auth/organization/invite-member",
      json(
        { organizationId: orgId, email: "mate@kostlens.test", role: "member" },
        { cookie: ownerCookie, origin: APP_ORIGIN },
      ),
    );
    expect(inviteRes.status).toBe(200);
    const invitationId = ((await inviteRes.json()) as { id: string }).id;

    const accept = await app.request(
      "/api/auth/organization/accept-invitation",
      json({ invitationId }, { cookie: mateCookie, origin: APP_ORIGIN }),
    );
    expect(accept.status).toBe(200);

    // The whole point of an invitation: the shared project is now visible.
    const after = await app.request(`/v1/projects/${projectId}/overview`, {
      headers: { cookie: mateCookie },
    });
    expect(after.status).toBe(200);

    const list = await app.request("/v1/projects", { headers: { cookie: mateCookie } });
    const { projects: visible } = (await list.json()) as { projects: { id: string }[] };
    expect(visible.map((p) => p.id)).toContain(projectId);
  });
});

describe("a project's own rates", () => {
  /** Creates an org + project and returns both cookie and project id. */
  async function tenant(email: string, slug: string) {
    const cookie = await signUp(email);
    const orgRes = await app.request(
      "/api/auth/organization/create",
      json({ name: slug, slug }, { cookie, origin: APP_ORIGIN }),
    );
    const orgBody = (await orgRes.json()) as { id?: string; organization?: { id: string } };
    const orgId = (orgBody.id ?? orgBody.organization?.id)!;
    const projectRes = await app.request(
      "/v1/projects",
      json({ name: slug, organizationId: orgId }, { cookie, origin: APP_ORIGIN }),
    );
    const projectId = ((await projectRes.json()) as { project: { id: string } }).project.id;
    const projectRow = await projectUuid(db, projectId);
    return { cookie, projectId, projectRow };
  }

  it("beats the shared catalog, and only for the project that set it", async () => {
    const a = await tenant("rates-a@kostlens.test", "rates-a");
    const b = await tenant("rates-b@kostlens.test", "rates-b");

    // List price everyone sees.
    await db.insert(modelPrices).values({
      provider: "openai",
      model: "gpt-rate",
      inputPerMTok: "10.000000",
      outputPerMTok: "30.000000",
      effectiveFrom: new Date("2020-01-01T00:00:00Z"),
    });

    const put = await app.request(`/v1/projects/${a.projectId}/prices`, {
      method: "PUT",
      headers: { "content-type": "application/json", cookie: a.cookie, origin: APP_ORIGIN },
      body: JSON.stringify({
        provider: "openai",
        model: "gpt-rate",
        inputPerMTok: 4,
        outputPerMTok: 12,
      }),
    });
    expect(put.status).toBe(201);

    const now = new Date();
    // The negotiated rate wins for A...
    expect(await findPriceAt(db, "openai", "gpt-rate", now, a.projectRow)).toMatchObject({
      inputPerMTok: 4,
      outputPerMTok: 12,
    });
    // ...and B is untouched. A contract price leaking across tenants would
    // be the worst bug this product can have.
    expect(await findPriceAt(db, "openai", "gpt-rate", now, b.projectRow)).toMatchObject({
      inputPerMTok: 10,
    });
    expect(await findPriceAt(db, "openai", "gpt-rate", now)).toMatchObject({ inputPerMTok: 10 });

    // Nor can B read it.
    const peek = await app.request(`/v1/projects/${a.projectId}/prices`, {
      headers: { cookie: b.cookie },
    });
    expect(peek.status).toBe(404);
  });

  it("keeps history at the rate that was real when the call happened", async () => {
    const { cookie, projectId, projectRow } = await tenant("rates-hist@kostlens.test", "rates-hist");
    const save = (input: number) =>
      app.request(`/v1/projects/${projectId}/prices`, {
        method: "PUT",
        headers: { "content-type": "application/json", cookie, origin: APP_ORIGIN },
        body: JSON.stringify({
          provider: "openai",
          model: "gpt-hist",
          inputPerMTok: input,
          outputPerMTok: input * 3,
        }),
      });

    expect((await save(5)).status).toBe(201);
    const afterFirst = new Date();
    await new Promise((r) => setTimeout(r, 10));
    expect((await save(2)).status).toBe(201);

    // The new rate applies now; the old one still prices the old moment.
    expect(await findPriceAt(db, "openai", "gpt-hist", new Date(), projectRow)).toMatchObject({
      inputPerMTok: 2,
    });
    expect(await findPriceAt(db, "openai", "gpt-hist", afterFirst, projectRow)).toMatchObject({
      inputPerMTok: 5,
    });

    // Only the row in force is listed. The history is not clutter.
    const list = await app.request(`/v1/projects/${projectId}/prices`, { headers: { cookie } });
    const { prices } = (await list.json()) as { prices: { inputPerMTok: number }[] };
    expect(prices).toHaveLength(1);
    expect(prices[0]!.inputPerMTok).toBe(2);
  });

  it("rejects a per-token number typed into a per-million field", async () => {
    const { cookie, projectId } = await tenant("rates-typo@kostlens.test", "rates-typo");
    const res = await app.request(`/v1/projects/${projectId}/prices`, {
      method: "PUT",
      headers: { "content-type": "application/json", cookie, origin: APP_ORIGIN },
      body: JSON.stringify({
        provider: "openai",
        model: "gpt-typo",
        inputPerMTok: 3_000_000,
        outputPerMTok: 1,
      }),
    });
    expect(res.status).toBe(400);
  });
});

describe("the simulator prices with YOUR rates", () => {
  it("uses the project's own tariff and never another tenant's", async () => {
    const mine = await signUp("sim-mine@kostlens.test");
    const orgRes = await app.request(
      "/api/auth/organization/create",
      json({ name: "sim-co", slug: "sim-co" }, { cookie: mine, origin: APP_ORIGIN }),
    );
    const orgBody = (await orgRes.json()) as { id?: string; organization?: { id: string } };
    const projectRes = await app.request(
      "/v1/projects",
      json(
        { name: "sim", organizationId: (orgBody.id ?? orgBody.organization?.id)! },
        { cookie: mine, origin: APP_ORIGIN },
      ),
    );
    const projectId = ((await projectRes.json()) as { project: { id: string } }).project.id;
    const projectRow = await projectUuid(db, projectId);

    // Someone ELSE's project, with a private rate for the same model.
    const other = await signUp("sim-other@kostlens.test");
    const otherOrg = (await (
      await app.request(
        "/api/auth/organization/create",
        json({ name: "sim-other", slug: "sim-other" }, { cookie: other, origin: APP_ORIGIN }),
      )
    ).json()) as { id?: string; organization?: { id: string } };
    const otherProject = (
      (await (
        await app.request(
          "/v1/projects",
          json(
            { name: "other", organizationId: (otherOrg.id ?? otherOrg.organization?.id)! },
            { cookie: other, origin: APP_ORIGIN },
          ),
        )
      ).json()) as { project: { id: string } }
    ).project.id;
    const otherProjectRow = await projectUuid(db, otherProject);

    await db.insert(modelPrices).values({
      provider: "openai",
      model: "sim-target",
      inputPerMTok: "10.000000",
      outputPerMTok: "10.000000",
      effectiveFrom: new Date("2020-01-01T00:00:00Z"),
    });
    // A rate that must NEVER touch my simulation.
    await db.insert(modelPrices).values({
      projectId: otherProjectRow,
      provider: "openai",
      model: "sim-target",
      inputPerMTok: "0.010000",
      outputPerMTok: "0.010000",
      effectiveFrom: new Date("2020-01-01T00:00:00Z"),
    });

    // Today, not the 1st of the month: reading respects the plan's window and this
    // organization is on the free plan (seven days). The subject of the test is WHOSE
    // rate the simulation uses, and the date only needs to be inside the window.
    const day = new Date().toISOString().slice(0, 10);
    await db.insert(usageDaily).values({
      projectId: projectRow,
      day,
      provider: "openai",
      model: "sim-source",
      feature: "",
      events: 1,
      errors: 0,
      inputTokens: 1_000_000,
      outputTokens: 0,
      cachedTokens: 0,
      costUsd: "100.00000000",
    });

    const listPrice = (await (
      await app.request(`/v1/projects/${projectId}/simulate`, { headers: { cookie: mine } })
    ).json()) as { rows: { model: string; alternatives: { model: string; simUsd: number }[] }[] };
    const before = listPrice.rows[0]!.alternatives.find((a) => a.model === "sim-target")!;
    // 1M input tokens at $10/M. The other tenant's $0.01 is nowhere near.
    expect(before.simUsd).toBeCloseTo(10, 6);

    // Now I negotiate my own rate: half list.
    await app.request(`/v1/projects/${projectId}/prices`, {
      method: "PUT",
      headers: { "content-type": "application/json", cookie: mine, origin: APP_ORIGIN },
      body: JSON.stringify({
        provider: "openai",
        model: "sim-target",
        inputPerMTok: 5,
        outputPerMTok: 5,
      }),
    });

    const withMine = (await (
      await app.request(`/v1/projects/${projectId}/simulate`, { headers: { cookie: mine } })
    ).json()) as { rows: { alternatives: { model: string; simUsd: number }[] }[] };
    const after = withMine.rows[0]!.alternatives.find((a) => a.model === "sim-target")!;
    expect(after.simUsd).toBeCloseTo(5, 6);
  });
});

/**
 * The free plan's seat cap, at both points of the real flow.
 *
 * This did not exist, and the cap DID NOT WORK: the lock lived in a hook that runs on
 * direct member addition and on organization creation, not on the invite or the
 * accept, which is where the product's only screen goes. On Free a whole team got in,
 * with a 200 on every request.
 *
 * No test caught it because what existed invited and accepted in a free organization
 * expecting a 200 on both: it asserted the defect as correct behaviour. Found by
 * running the real product, not the suite.
 *
 * The accept case is the one almost nobody writes: a legitimate invitation, created
 * when there was room, must not get in after the room ran out.
 */
describe("the Free seat limit holds on the path the product uses", () => {
  let orgId: string;
  let ownerCookie: string;

  beforeAll(async () => {
    ownerCookie = await signUp("solo@kostlens.test");
    const res = await app.request(
      "/api/auth/organization/create",
      json({ name: "solo-co", slug: "solo-co" }, { cookie: ownerCookie, origin: APP_ORIGIN }),
    );
    const body = (await res.json()) as { id?: string; organization?: { id: string } };
    orgId = (body.id ?? body.organization?.id)!;
    // No row in org_plans = free, which is the real state of someone who just signed
    // up. Inserting nothing here is the scenario, not an oversight.
  });

  it("refuses the invitation itself, where it can still be explained", async () => {
    const res = await app.request(
      "/api/auth/organization/invite-member",
      json(
        { organizationId: orgId, email: "guest@kostlens.test", role: "member" },
        { cookie: ownerCookie, origin: APP_ORIGIN },
      ),
    );
    expect(res.status).toBe(402);
    expect(((await res.json()) as { message?: string }).message).toContain("one person");

    // And it leaves no pending invitation behind: an invitation someone receives and
    // cannot accept is worse than not having invited them.
    const pending = await db
      .select({ id: invitation.id })
      .from(invitation)
      .where(eq(invitation.organizationId, orgId));
    expect(pending).toHaveLength(0);
  });

  it("refuses the acceptance too, for an invitation created while there was room", async () => {
    // Invites on Pro (there was room), and the plan drops before the person clicks.
    await db
      .insert(orgPlans)
      .values({ organizationId: orgId, plan: "pro" })
      .onConflictDoUpdate({ target: orgPlans.organizationId, set: { plan: "pro" } });

    const invited = await app.request(
      "/api/auth/organization/invite-member",
      json(
        { organizationId: orgId, email: "latecomer@kostlens.test", role: "member" },
        { cookie: ownerCookie, origin: APP_ORIGIN },
      ),
    );
    expect(invited.status).toBe(200);
    const invitationId = ((await invited.json()) as { id: string }).id;

    await db
      .update(orgPlans)
      .set({ plan: "free" })
      .where(eq(orgPlans.organizationId, orgId));

    const mateCookie = await signUp("latecomer@kostlens.test");
    const accept = await app.request(
      "/api/auth/organization/accept-invitation",
      json({ invitationId }, { cookie: mateCookie, origin: APP_ORIGIN }),
    );
    expect(accept.status).toBe(402);

    // And the person genuinely did not get in, which is what matters: a 402 that still
    // recorded the member would be worse than an honest 200.
    const members = await db
      .select({ id: member.id })
      .from(member)
      .where(eq(member.organizationId, orgId));
    expect(members).toHaveLength(1);
  });
});
