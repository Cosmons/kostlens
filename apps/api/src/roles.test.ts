import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { createAuth } from "@kostlens/auth";
import { orgPlans, apiKeys, member, organization, projects, schema, user, type Db } from "@kostlens/db";
import { createApp } from "./app.js";
import { projectUuid } from "./test-ids.js";

/**
 * Roles on the endpoints that DESTROY things inside the project.
 *
 * The rule: creating is free for any member, destroying and changing the truth
 * require owner or admin. Without these tests the rule is a line of comment.
 * `manageableProject` and `accessibleProject` are one letter apart in autocomplete,
 * and swapping one for the other in an endpoint breaks nothing visible: everything
 * keeps working for whoever wrote the code, who is always the owner.
 *
 * So every case tests BOTH sides. A test that only checks the owner can do it would
 * pass with the lock removed.
 */
let app: ReturnType<typeof createApp>;
let db: Db;
let ownerCookie: string;
let memberCookie: string;
let projectId: string;
/** The same project's UUID: a foreign key, used only where the test writes straight to the database. */
let projectRow: string;
let organizationId: string;

function json(body: unknown, cookie?: string, method = "POST"): RequestInit {
  return {
    method,
    headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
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
  app = createApp({
    db,
    auth,
    connections: {
      masterKey: "test-master-key",
      // See audit.test.ts: connecting verifies the key with the provider first.
      fetchFn: (async () => Response.json({ data: [] })) as unknown as typeof fetch,
    },
  });

  const signUp = async (email: string) => {
    const res = await app.request(
      "/api/auth/sign-up/email",
      json({ name: email, email, password: "very-strong-password-123" }),
    );
    return res.headers.get("set-cookie")!.split(";")[0]!;
  };
  ownerCookie = await signUp("dono@kostlens.test");
  memberCookie = await signUp("member@kostlens.test");

  const orgRes = await app.request(
    "/api/auth/organization/create",
    json({ name: "acme", slug: "acme" }, ownerCookie),
  );
  const orgBody = (await orgRes.json()) as { id?: string; organization?: { id: string } };
  organizationId = orgBody.id ?? orgBody.organization!.id;
  // Pro: Free is ONE project, and almost every test here needs two to exercise what
  // it actually cares about (duplicate names, roles, deletion).
  await db.insert(orgPlans).values({ organizationId, plan: "pro" });

  const projRes = await app.request(
    "/v1/projects",
    json({ name: "app", organizationId }, ownerCookie),
  );
  projectId = ((await projRes.json()) as { project: { id: string } }).project.id;
  projectRow = await projectUuid(db, projectId);

  // Joins as a MEMBER of the same organization. Straight into the table because the
  // invite needs email and what is under test is the role, not the invite flow.
  const [memberId] = await db
    .select({ id: user.id })
    .from(user)
    .where(eq(user.email, "member@kostlens.test"));
  await db.insert(member).values({
    id: crypto.randomUUID(),
    organizationId,
    userId: memberId!.id,
    role: "member",
    createdAt: new Date(),
  });
});

describe("a member MAY create", () => {
  it("creates an ingest key", async () => {
    // Deliberately free: instrumenting your own service is the step that makes the
    // product worth anything. Requiring the owner for every key would put friction on
    // exactly the path that delivers value, in a team of 1 to 10 people.
    const res = await app.request(
      `/v1/projects/${projectId}/keys`,
      json({ label: "members-own" }, memberCookie),
    );
    expect(res.status).toBe(201);
  });

  it("creates a provider connection", async () => {
    const res = await app.request(
      `/v1/projects/${projectId}/connections`,
      json({ provider: "anthropic", adminKey: "sk-ant-admin-1234567890", label: "x" }, memberCookie),
    );
    expect(res.status).toBe(201);
  });

  it("reads the rate table", async () => {
    // Knowing which price their bills are computed at is not a privilege: it is the
    // minimum for trusting the number on screen.
    const res = await app.request(`/v1/projects/${projectId}/prices`, {
      headers: { cookie: memberCookie },
    });
    expect(res.status).toBe(200);
  });
});

