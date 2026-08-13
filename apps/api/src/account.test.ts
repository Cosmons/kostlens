import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { eq } from "drizzle-orm";
import {
  apiKeys,
  events as eventsTable,
  member,
  organization,
  projects,
  schema,
  user as userTable,
  type Db,
} from "@kostlens/db";
import { createAuth } from "@kostlens/auth";
import { createApp } from "./app.js";
import { projectUuid } from "./test-ids.js";

let db: Db;
let app: ReturnType<typeof createApp>;

const PASSWORD = "very-strong-password-123";

function json(body: unknown, cookie?: string): RequestInit {
  return {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify(body),
  };
}

async function signUp(email: string): Promise<string> {
  const res = await app.request(
    "/api/auth/sign-up/email",
    json({ name: email.split("@")[0], email, password: PASSWORD }),
  );
  expect(res.status).toBe(200);
  return res.headers.get("set-cookie")!.split(";")[0]!;
}

async function createOrg(cookie: string, slug: string): Promise<string> {
  const res = await app.request("/api/auth/organization/create", json({ name: slug, slug }, cookie));
  expect(res.status).toBe(200);
  const body = (await res.json()) as { id?: string; organization?: { id: string } };
  return (body.id ?? body.organization?.id)!;
}

async function createProject(cookie: string, orgId: string, name: string): Promise<string> {
  const res = await app.request("/v1/projects", json({ name, organizationId: orgId }, cookie));
  expect(res.status).toBe(201);
  const body = (await res.json()) as { project: { id: string } };
  return body.project.id;
}

beforeAll(async () => {
  const pglite = drizzle(new PGlite(), { schema });
  const migrationsFolder = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../../packages/db/drizzle",
  );
  await migrate(pglite, { migrationsFolder });
  db = pglite as unknown as Db;
  const auth = createAuth(db, { secret: "test-secret-with-32-characters!!" });
  app = createApp({ db, auth });
});

/**
 * What the screen may offer in this environment.
 *
 * STRICT equality on purpose: the screen decides what to show from this, and a field
 * that appears without anyone noticing is a new control in production without anyone
 * having decided. If this test breaks when a feature is added, that is it doing its
 * job: confirm the field here, deliberately.
 */
describe("auth provider discovery", () => {
  it("is public and reports everything off by default", async () => {
    const res = await app.request("/v1/auth/providers");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      google: false,
      passwordReset: false,
      emailVerification: false,
    });
  });

  it("reports google=true when the feature flag is on", async () => {
    const auth = createAuth(db, { secret: "test-secret-with-32-characters!!" });
    const flagged = createApp({ db, auth, features: { googleAuth: true } });
    const res = await flagged.request("/v1/auth/providers");
    expect(await res.json()).toEqual({
      google: true,
      passwordReset: false,
      emailVerification: false,
    });
  });

  it("reports emailVerification=true so the account screen can offer the link again", async () => {
    // Without this response the account screen would say "email not confirmed" to
    // everyone in an environment that does not even send email, with a button that
    // only ever errors.
    const auth = createAuth(db, { secret: "test-secret-with-32-characters!!" });
    const flagged = createApp({ db, auth, features: { emailVerification: true } });
    expect(await (await flagged.request("/v1/auth/providers")).json()).toMatchObject({
      emailVerification: true,
    });
  });
});

describe("password reset (env-gated sender)", () => {
  it("delivers a working reset link when a sender exists", async () => {
    let captured: { url: string; token: string } | null = null;
    const auth = createAuth(db, {
      secret: "test-secret-with-32-characters!!",
      sendResetPassword: async ({ url, token }) => {
        captured = { url, token };
      },
    });
    const resetApp = createApp({ db, auth, features: { passwordReset: true } });

    const signup = await resetApp.request(
      "/api/auth/sign-up/email",
      json({ name: "reset", email: "reset@kostlens.test", password: PASSWORD }),
    );
    expect(signup.status).toBe(200);

    const req = await resetApp.request(
      "/api/auth/request-password-reset",
      json({ email: "reset@kostlens.test", redirectTo: "/reset-password" }),
    );
    expect(req.status).toBe(200);
    expect(captured).not.toBeNull();

    const reset = await resetApp.request(
      "/api/auth/reset-password",
      json({ newPassword: "new-strong-password-789", token: captured!.token }),
    );
    expect(reset.status).toBe(200);

    const login = await resetApp.request(
      "/api/auth/sign-in/email",
      json({ email: "reset@kostlens.test", password: "new-strong-password-789" }),
    );
    expect(login.status).toBe(200);
  });

  it("keeps the route off when no sender is configured", async () => {
    const res = await app.request(
      "/api/auth/request-password-reset",
      json({ email: "someone@kostlens.test", redirectTo: "/reset-password" }),
    );
    expect(res.status).toBeGreaterThanOrEqual(400);
  });
});

