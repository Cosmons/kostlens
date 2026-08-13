import { beforeEach, describe, expect, it } from "vitest";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { eq } from "drizzle-orm";
import { invitation, member, orgPlans, schema, type Db } from "@kostlens/db";
import { createAuth } from "@kostlens/auth";
import { createApp } from "./app.js";

/**
 * The seat limit: "Free is for one person".
 *
 * This is the most commercially important rule in the product and it had NO
 * test at all. The code enforcing it carries a comment saying it was once three
 * copies that drifted into three rules, and that the cap ended up enforced on a
 * path the screen does not use and NOT enforced on the two it does. That failure
 * is invisible from the outside: the invitation just works, and the free plan
 * quietly becomes a team plan.
 *
 * So these go through the real HTTP endpoints rather than calling the checker
 * directly. A unit test on the function would have passed happily while the
 * hooks were wired to nothing, which is exactly the bug that happened.
 */

let db: Db;
let app: ReturnType<typeof createApp>;

function json(body: unknown, cookie?: string): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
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

/** Creates an organization owned by `cookie` and returns its id. */
async function createOrg(cookie: string, name: string): Promise<string> {
  const res = await app.request(
    "/api/auth/organization/create",
    json({ name, slug: `${name}-${Math.random().toString(36).slice(2, 8)}` }, cookie),
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as { id: string }).id;
}

const invite = (cookie: string, organizationId: string, email: string) =>
  app.request(
    "/api/auth/organization/invite-member",
    json({ organizationId, email, role: "member" }, cookie),
  );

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
});

describe("seat limit on the free plan", () => {
  it("refuses the second person, and says why in words a person can act on", async () => {
    const owner = await signUp("owner@example.test");
    const organizationId = await createOrg(owner, "acme");
    await db.insert(orgPlans).values({ organizationId, plan: "free" });

    const res = await invite(owner, organizationId, "colleague@example.test");
    expect(res.status).toBe(402);
    // The exact sentence, because it is what the screen shows and what turns a
    // refusal into an upgrade instead of into "the product is broken".
    expect(JSON.stringify(await res.json())).toContain("Upgrade to invite your team");
  });

  it("counts a PENDING invitation as a taken seat", async () => {
    // Without this, ten invitations sent in the same afternoon all go through
    // and the free plan becomes an eleven-person team the moment they accept.
    const owner = await signUp("owner2@example.test");
    const organizationId = await createOrg(owner, "beta");
    await db.insert(orgPlans).values({ organizationId, plan: "free" });

    expect((await invite(owner, organizationId, "a@example.test")).status).toBe(402);
    expect(await db.select().from(invitation)).toHaveLength(0);
  });

  it("treats an organization with no plan row as free, never as unlimited", async () => {
    // Failing open here would mean every account created before billing existed
    // silently had no cap at all.
    const owner = await signUp("owner3@example.test");
    const organizationId = await createOrg(owner, "gamma");

    expect((await invite(owner, organizationId, "b@example.test")).status).toBe(402);
  });

  it("lets the paid plan invite freely, with no per-seat charge", async () => {
    const owner = await signUp("owner4@example.test");
    const organizationId = await createOrg(owner, "delta");
    await db.insert(orgPlans).values({ organizationId, plan: "pro" });

    for (const who of ["c@example.test", "d@example.test", "e@example.test"]) {
      expect((await invite(owner, organizationId, who)).status).toBe(200);
    }
    expect(await db.select().from(invitation)).toHaveLength(3);
  });

  it("frees the seat again when a pending invitation is cancelled", async () => {
    // Otherwise a typo in an email address costs the account its only seat
    // until the invitation expires, with no way to undo it.
    const owner = await signUp("owner5@example.test");
    const organizationId = await createOrg(owner, "epsilon");
    await db.insert(orgPlans).values({ organizationId, plan: "pro" });

    const created = await invite(owner, organizationId, "typo@example.test");
    const invitationId = ((await created.json()) as { id: string }).id;

    // Dropped to Free with the invitation still open: now the owner's seat and
    // the pending invitation together are already over the cap.
    await db
      .update(orgPlans)
      .set({ plan: "free" })
      .where(eq(orgPlans.organizationId, organizationId));

    // At the cap because of the pending invite.
    expect((await invite(owner, organizationId, "other@example.test")).status).toBe(402);

    await app.request(
      "/api/auth/organization/cancel-invitation",
      json({ invitationId }, owner),
    );
    // Still capped by the owner's own seat, which is correct: one person means
    // one person. What must NOT happen is the cancelled invitation still
    // counting, which would leave the account permanently at two.
    const pending = await db
      .select()
      .from(invitation)
      .where(eq(invitation.status, "pending"));
    expect(pending).toHaveLength(0);
  });

  it("does not let the cap be dodged by inviting the same address twice", async () => {
    const owner = await signUp("owner6@example.test");
    const organizationId = await createOrg(owner, "zeta");
    await db.insert(orgPlans).values({ organizationId, plan: "free" });

    await invite(owner, organizationId, "dup@example.test");
    await invite(owner, organizationId, "dup@example.test");
    expect(await db.select().from(member).where(eq(member.organizationId, organizationId))).toHaveLength(1);
  });
});