describe("a member may NOT destroy, nor change the truth", () => {
  it("does not revoke a key, not even one they created themselves", async () => {
    // The uncomfortable case on purpose: even their own key. Revoking brings down
    // whoever is still using it, and the key may have been shared with the team.
    const [keyId] = await db.select({ id: apiKeys.id }).from(apiKeys).limit(1);

    const denied = await app.request(
      `/v1/projects/${projectId}/keys/${keyId!.id}/revoke`,
      json({}, memberCookie),
    );
    expect(denied.status).toBe(404);

    // And the proof that the lock is the ROLE, not the endpoint being broken.
    const allowed = await app.request(
      `/v1/projects/${projectId}/keys/${keyId!.id}/revoke`,
      json({}, ownerCookie),
    );
    expect(allowed.status).toBe(200);
  });

  it("does not remove a connection (the import would stop silently)", async () => {
    const list = await app.request(`/v1/projects/${projectId}/connections`, {
      headers: { cookie: ownerCookie },
    });
    const { connections } = (await list.json()) as { connections: { id: string }[] };
    const connId = connections[0]!.id;

    const denied = await app.request(
      `/v1/projects/${projectId}/connections/${connId}`,
      { method: "DELETE", headers: { cookie: memberCookie } },
    );
    expect(denied.status).toBe(404);

    // The connection is still there: a 404 that deleted would be worse than a 200.
    const after = await app.request(`/v1/projects/${projectId}/connections`, {
      headers: { cookie: ownerCookie },
    });
    expect(((await after.json()) as { connections: unknown[] }).connections).toHaveLength(1);

    const allowed = await app.request(
      `/v1/projects/${projectId}/connections/${connId}`,
      { method: "DELETE", headers: { cookie: ownerCookie } },
    );
    expect(allowed.status).toBe(200);
  });

  it("neither writes nor deletes a negotiated rate", async () => {
    const body = { provider: "openai", model: "gpt-5", inputPerMTok: 0.01, outputPerMTok: 0.02 };

    const denied = await app.request(
      `/v1/projects/${projectId}/prices`,
      json(body, memberCookie, "PUT"),
    );
    expect(denied.status).toBe(404);

    const allowed = await app.request(
      `/v1/projects/${projectId}/prices`,
      json(body, ownerCookie, "PUT"),
    );
    expect(allowed.status).toBe(201);

    const deleteDenied = await app.request(
      `/v1/projects/${projectId}/prices?provider=openai&model=gpt-5`,
      { method: "DELETE", headers: { cookie: memberCookie } },
    );
    expect(deleteDenied.status).toBe(404);
  });
});

/**
 * Budget and alert destination: the pair that DISARMS the control.
 *
 * They were open to any member for a while, and they are worse than the three actions
 * that always required a role. Raising the cap from 500 to 50,000 switches off the
 * warning, and pointing the alert at another address takes the company out of the
 * conversation: together they hide spend in a product that exists to stop spend being
 * hidden. Neither of them breaks anything, which is why nobody notices.
 *
 * READING stays free in both cases. Knowing the amount at which someone gets warned is
 * not a privilege: it is what makes the number on screen mean something.
 */
describe("a member may NOT disarm the alert", () => {
  it("neither raises nor deletes the budget, but still reads it", async () => {
    const denied = await app.request(
      `/v1/projects/${projectId}/budget`,
      json({ monthlyLimitUsd: 50_000 }, memberCookie, "PUT"),
    );
    expect(denied.status).toBe(404);

    const allowed = await app.request(
      `/v1/projects/${projectId}/budget`,
      json({ monthlyLimitUsd: 500 }, ownerCookie, "PUT"),
    );
    expect(allowed.status).toBe(200);

    // The ceiling is still the owner's: a 404 that wrote would be worse than a 200.
    const read = await app.request(`/v1/projects/${projectId}/budget`, {
      headers: { cookie: memberCookie },
    });
    expect(read.status).toBe(200);
    expect((await read.json()) as { budget: { monthlyLimitUsd: number } }).toMatchObject({
      budget: { monthlyLimitUsd: 500 },
    });

    const deleteDenied = await app.request(`/v1/projects/${projectId}/budget`, {
      method: "DELETE",
      headers: { cookie: memberCookie },
    });
    expect(deleteDenied.status).toBe(404);
  });

  it("does not point the alert somewhere else", async () => {
    const denied = await app.request(
      `/v1/projects/${projectId}/notifications`,
      json({ alertEmail: "desviado@kostlens.test" }, memberCookie, "PUT"),
    );
    expect(denied.status).toBe(404);

    const allowed = await app.request(
      `/v1/projects/${projectId}/notifications`,
      json({ alertEmail: "financeiro@kostlens.test" }, ownerCookie, "PUT"),
    );
    expect(allowed.status).toBe(200);

    const read = await app.request(`/v1/projects/${projectId}/notifications`, {
      headers: { cookie: memberCookie },
    });
    expect((await read.json()) as { alertEmail: string | null }).toMatchObject({
      alertEmail: "financeiro@kostlens.test",
    });
  });
});