describe("account management (Better Auth user endpoints)", () => {
  it("updates the display name", async () => {
    const cookie = await signUp("rename@kostlens.test");
    const res = await app.request("/api/auth/update-user", json({ name: "Novo Nome" }, cookie));
    expect(res.status).toBe(200);
    const session = await app.request("/api/auth/get-session", { headers: { cookie } });
    const body = (await session.json()) as { user: { name: string } };
    expect(body.user.name).toBe("Novo Nome");
  });

  it("changes email directly while unverified", async () => {
    const cookie = await signUp("oldmail@kostlens.test");
    const res = await app.request(
      "/api/auth/change-email",
      json({ newEmail: "newmail@kostlens.test" }, cookie),
    );
    expect(res.status).toBe(200);
    const session = await app.request("/api/auth/get-session", { headers: { cookie } });
    const body = (await session.json()) as { user: { email: string } };
    expect(body.user.email).toBe("newmail@kostlens.test");
  });

  it("changes password and the new one signs in", async () => {
    const cookie = await signUp("password@kostlens.test");
    const res = await app.request(
      "/api/auth/change-password",
      json(
        { currentPassword: PASSWORD, newPassword: "another-strong-password-456", revokeOtherSessions: true },
        cookie,
      ),
    );
    expect(res.status).toBe(200);
    const login = await app.request(
      "/api/auth/sign-in/email",
      json({ email: "password@kostlens.test", password: "another-strong-password-456" }),
    );
    expect(login.status).toBe(200);
  });

  it("refuses deletion with a wrong password", async () => {
    const cookie = await signUp("teimoso@kostlens.test");
    const res = await app.request("/api/auth/delete-user", json({ password: "errada-total-999" }, cookie));
    expect(res.status).toBeGreaterThanOrEqual(400);
  });

  it("deletes the account and purges a sole-member org end to end", async () => {
    const cookie = await signUp("del@kostlens.test");
    const orgId = await createOrg(cookie, "del-co");
    const projectId = await createProject(cookie, orgId, "del-app");
    const projectRow = await projectUuid(db, projectId);

    // `label`, not `name`: the field was wrong here and nobody saw it, because the
    // label was optional and the endpoint accepted it silently. This test had been
    // creating a key with no name and passing anyway.
    const keyRes = await app.request(`/v1/projects/${projectId}/keys`, json({ label: "prod" }, cookie));
    expect(keyRes.status).toBe(201);
    const keyRow = await db.select({ id: apiKeys.id }).from(apiKeys).where(eq(apiKeys.projectId, projectRow));
    await db.insert(eventsTable).values({
      id: randomUUID(),
      projectId: projectRow,
      apiKeyId: keyRow[0]!.id,
      ts: new Date(),
      provider: "openai",
      model: "gpt-test",
      operation: "chat",
      inputTokens: 10,
      outputTokens: 5,
      cachedTokens: 0,
      reasoningTokens: 0,
      status: "ok",
      costUsd: "0.001",
      tags: {},
    });

    const del = await app.request("/api/auth/delete-user", json({ password: PASSWORD }, cookie));
    expect(del.status).toBe(200);

    // Session is dead and every domain row is gone.
    const after = await app.request("/v1/projects", { headers: { cookie } });
    expect(after.status).toBe(401);
    expect(await db.select().from(organization).where(eq(organization.id, orgId))).toHaveLength(0);
    expect(await db.select().from(projects).where(eq(projects.id, projectRow))).toHaveLength(0);
    expect(await db.select().from(eventsTable).where(eq(eventsTable.projectId, projectRow))).toHaveLength(0);
    expect(await db.select().from(apiKeys).where(eq(apiKeys.projectId, projectRow))).toHaveLength(0);
    expect(
      await db.select().from(userTable).where(eq(userTable.email, "del@kostlens.test")),
    ).toHaveLength(0);
  });

  it("keeps an org alive when other members remain", async () => {
    const carolCookie = await signUp("carol@kostlens.test");
    const orgId = await createOrg(carolCookie, "shared-co");
    await signUp("dave@kostlens.test");
    const dave = await db.select({ id: userTable.id }).from(userTable).where(eq(userTable.email, "dave@kostlens.test"));
    await db.insert(member).values({
      id: randomUUID(),
      organizationId: orgId,
      userId: dave[0]!.id,
      role: "member",
    });

    const del = await app.request("/api/auth/delete-user", json({ password: PASSWORD }, carolCookie));
    expect(del.status).toBe(200);

    expect(await db.select().from(organization).where(eq(organization.id, orgId))).toHaveLength(1);
    const remaining = await db.select().from(member).where(eq(member.organizationId, orgId));
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.userId).toBe(dave[0]!.id);
  });
});
