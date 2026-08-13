import { beforeAll, describe, expect, it } from "vitest";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { deploys, schema, type Db } from "@kostlens/db";
import { createAuth } from "@kostlens/auth";
import { createApp } from "./app.js";
import { projectUuid } from "./test-ids.js";

let db: Db;
let app: ReturnType<typeof createApp>;
let cookieA: string;
let cookieB: string;
let projectId: string;
/** The same project's UUID: a foreign key, used only where the test writes straight to the database. */
let projectRow: string;

interface DeploysResponse {
  deploys: { id: string; ts: string; sha: string; label: string; day: string }[];
}

/**
 * Markers anchored to TODAY, not to a hand-written date.
 *
 * They used to be "2026-07-10" and "2026-06-30", with the query pinned to
 * `month=2026-07`. That depends on the calendar twice over: reading now respects the
 * plan's window (a free account sees seven days), so a fixed date leaves the window by
 * itself as time passes, and the test would break on a day when nobody touched
 * anything.
 *
 * Today is always inside any window and always in the current month. And the 1st of
 * the previous month is always in the previous month, for any run date, unlike "today
 * minus one month", which on 31 July would give 31 June.
 */
const NOW = new Date();
const MONTH = NOW.toISOString().slice(0, 7);
const PREVIOUS_MONTH = new Date(Date.UTC(NOW.getUTCFullYear(), NOW.getUTCMonth() - 1, 1));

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
    json({ name: email.split("@")[0], email, password: "very-strong-password-123" }),
  );
  expect(res.status).toBe(200);
  return res.headers.get("set-cookie")!.split(";")[0]!;
}

async function createOrg(cookie: string, slug: string): Promise<string> {
  const res = await app.request(
    "/api/auth/organization/create",
    json({ name: slug, slug }, cookie),
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { id?: string; organization?: { id: string } };
  return (body.id ?? body.organization?.id)!;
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

  cookieA = await signUp("alice@deploys.test");
  cookieB = await signUp("bob@deploys.test");
  const orgA = await createOrg(cookieA, "deploy-co");
  await createOrg(cookieB, "deploy-b-co");

  const res = await app.request(
    "/v1/projects",
    json({ name: "deploy-app", organizationId: orgA }, cookieA),
  );
  expect(res.status).toBe(201);
  projectId = ((await res.json()) as { project: { id: string } }).project.id;
  projectRow = await projectUuid(db, projectId);

  await db.insert(deploys).values([
    { projectId: projectRow, ts: NOW, sha: "abc1234", label: "v1.4.0" },
    // Other month: must not appear when querying the current one.
    { projectId: projectRow, ts: PREVIOUS_MONTH, sha: "old0000", label: "v1.3.9" },
  ]);
});

describe("GET /v1/projects/:id/deploys", () => {
  it("returns the month's markers with a day for chart placement", async () => {
    const res = await app.request(`/v1/projects/${projectId}/deploys?month=${MONTH}`, {
      headers: { cookie: cookieA },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as DeploysResponse;
    expect(body.deploys).toHaveLength(1);
    expect(body.deploys[0]!.sha).toBe("abc1234");
    expect(body.deploys[0]!.day).toBe(NOW.toISOString().slice(0, 10));
  });

  it("rejects a malformed month", async () => {
    const res = await app.request(`/v1/projects/${projectId}/deploys?month=julho`, {
      headers: { cookie: cookieA },
    });
    expect(res.status).toBe(400);
  });

  it("hides the project from non-members as 404", async () => {
    const res = await app.request(`/v1/projects/${projectId}/deploys?month=${MONTH}`, {
      headers: { cookie: cookieB },
    });
    expect(res.status).toBe(404);
  });
});
