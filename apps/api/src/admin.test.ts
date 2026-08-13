import { beforeAll, describe, expect, it } from "vitest";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { jobRuns, schema, type Db } from "@kostlens/db";
import { createAuth } from "@kostlens/auth";
import { createApp } from "./app.js";

let db: Db;
let app: ReturnType<typeof createApp>;
let adminCookie: string;
let userCookie: string;

function json(body: unknown, cookie?: string): RequestInit {
  return {
    method: "POST",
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
  app = createApp({ db, auth, adminEmails: ["Owner@KostLens.test"] }); // case-insensitive

  const signUp = async (email: string) => {
    const res = await app.request(
      "/api/auth/sign-up/email",
      json({ name: email, email, password: "very-strong-password-123" }),
    );
    return res.headers.get("set-cookie")!.split(";")[0]!;
  };
  adminCookie = await signUp("owner@kostlens.test");
  userCookie = await signUp("visitor@kostlens.test");
});

describe("/v1/me admin flag", () => {
  it("reports isAdmin true for the allowlisted user, false otherwise", async () => {
    const asAdmin = await app.request("/v1/me", { headers: { cookie: adminCookie } });
    expect(asAdmin.status).toBe(200);
    expect(await asAdmin.json()).toEqual({ isAdmin: true });

    const asUser = await app.request("/v1/me", { headers: { cookie: userCookie } });
    expect(await asUser.json()).toEqual({ isAdmin: false });
  });
});

describe("/admin access control", () => {
  it("hides the area from non-admins and anonymous (404)", async () => {
    const headerSets: Record<string, string>[] = [{}, { cookie: userCookie }];
    for (const headers of headerSets) {
      const res = await app.request("/admin/stats", { headers });
      expect(res.status).toBe(404);
    }
  });

  it("serves stats to the admin", async () => {
    const res = await app.request("/admin/stats", { headers: { cookie: adminCookie } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, number>;
    expect(body.users).toBe(2);
    expect(body.trackedCostUsd).toBe(0);
  });

  it("reports the job heartbeats, including a job that has only ever failed", async () => {
    // The panel this feeds exists for jobs that fail SILENTLY, so the case that
    // matters is a row with no success at all: it must arrive as a null the
    // screen can call "never", not be filtered out for being incomplete. A job
    // missing from the list looks exactly like a job that is fine.
    await db.insert(jobRuns).values([
      { name: "retention", lastSuccessAt: new Date("2026-07-31T10:00:00Z") },
      {
        name: "price-watch",
        lastFailureAt: new Date("2026-07-31T09:00:00Z"),
        lastError: "source unreachable",
        consecutiveFailures: 4,
      },
    ]);

    const res = await app.request("/admin/stats", { headers: { cookie: adminCookie } });
    const body = (await res.json()) as {
      jobs: { name: string; lastSuccessAt: string | null; consecutiveFailures: number }[];
    };
    const byName = new Map(body.jobs.map((j) => [j.name, j]));
    expect(byName.get("retention")?.lastSuccessAt).toBe("2026-07-31T10:00:00.000Z");
    expect(byName.get("price-watch")?.lastSuccessAt).toBeNull();
    expect(byName.get("price-watch")?.consecutiveFailures).toBe(4);
  });

  it("counts events EXACTLY while the table is small", async () => {
    // The count switched to the planner's estimate above 5 million rows, because
    // count(*) is a full scan and the `events` table holds ALL customers added
    // together. The risk of that change is the reverse: returning an estimate on a
    // small database, where it is badly wrong and the exact number is cheap. Here the
    // table is empty or nearly so, so it has to come back exact, with no approximate
    // flag.
    const res = await app.request("/admin/stats", { headers: { cookie: adminCookie } });
    const body = (await res.json()) as { events: number; eventsApproximate: boolean };
    expect(body.eventsApproximate).toBe(false);
    expect(Number.isInteger(body.events)).toBe(true);
    expect(body.events).toBeGreaterThanOrEqual(0);
  });
});

describe("/admin/prices", () => {
  it("adds a price row that the platform can use immediately", async () => {
    const created = await app.request(
      "/admin/prices",
      json(
        {
          provider: "openai",
          model: "gpt-new",
          inputPerMTok: 1.5,
          outputPerMTok: 7.5,
          effectiveFrom: "2026-07-01T00:00:00Z",
        },
        adminCookie,
      ),
    );
    expect(created.status).toBe(201);

    const list = await app.request("/admin/prices", { headers: { cookie: adminCookie } });
    const body = (await list.json()) as { prices: { model: string }[] };
    expect(body.prices.some((p) => p.model === "gpt-new")).toBe(true);
  });

  it("rejects garbage", async () => {
    const res = await app.request("/admin/prices", json({ model: "no-provider" }, adminCookie));
    expect(res.status).toBe(400);
  });
});
