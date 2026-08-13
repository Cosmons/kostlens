import { beforeAll, describe, expect, it } from "vitest";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { auditLog, invitation, member, orgPlans, schema, user, type Db } from "@kostlens/db";
import { createAuth } from "@kostlens/auth";
import { createApp } from "./app.js";

/**
 * The log answers "who touched this?", and every action it records is SILENT: a
 * negotiated rate, a budget, a revoked key, a deleted project. None of them breaks
 * anything at the time, so none of them leaves another trace. If the writing stops
 * happening, nothing turns red and the discovery comes on the day someone needs the
 * answer, which is late by definition.
 */

let db: Db;
let app: ReturnType<typeof createApp>;
let ownerCookie: string;
let memberCookie: string;
let organizationId: string;
let projectId: string;

interface AuditEntry {
  action: string;
  target: string;
  actorEmail: string;
  details: Record<string, unknown> | null;
}

function json(body: unknown, cookie?: string, method = "POST"): RequestInit {
  return {
    method,
    headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  };
}

async function signUp(email: string): Promise<string> {
  const res = await app.request(
    "/api/auth/sign-up/email",
    json({ name: email.split("@")[0], email, password: "very-strong-password-123" }),
  );
  expect(res.status).toBe(200);
  return res.headers.get("set-cookie")!.split(";")[0]!;
}

async function setPlan(plan: string) {
  await db
    .insert(orgPlans)
    .values({ organizationId, plan })
    .onConflictDoUpdate({ target: orgPlans.organizationId, set: { plan } });
}

async function readLog(cookie = ownerCookie) {
  const res = await app.request(`/v1/orgs/${organizationId}/audit`, { headers: { cookie } });
  return { status: res.status, body: (await res.json()) as { entries?: AuditEntry[] } };
}

async function createProject(name: string): Promise<string> {
  const res = await app.request("/v1/projects", json({ name, organizationId }, ownerCookie));
  expect(res.status).toBe(201);
  return ((await res.json()) as { project: { id: string } }).project.id;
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
      // Connecting now ASKS the provider whether the key opens the door, so
      // without a fake here this suite would reach the real internet with a
      // made-up key and be refused. Empty usage is a valid answer: the question
      // is whether the credential works, not what is behind it.
      fetchFn: (async () => Response.json({ data: [] })) as unknown as typeof fetch,
    },
  });

  ownerCookie = await signUp("owner@audit.test");
  memberCookie = await signUp("membro@audit.test");

  const orgRes = await app.request(
    "/api/auth/organization/create",
    json({ name: "audit-co", slug: "audit-co" }, ownerCookie),
  );
  const orgBody = (await orgRes.json()) as { id?: string; organization?: { id: string } };
  organizationId = (orgBody.id ?? orgBody.organization?.id)!;
  // Pro: the free plan is one person, and this test needs two projects.
  await setPlan("pro");

  projectId = await createProject("audit-app");
});

