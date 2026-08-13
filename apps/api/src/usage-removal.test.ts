import { beforeEach, describe, expect, it } from "vitest";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { eq } from "drizzle-orm";
import { events as eventsTable, member, orgPlans, schema, usageDaily, user, type Db } from "@kostlens/db";
import { createAuth } from "@kostlens/auth";
import { createApp } from "./app.js";
import { projectUuid } from "./test-ids.js";

/**
 * Removing usage that should never have arrived.
 *
 * The mistakes this undoes are ordinary and both land on day one: the wrong CSV
 * into the right project, or the OpenTelemetry variables carrying another
 * project's key. Before this, the only way out was deleting the whole project,
 * which takes the correct data too, and on Free is not an escape at all: one
 * project per account means the next move was a second account.
 *
 * What the tests below are really guarding is that it stays a SCALPEL. A
 * delete-by-date-range would be easy to write and would take the good data
 * sitting in the same days, which is a worse outcome than the mistake.
 */

let db: Db;
let app: ReturnType<typeof createApp>;
let cookie: string;
let memberCookie: string;
let organizationId: string;
let projectId: string;
let projectRowId: string;
let keyId: string;

const DAY = "2026-07-10";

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

/** One event, with whatever origin the case needs. */
async function addEvent(opts: { day?: string; source?: "import" | "key"; costUsd: string; model: string }) {
  await db.insert(eventsTable).values({
    id: crypto.randomUUID(),
    projectId: projectRowId,
    apiKeyId: opts.source === "key" ? keyId : null,
    ts: new Date(`${opts.day ?? DAY}T12:00:00.000Z`),
    provider: "anthropic",
    model: opts.model,
    operation: "chat",
    inputTokens: 1000,
    outputTokens: 100,
    cachedTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    status: "ok",
    costUsd: opts.costUsd,
    tags: opts.source === "import" ? { source: "import" } : {},
  });
}

const count = async (source = "all", from = DAY, to = DAY) => {
  const res = await app.request(
    `/v1/projects/${projectId}/usage-removal?from=${from}&to=${to}&source=${source}`,
    { headers: { cookie } },
  );
  return { status: res.status, body: (await res.json()) as { events: number; costUsd: number } };
};

const remove = async (source = "all", from = DAY, to = DAY, who = cookie) =>
  app.request(`/v1/projects/${projectId}/usage?from=${from}&to=${to}&source=${source}`, {
    method: "DELETE",
    headers: { cookie: who },
  });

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

  cookie = await signUp("owner@removal.test");
  memberCookie = await signUp("member@removal.test");

  const orgRes = await app.request(
    "/api/auth/organization/create",
    json({ name: "removal-co", slug: "removal-co" }, cookie),
  );
  const orgBody = (await orgRes.json()) as { id?: string; organization?: { id: string } };
  organizationId = (orgBody.id ?? orgBody.organization?.id)!;
  await db
    .insert(orgPlans)
    .values({ organizationId, plan: "pro" })
    .onConflictDoUpdate({ target: orgPlans.organizationId, set: { plan: "pro" } });

  const projectRes = await app.request("/v1/projects", json({ name: "prod", organizationId }, cookie));
  projectId = ((await projectRes.json()) as { project: { id: string } }).project.id;
  projectRowId = await projectUuid(db, projectId);

  const keyRes = await app.request(`/v1/projects/${projectId}/keys`, json({ label: "otel" }, cookie));
  keyId = ((await keyRes.json()) as { key: { id: string } }).key.id;
});

describe("counting before removing", () => {
  it("says how many events and how much money the button is about to take", async () => {
    // Nobody should have to guess the size of a destructive action, and a count
    // is the only honest way to state it. Same discipline as the CSV preview.
    await addEvent({ source: "import", costUsd: "10.00", model: "claude-opus-4-5" });
    await addEvent({ source: "import", costUsd: "5.00", model: "claude-opus-4-5" });

    const { status, body } = await count("import");
    expect(status).toBe(200);
    expect(body.events).toBe(2);
    expect(body.costUsd).toBe(15);
  });

  it("counts nothing outside the range asked for", async () => {
    await addEvent({ day: "2026-07-10", source: "import", costUsd: "10.00", model: "a" });
    await addEvent({ day: "2026-07-20", source: "import", costUsd: "99.00", model: "b" });

    const { body } = await count("import", "2026-07-01", "2026-07-15");
    expect(body.events).toBe(1);
    expect(body.costUsd).toBe(10);
  });

  it("refuses a backwards or malformed range instead of guessing", async () => {
    expect((await count("all", "2026-07-20", "2026-07-10")).status).toBe(400);
    expect((await count("all", "july", "2026-07-10")).status).toBe(400);
  });
});

