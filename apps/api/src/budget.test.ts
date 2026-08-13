import { beforeAll, describe, expect, it } from "vitest";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { alerts, schema, type Db } from "@kostlens/db";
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

function json(body: unknown, cookie?: string, method = "POST"): RequestInit {
  return {
    method,
    headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  };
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

  const signUp = async (email: string) => {
    const res = await app.request(
      "/api/auth/sign-up/email",
      json({ name: email, email, password: "very-strong-password-123" }),
    );
    return res.headers.get("set-cookie")!.split(";")[0]!;
  };
  cookieA = await signUp("ana@kostlens.test");
  cookieB = await signUp("beto@kostlens.test");

  const orgRes = await app.request(
    "/api/auth/organization/create",
    json({ name: "ana-co", slug: "ana-co" }, cookieA),
  );
  const orgBody = (await orgRes.json()) as { id?: string; organization?: { id: string } };
  const orgId = orgBody.id ?? orgBody.organization!.id;

  const projRes = await app.request(
    "/v1/projects",
    json({ name: "app", organizationId: orgId }, cookieA),
  );
  projectId = ((await projRes.json()) as { project: { id: string } }).project.id;
  projectRow = await projectUuid(db, projectId);
});

describe("budget CRUD", () => {
  it("starts empty, upserts, updates and deletes", async () => {
    const empty = await app.request(`/v1/projects/${projectId}/budget`, {
      headers: { cookie: cookieA },
    });
    expect(((await empty.json()) as { budget: unknown }).budget).toBeNull();

    const put = await app.request(
      `/v1/projects/${projectId}/budget`,
      json({ monthlyLimitUsd: 100 }, cookieA, "PUT"),
    );
    expect(put.status).toBe(200);

    const update = await app.request(
      `/v1/projects/${projectId}/budget`,
      json({ monthlyLimitUsd: 250.5 }, cookieA, "PUT"),
    );
    expect(((await update.json()) as { budget: { monthlyLimitUsd: number } }).budget).toEqual({
      monthlyLimitUsd: 250.5,
    });

    const get = await app.request(`/v1/projects/${projectId}/budget`, {
      headers: { cookie: cookieA },
    });
    expect(((await get.json()) as { budget: { monthlyLimitUsd: number } }).budget).toEqual({
      monthlyLimitUsd: 250.5,
    });

    const del = await app.request(`/v1/projects/${projectId}/budget`, {
      method: "DELETE",
      headers: { cookie: cookieA },
    });
    expect(del.status).toBe(200);

    const after = await app.request(`/v1/projects/${projectId}/budget`, {
      headers: { cookie: cookieA },
    });
    expect(((await after.json()) as { budget: unknown }).budget).toBeNull();
  });

  it("rejects invalid limits", async () => {
    for (const monthlyLimitUsd of [0, -5, "cem", null]) {
      const res = await app.request(
        `/v1/projects/${projectId}/budget`,
        json({ monthlyLimitUsd }, cookieA, "PUT"),
      );
      expect(res.status).toBe(400);
    }
  });

  it("is invisible to non-members (404)", async () => {
    const get = await app.request(`/v1/projects/${projectId}/budget`, {
      headers: { cookie: cookieB },
    });
    expect(get.status).toBe(404);

    const put = await app.request(
      `/v1/projects/${projectId}/budget`,
      json({ monthlyLimitUsd: 1 }, cookieB, "PUT"),
    );
    expect(put.status).toBe(404);
  });
});

describe("alert history", () => {
  it("lists alerts newest first", async () => {
    await db.insert(alerts).values([
      {
        projectId: projectRow,
        kind: "anomaly",
        dedupeKey: "anomaly:2026-07-14",
        title: "old",
        body: "b",
        sentAt: new Date("2026-07-14T10:00:00Z"),
      },
      {
        projectId: projectRow,
        kind: "budget_80",
        dedupeKey: "budget80:2026-07",
        title: "new",
        body: "b",
        sentAt: new Date("2026-07-15T10:00:00Z"),
      },
    ]);

    const res = await app.request(`/v1/projects/${projectId}/alerts`, {
      headers: { cookie: cookieA },
    });
    const body = (await res.json()) as { alerts: { title: string }[] };
    expect(body.alerts.map((a) => a.title)).toEqual(["new", "old"]);
  });
});