describe("renaming a project", () => {
  it("a member cannot rename; an owner can", async () => {
    // The name the whole team navigates by, and nobody is told it changed, the same
    // reason renaming the organization already required a role.
    const denied = await app.request(
      `/v1/projects/${projectId}`,
      json({ name: "renamed-by-member" }, memberCookie, "PATCH"),
    );
    expect(denied.status).toBe(404);

    const ok = await app.request(
      `/v1/projects/${projectId}`,
      json({ name: "  checkout  " }, ownerCookie, "PATCH"),
    );
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { project: { name: string } }).project.name).toBe("checkout");
  });

  it("rejects an empty or whitespace-only name", async () => {
    for (const name of ["", "   "]) {
      const res = await app.request(
        `/v1/projects/${projectId}`,
        json({ name }, ownerCookie, "PATCH"),
      );
      expect(res.status).toBe(400);
    }
  });
});

/**
 * A project name is unique within the organization.
 *
 * This exists because of the delete dialog, which asks you to TYPE the project's name.
 * The lock only works while the name identifies a single project: with two "krayli" in
 * the list, typing "krayli" confirms either of them, and the dialog is still there
 * asking for the name as if it were protecting something.
 */
describe("project name is unique within the organization", () => {
  // Its own organization. These cases create several projects, and the test for
  // deleting the LAST project depends on its organization having exactly one: two
  // blocks sharing the same org make one depend on the other's ordering.
  let orgId: string;

  beforeAll(async () => {
    const res = await app.request(
      "/api/auth/organization/create",
      json({ name: "names", slug: "names" }, ownerCookie),
    );
    const body = (await res.json()) as { id?: string; organization?: { id: string } };
    orgId = body.id ?? body.organization!.id;
    // A duplicate name only makes sense with two projects in the same org.
    await db.insert(orgPlans).values({ organizationId: orgId, plan: "pro" });
  });

  it("rejects a duplicate name, case-insensitively, on create and on rename", async () => {
    const first = await app.request(
      "/v1/projects",
      json({ name: "krayli", organizationId: orgId }, ownerCookie),
    );
    expect(first.status).toBe(201);

    const repeated = await app.request(
      "/v1/projects",
      json({ name: "KRAYLI", organizationId: orgId }, ownerCookie),
    );
    expect(repeated.status).toBe(409);
    expect((await repeated.json()) as { error: string }).toMatchObject({ error: "name_taken" });

    const other = await app.request(
      "/v1/projects",
      json({ name: "another-name", organizationId: orgId }, ownerCookie),
    );
    const otherId = ((await other.json()) as { project: { id: string } }).project.id;

    const rename = await app.request(
      `/v1/projects/${otherId}`,
      json({ name: "Krayli" }, ownerCookie, "PATCH"),
    );
    expect(rename.status).toBe(409);
  });

  it("lets a project keep its own name on rename", async () => {
    const created = await app.request(
      "/v1/projects",
      json({ name: "same-name", organizationId: orgId }, ownerCookie),
    );
    const id = ((await created.json()) as { project: { id: string } }).project.id;

    const res = await app.request(
      `/v1/projects/${id}`,
      json({ name: "same-name" }, ownerCookie, "PATCH"),
    );
    expect(res.status).toBe(200);
  });

  it("the same name in ANOTHER organization is free", async () => {
    const res = await app.request(
      "/v1/projects",
      json({ name: "krayli", organizationId }, ownerCookie),
    );
    expect(res.status).toBe(201);
    // Returns the original organization to its one-project state.
    const id = ((await res.json()) as { project: { id: string } }).project.id;
    await app.request(`/v1/projects/${id}`, { method: "DELETE", headers: { cookie: ownerCookie } });
  });
});