describe("removing by source", () => {
  it("removes ONLY the import, leaving what the SDK sent on the same day", async () => {
    /**
     * The property the whole feature exists for. Both mistakes it undoes happen
     * on days that also carry good data, so a delete-by-range would fix the
     * mistake by causing a bigger one.
     */
    await addEvent({ source: "import", costUsd: "10.00", model: "imported-model" });
    await addEvent({ source: "key", costUsd: "7.00", model: "sdk-model" });

    const res = await remove("import");
    expect(res.status).toBe(200);
    expect((await res.json()) as { removed: number }).toMatchObject({ removed: 1 });

    const left = await db.select().from(eventsTable);
    expect(left).toHaveLength(1);
    expect(left[0]!.model).toBe("sdk-model");
  });

  it("removes ONLY what one API key sent, which is the OpenTelemetry mistake", async () => {
    // Someone sets up two projects at once and pastes the wrong key into the
    // exporter. Everything that arrived through that key is the mistake; the
    // rest of the project is not.
    await addEvent({ source: "key", costUsd: "10.00", model: "wrong-project" });
    await addEvent({ source: "import", costUsd: "3.00", model: "kept" });

    const res = await remove(`key:${keyId}`);
    expect((await res.json()) as { removed: number }).toMatchObject({ removed: 1 });

    const left = await db.select().from(eventsTable);
    expect(left).toHaveLength(1);
    expect(left[0]!.model).toBe("kept");
  });

  it("rebuilds the rollups, so the screen stops showing spend whose events are gone", async () => {
    /**
     * The half that is easy to forget. The dashboard reads usage_daily, not the
     * raw events, so deleting events without recomputing leaves the total on
     * screen exactly where it was and the product looks broken in the most
     * alarming way available: money that will not go away.
     */
    await addEvent({ source: "import", costUsd: "10.00", model: "imported-model" });
    await addEvent({ source: "key", costUsd: "7.00", model: "sdk-model" });
    // Rollups as the ingest path would have left them: both events counted.
    await db.insert(usageDaily).values({
      projectId: projectRowId,
      day: DAY,
      provider: "anthropic",
      model: "imported-model",
      feature: "",
      events: 1,
      errors: 0,
      inputTokens: 1000,
      outputTokens: 100,
      cachedTokens: 0,
      costUsd: "10.00",
    });

    await remove("import");

    const rollups = await db.select().from(usageDaily).where(eq(usageDaily.day, DAY));
    // The imported model's row is gone and the SDK's survives, rebuilt from the
    // events that are still there.
    expect(rollups.map((r) => r.model)).toEqual(["sdk-model"]);
    expect(Number(rollups[0]!.costUsd)).toBe(7);
  });

  it("leaves other days alone when it rebuilds", async () => {
    await addEvent({ day: "2026-07-10", source: "import", costUsd: "10.00", model: "a" });
    await addEvent({ day: "2026-07-20", source: "import", costUsd: "99.00", model: "b" });

    await remove("import", "2026-07-10", "2026-07-10");

    const left = await db.select().from(eventsTable);
    expect(left).toHaveLength(1);
    expect(left[0]!.model).toBe("b");
  });
});

describe("who may remove it", () => {
  beforeEach(async () => {
    const [who] = await db.select({ id: user.id }).from(user).where(eq(user.email, "member@removal.test"));
    await db.insert(member).values({
      id: "m-removal",
      organizationId,
      userId: who!.id,
      role: "member",
      createdAt: new Date(),
    });
  });

  it("refuses a plain member, like every other destructive action", async () => {
    await addEvent({ source: "import", costUsd: "10.00", model: "a" });
    expect((await remove("import", DAY, DAY, memberCookie)).status).toBe(404);
    expect(await db.select().from(eventsTable)).toHaveLength(1);
  });

  it("is invisible from another project, so an id from elsewhere removes nothing", async () => {
    await addEvent({ source: "import", costUsd: "10.00", model: "a" });
    const other = await app.request("/v1/projects", json({ name: "staging", organizationId }, cookie));
    const otherId = ((await other.json()) as { project: { id: string } }).project.id;

    const res = await app.request(
      `/v1/projects/${otherId}/usage?from=${DAY}&to=${DAY}&source=import`,
      { method: "DELETE", headers: { cookie } },
    );
    expect(res.status).toBe(200);
    expect((await res.json()) as { removed: number }).toMatchObject({ removed: 0 });
    // The first project's event is untouched: scoping is by project row, not by
    // the range, so a neighbour's cleanup can never reach it.
    expect(await db.select().from(eventsTable)).toHaveLength(1);
  });
});