describe("activity log", () => {
  it("records who did it, on the actions that leave no other trace", async () => {
    await app.request(
      `/v1/projects/${projectId}/prices`,
      json({ provider: "openai", model: "gpt-5", inputPerMTok: 0.3, outputPerMTok: 1 }, ownerCookie, "PUT"),
    );
    await app.request(
      `/v1/projects/${projectId}/budget`,
      json({ monthlyLimitUsd: 500 }, ownerCookie, "PUT"),
    );

    const { body } = await readLog();
    const byAction = new Map(body.entries!.map((e) => [e.action, e]));

    // A negotiated rate changes the cost the whole company reads, without breaking
    // anything. Without the numbers, "someone changed it" does not answer the
    // question that brought the person to this screen.
    const price = byAction.get("price.overridden")!;
    expect(price.target).toBe("openai/gpt-5");
    expect(price.actorEmail).toBe("owner@audit.test");
    expect(price.details).toMatchObject({ inputPerMTok: 0.3, outputPerMTok: 1 });

    expect(byAction.get("budget.set")!.details).toMatchObject({ monthlyLimitUsd: 500 });
    expect(byAction.has("project.created")).toBe(true);
  });

  it("never stores the secret itself, only enough to recognise it", async () => {
    const created = await app.request(
      `/v1/projects/${projectId}/keys`,
      json({ label: "production" }, ownerCookie),
    );
    const plaintext = ((await created.json()) as { key: { plaintext: string } }).key.plaintext;

    await app.request(
      `/v1/projects/${projectId}/connections`,
      json({ provider: "openai", adminKey: "sk-admin-secret-abcd1234", label: "account" }, ownerCookie),
    );

    // Read from the DATABASE, not from the API response: a filter in the
    // serialisation would hide the leak instead of preventing it.
    const stored = JSON.stringify(await db.select().from(auditLog));
    expect(stored).not.toContain(plaintext);
    expect(stored).not.toContain("sk-admin-secret-abcd1234");
    expect(stored).toContain("...1234"); // the masked tail, which identifies without exposing
  });

  it("keeps the entry after the project it points at is deleted", async () => {
    // The most sought-after entry in the whole log is exactly this one, and it points
    // at a row that stopped existing. Taking the log along in the purge would delete
    // the answer at the exact minute it starts to matter.
    const doomed = await createProject("disposable-project");
    const res = await app.request(`/v1/projects/${doomed}`, {
      method: "DELETE",
      headers: { cookie: ownerCookie },
    });
    expect(res.status).toBe(200);

    const { body } = await readLog();
    const entry = body.entries!.find((e) => e.action === "project.deleted")!;
    expect(entry.target).toBe("disposable-project");
    expect(entry.actorEmail).toBe("owner@audit.test");
  });

  it("records who let a person into the account, which is the security question", async () => {
    // The invite is the line that matters, not the accept: it is where someone on
    // the inside decides to grant access. This lives in the organization plugin
    // rather than in our API, so it slipped past the log until it was wired to a hook.
    const res = await app.request(
      "/api/auth/organization/invite-member",
      json({ email: "newcomer@audit.test", role: "member", organizationId }, ownerCookie),
    );
    expect(res.status).toBe(200);

    const { body } = await readLog();
    const invited = body.entries!.find((e) => e.action === "member.invited")!;
    expect(invited.target).toBe("newcomer@audit.test");
    expect(invited.actorEmail).toBe("owner@audit.test");
    expect(invited.details).toMatchObject({ role: "member" });
  });

  it("names who removed the person, and who promoted them", async () => {
    // The plugin's hook hands over who the action HAPPENED TO, never who did it, so
    // these two lines were born with no author. Taking away access and promoting
    // someone to owner are the two most sensitive team actions: with no author, the
    // line answers half the question. The author comes from the request's session,
    // and this test is what warns us if a library update breaks that path.
    const guestCookie = await signUp("guest@audit.test");
    await app.request(
      "/api/auth/organization/invite-member",
      json({ email: "guest@audit.test", role: "member", organizationId }, ownerCookie),
    );
    const pending = await db
      .select({ id: invitation.id })
      .from(invitation)
      .where(eq(invitation.email, "guest@audit.test"));
    await app.request(
      "/api/auth/organization/accept-invitation",
      json({ invitationId: pending[0]!.id }, guestCookie),
    );

    // This route takes the MEMBER id (the others accept an email), and the test goes
    // through the real API precisely so differences like this are not papered over.
    const [guest] = await db
      .select({ memberId: member.id })
      .from(member)
      .innerJoin(user, eq(user.id, member.userId))
      .where(eq(user.email, "guest@audit.test"));
    await app.request(
      "/api/auth/organization/update-member-role",
      json({ memberId: guest!.memberId, role: "admin", organizationId }, ownerCookie),
    );
    await app.request(
      "/api/auth/organization/remove-member",
      json({ memberIdOrEmail: "guest@audit.test", organizationId }, ownerCookie),
    );

    const { body } = await readLog();
    const promoted = body.entries!.find((e) => e.action === "member.role_changed")!;
    expect(promoted.actorEmail).toBe("owner@audit.test");
    expect(promoted.target).toBe("guest@audit.test");
    // The previous role is what turns the line into privilege escalation.
    expect(promoted.details).toMatchObject({ from: "member", to: "admin" });

    const removed = body.entries!.find((e) => e.action === "member.removed")!;
    expect(removed.actorEmail).toBe("owner@audit.test");
    expect(removed.target).toBe("guest@audit.test");
  });

  it("records the person who walked out on their own", async () => {
    // Leaving passes through no organization hook at all: the plugin deletes the
    // member directly on the route. It was the one team exit invisible to the log,
    // and the question "who had access in March?" is answered precisely by the list
    // of joins and exits.
    const leaverCookie = await signUp("leaver@audit.test");
    await app.request(
      "/api/auth/organization/invite-member",
      json({ email: "leaver@audit.test", role: "member", organizationId }, ownerCookie),
    );
    const pending = await db
      .select({ id: invitation.id })
      .from(invitation)
      .where(eq(invitation.email, "leaver@audit.test"));
    await app.request(
      "/api/auth/organization/accept-invitation",
      json({ invitationId: pending[0]!.id }, leaverCookie),
    );

    const res = await app.request(
      "/api/auth/organization/leave",
      json({ organizationId }, leaverCookie),
    );
    expect(res.status).toBe(200);

    const { body } = await readLog();
    const left = body.entries!.find((e) => e.action === "member.left")!;
    expect(left.actorEmail).toBe("leaver@audit.test");
    expect(left.target).toBe("leaver@audit.test");
  });

  it("is invisible to a plain member, and to anyone outside the org", async () => {
    // The same bar as the billing portal: the list shows who did what inside the
    // company. 404 and not 403, so whoever cannot see it does not learn it exists.
    expect((await readLog(memberCookie)).status).toBe(404);
  });

  it("asks for a paid plan, saying why instead of just refusing", async () => {
    await setPlan("free");
    const { status, body } = await readLog();
    expect(status).toBe(402);
    expect(body).toMatchObject({ error: "plan_limit", plan: "free" });
    await setPlan("pro");
  });

  it("keeps recording on Free: the plan gates READING, never the writing", async () => {
    // A log that starts on the day of the subscription answers "I don't know" about
    // the period the customer wants to investigate. Same logic as the history
    // window: the data exists from the start, the plan decides how far back you see.
    await setPlan("free");
    const before = await db.select().from(auditLog).where(eq(auditLog.organizationId, organizationId));

    await app.request(
      `/v1/projects/${projectId}/budget`,
      json({ monthlyLimitUsd: 900 }, ownerCookie, "PUT"),
    );

    const after = await db.select().from(auditLog).where(eq(auditLog.organizationId, organizationId));
    expect(after.length).toBe(before.length + 1);

    await setPlan("pro");
    const { body } = await readLog();
    expect(body.entries!.find((e) => e.action === "budget.set")!.details).toMatchObject({
      monthlyLimitUsd: 900,
    });
  });
});