describe("deleting a project", () => {
  it("a member cannot delete; an owner can, and everything inside goes with it", async () => {
    const created = await app.request(
      "/v1/projects",
      json({ name: "disposable", organizationId }, ownerCookie),
    );
    const target = ((await created.json()) as { project: { id: string } }).project.id;
    const targetRow = await projectUuid(db, target);
    await app.request(`/v1/projects/${target}/keys`, json({ label: "k" }, ownerCookie));

    const denied = await app.request(`/v1/projects/${target}`, {
      method: "DELETE",
      headers: { cookie: memberCookie },
    });
    expect(denied.status).toBe(404);

    const ok = await app.request(`/v1/projects/${target}`, {
      method: "DELETE",
      headers: { cookie: ownerCookie },
    });
    expect(ok.status).toBe(200);

    // The key has to go with it. The purge is written by hand rather than left to the
    // database, so an incomplete list would leave a VALID CREDENTIAL for a project
    // that no longer exists, accepting events forever.
    const keys = await db.select().from(apiKeys).where(eq(apiKeys.projectId, targetRow));
    expect(keys).toHaveLength(0);
  });

  it("deletes the organization's LAST project and leaves the organization standing", async () => {
    /**
     * This used to be forbidden, and the prohibition was worse than the problem.
     *
     * The fear was real: with no project at all the root route sends the person to
     * onboarding, and onboarding always created a NEW organization, abandoning the old
     * company with its subscription, team and log inside. Except the advice the lock
     * gave, "create another project first", is impossible on Free, which allows one.
     * Whoever pointed the SDK at the wrong app was stuck with it forever, and the
     * alternative on offer was deleting the ACCOUNT.
     *
     * The fix was in onboarding, which now reuses the organization that already
     * exists. With that, deleting the only project became the normal way to start
     * clean, and that is what this test locks down: the project goes, the company
     * stays.
     */
    // Its own organization, with no plan: it falls to Free, which allows ONE project.
    // Exactly the situation the lock left with no way out.
    const orgRes = await app.request(
      "/api/auth/organization/create",
      json({ name: "on-her-own", slug: "on-her-own" }, ownerCookie),
    );
    const orgBody = (await orgRes.json()) as { id?: string; organization?: { id: string } };
    const soloOrg = orgBody.id ?? orgBody.organization!.id;
    const created = await app.request(
      "/v1/projects",
      json({ name: "wrong-one", organizationId: soloOrg }, ownerCookie),
    );
    const only = ((await created.json()) as { project: { id: string } }).project.id;

    const res = await app.request(`/v1/projects/${only}`, {
      method: "DELETE",
      headers: { cookie: ownerCookie },
    });
    expect(res.status).toBe(200);

    expect(await db.select().from(projects).where(eq(projects.organizationId, soloOrg))).toHaveLength(0);
    // The organization and the team stay standing: that is where the next project goes.
    expect(await db.select().from(organization).where(eq(organization.id, soloOrg))).toHaveLength(1);
    expect(
      (await db.select().from(member).where(eq(member.organizationId, soloOrg))).length,
    ).toBeGreaterThan(0);
  });

});

describe("the screen knows the role", () => {
  it("/v1/projects returns the caller's role", async () => {
    // Without this the screen shows "Revoke" to a member, the click comes back 404 and
    // the person concludes the product is broken, when the API only did what it should.
    const ownerId = await app.request("/v1/projects", { headers: { cookie: ownerCookie } });
    const memberId = await app.request("/v1/projects", { headers: { cookie: memberCookie } });

    expect(((await ownerId.json()) as { projects: { role: string }[] }).projects[0]!.role).toBe("owner");
    expect(((await memberId.json()) as { projects: { role: string }[] }).projects[0]!.role).toBe(
      "member",
    );
  });
});
