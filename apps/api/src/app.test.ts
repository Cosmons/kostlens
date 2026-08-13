import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { and, eq } from "drizzle-orm";
import {
  apiKeys,
  events as eventsTable,
  orgPlans,
  schema,
  usageDaily,
  userDaily,
  type Db,
} from "@kostlens/db";
import { createAuth } from "@kostlens/auth";
import { createApp } from "./app.js";
import { projectUuid } from "./test-ids.js";

let db: Db;
let app: ReturnType<typeof createApp>;
let cookieA: string;
let cookieB: string;
let orgA: string;
let projectId: string;
/** The same project's UUID: a foreign key, used only where the test writes straight to the database. */
let projectRow: string;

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
  const setCookie = res.headers.get("set-cookie");
  expect(setCookie).toBeTruthy();
  return setCookie!.split(";")[0]!;
}

/**
 * Every test organization is born on PRO.
 *
 * The free plan is ONE project and ONE person (see PLANS), and almost every test
 * here needs two projects or a second member to exercise what it actually cares
 * about: duplicate names, pagination, roles. Leaving them on Free would make each of
 * those fail with a 402 for a reason that is not their subject.
 *
 * The limits themselves have their own isolated test.
 */
async function onPro(organizationId: string): Promise<void> {
  await db.insert(orgPlans).values({ organizationId, plan: "pro" }).onConflictDoNothing();
}

async function createOrg(cookie: string, slug: string): Promise<string> {
  const res = await app.request(
    "/api/auth/organization/create",
    json({ name: slug, slug }, cookie),
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { id?: string; organization?: { id: string } };
  const id = (body.id ?? body.organization?.id)!;
  expect(id).toBeTruthy();
  await onPro(id);
  return id;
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

  cookieA = await signUp("alice@kostlens.test");
  cookieB = await signUp("bob@kostlens.test");
  orgA = await createOrg(cookieA, "alice-co");
  await createOrg(cookieB, "bob-co");

  // Alice creates her project through the API.
  const res = await app.request("/v1/projects", json({ name: "prod-app", organizationId: orgA }, cookieA));
  expect(res.status).toBe(201);
  projectId = ((await res.json()) as { project: { id: string } }).project.id;
  projectRow = await projectUuid(db, projectId);

  // Seed rollups + events for Alice's project.
  await db.insert(usageDaily).values([
    {
      projectId: projectRow,
      day: "2026-06-01",
      provider: "openai",
      model: "gpt-test",
      feature: "",
      events: 100,
      errors: 2,
      inputTokens: 1_000_000,
      outputTokens: 200_000,
      cachedTokens: 0,
      costUsd: "10.00000000",
    },
    {
      projectId: projectRow,
      day: "2026-06-02",
      provider: "google",
      model: "gemini-test",
      feature: "summary",
      events: 50,
      errors: 0,
      inputTokens: 2_000_000,
      outputTokens: 100_000,
      cachedTokens: 500_000,
      costUsd: "30.00000000",
    },
  ]);
  await db.insert(userDaily).values([
    { projectId: projectRow, day: "2026-06-01", endUserId: "cus_1", events: 60, costUsd: "20.00000000" },
    { projectId: projectRow, day: "2026-06-02", endUserId: "cus_2", events: 10, costUsd: "5.00000000" },
  ]);

  const [key] = await db
    .insert(apiKeys)
    .values({ projectId: projectRow, keyHash: "x".repeat(64), label: "seed" })
    .returning({ id: apiKeys.id });
  const baseEvent = {
    projectId: projectRow,
    apiKeyId: key!.id,
    provider: "openai",
    model: "gpt-test",
    operation: "chat",
    inputTokens: 100,
    outputTokens: 50,
    cachedTokens: 0,
    reasoningTokens: 0,
    status: "ok",
    costUsd: "0.10000000",
    priceUnknown: false,
    tags: {},
  };
  await db.insert(eventsTable).values([
    { ...baseEvent, id: randomUUID(), ts: new Date("2026-06-01T10:00:00Z") },
    { ...baseEvent, id: randomUUID(), ts: new Date("2026-06-01T11:00:00Z"), status: "error" },
    { ...baseEvent, id: randomUUID(), ts: new Date("2026-06-01T12:00:00Z"), model: "gemini-test" },
  ]);
});

describe("authentication", () => {
  it("rejects /v1 requests without a session", async () => {
    const res = await app.request(`/v1/projects/${projectId}/overview`);
    expect(res.status).toBe(401);
  });
});

describe("anti-IDOR (the Krayli lesson)", () => {
  it("hides Alice's project from Bob on every route - as 404, not 403", async () => {
    const routes = [
      `/v1/projects/${projectId}/overview`,
      `/v1/projects/${projectId}/breakdown`,
      `/v1/projects/${projectId}/users`,
      `/v1/projects/${projectId}/events`,
      `/v1/projects/${projectId}/keys`,
    ];
    for (const route of routes) {
      const res = await app.request(route, { headers: { cookie: cookieB } });
      expect(res.status, route).toBe(404);
    }

    const createKey = await app.request(`/v1/projects/${projectId}/keys`, json({}, cookieB));
    expect(createKey.status).toBe(404);
  });

  it("does not let Bob create a project in Alice's organization", async () => {
    const res = await app.request(
      "/v1/projects",
      json({ name: "intruder", organizationId: orgA }, cookieB),
    );
    expect(res.status).toBe(404);
  });

  it("lists only the caller's projects", async () => {
    const res = await app.request("/v1/projects", { headers: { cookie: cookieB } });
    const body = (await res.json()) as { projects: unknown[] };
    expect(body.projects).toHaveLength(0);
  });
});

/**
 * The API speaks ONE project id: the public, twelve-character one. The UUID is the
 * primary key and a foreign key in seven tables, and it never leaves the database.
 *
 * What these tests lock down is consistency: the id the API RETURNS has to be the
 * same one it ACCEPTS back. It has been broken before: `POST /v1/projects` returned
 * the UUID as `id`, an identifier no route of the API itself recognised.
 */
describe("project id", () => {
  it("is short, and identical on create and on list", async () => {
    const created = await app.request(
      "/v1/projects",
      json({ name: "consistent-id", organizationId: orgA }, cookieA),
    );
    const fresh = ((await created.json()) as { project: { id: string } }).project.id;
    expect(fresh.length).toBeLessThan(20);

    const list = await app.request("/v1/projects", { headers: { cookie: cookieA } });
    const { projects } = (await list.json()) as { projects: { id: string }[] };
    expect(projects.map((p) => p.id)).toContain(fresh);
  });

  it("the id returned on create works on every route, read and write", async () => {
    const overview = await app.request(`/v1/projects/${projectId}/overview`, {
      headers: { cookie: cookieA },
    });
    expect(overview.status).toBe(200);

    const key = await app.request(`/v1/projects/${projectId}/keys`, json({ label: "t" }, cookieA));
    expect(key.status).toBe(201);
  });

  it("never leaks the UUID in any project response", async () => {
    const list = await app.request("/v1/projects", { headers: { cookie: cookieA } });
    const text = await list.text();
    // This project's real UUID must not appear in the body.
    expect(text).not.toContain(projectRow);
  });

  it("a made-up id returns 404, not a database error", async () => {
    // While the lookup went through the `uuid` column, any text that was not a UUID
    // made Postgres abort with a syntax error: a 500 where a 404 belonged.
    for (const id of ["does-not-exist", "zzzzzzzzzzzz", "'; drop table projects; --"]) {
      const res = await app.request(`/v1/projects/${encodeURIComponent(id)}/overview`, {
        headers: { cookie: cookieA },
      });
      expect(res.status, id).toBe(404);
    }
  });

  it("the id grants NO access to someone outside the team", async () => {
    const res = await app.request(`/v1/projects/${projectId}/overview`, {
      headers: { cookie: cookieB },
    });
    expect(res.status).toBe(404);
  });
});

describe("key management", () => {
  it("creates a key (plaintext shown once), lists without hash, revokes", async () => {
    const created = await app.request(
      `/v1/projects/${projectId}/keys`,
      json({ label: "prod" }, cookieA),
    );
    expect(created.status).toBe(201);
    const { key } = (await created.json()) as {
      key: { id: string; plaintext: string; label: string };
    };
    expect(key.plaintext).toMatch(/^kl_live_[0-9a-f]{48}$/);

    const list = await app.request(`/v1/projects/${projectId}/keys`, {
      headers: { cookie: cookieA },
    });
    const listBody = (await list.json()) as { keys: Record<string, unknown>[] };
    const listed = listBody.keys.find((k) => k.id === key.id)!;
    expect(listed).toBeDefined();
    expect(JSON.stringify(listed)).not.toContain("hash");
    expect(JSON.stringify(listBody)).not.toContain(key.plaintext);

    const revoked = await app.request(
      `/v1/projects/${projectId}/keys/${key.id}/revoke`,
      json({}, cookieA),
    );
    expect(revoked.status).toBe(200);

    const [row] = await db
      .select()
      .from(apiKeys)
      .where(and(eq(apiKeys.id, key.id), eq(apiKeys.projectId, projectRow)));
    expect(row!.revokedAt).not.toBeNull();
  });

  it("renames a key WITHOUT touching the secret or the row it is attached to", async () => {
    /**
     * The property that makes rename worth an endpoint. If renaming rotated the
     * key, or created a new row, every place the secret is pasted would stop
     * reporting and `events.api_key_id` would stop explaining an already
     * invoiced month. The whole point is that only the label moves.
     */
    const created = await app.request(
      `/v1/projects/${projectId}/keys`,
      json({ label: "test" }, cookieA),
    );
    const { key } = (await created.json()) as { key: { id: string; plaintext: string } };
    const [before] = await db.select().from(apiKeys).where(eq(apiKeys.id, key.id));

    const renamed = await app.request(`/v1/projects/${projectId}/keys/${key.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie: cookieA },
      body: JSON.stringify({ label: "production ingest" }),
    });
    expect(renamed.status).toBe(200);

    const [after] = await db.select().from(apiKeys).where(eq(apiKeys.id, key.id));
    expect(after!.label).toBe("production ingest");
    expect(after!.id).toBe(before!.id);
    expect(after!.keyHash).toBe(before!.keyHash);
    expect(after!.revokedAt).toBeNull();
  });

  it("refuses an empty name and a key from another project", async () => {
    const created = await app.request(
      `/v1/projects/${projectId}/keys`,
      json({ label: "prod" }, cookieA),
    );
    const { key } = (await created.json()) as { key: { id: string } };

    for (const label of ["", "   "]) {
      const res = await app.request(`/v1/projects/${projectId}/keys/${key.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", cookie: cookieA },
        body: JSON.stringify({ label }),
      });
      expect(res.status).toBe(400);
    }

    /**
     * Scoped by project, like the revoke beside it. Alice owns both projects
     * here on purpose: the request must fail because the key does not belong to
     * the project in the path, not because the caller lacked permission. Using
     * a stranger's project would pass even with the scoping clause deleted.
     */
    const other = await app.request(
      "/v1/projects",
      json({ name: "other", organizationId: orgA }, cookieA),
    );
    const otherId = ((await other.json()) as { project: { id: string } }).project.id;
    const res = await app.request(`/v1/projects/${otherId}/keys/${key.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie: cookieA },
      body: JSON.stringify({ label: "wrong project" }),
    });
    expect(res.status).toBe(404);
  });
});

describe("query endpoints (authenticated)", () => {
  it("daily returns day × provider rows for the stacked chart", async () => {
    const res = await app.request(`/v1/projects/${projectId}/daily?month=2026-06`, {
      headers: { cookie: cookieA },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      rows: { day: string; provider: string; costUsd: number }[];
    };
    expect(body.rows).toEqual([
      { day: "2026-06-01", provider: "openai", costUsd: 10 },
      { day: "2026-06-02", provider: "google", costUsd: 30 },
    ]);
  });

  it("overview returns totals and projection", async () => {
    const res = await app.request(`/v1/projects/${projectId}/overview?month=2026-06`, {
      headers: { cookie: cookieA },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.monthToDateUsd).toBe(40);
    expect(body.projectedUsd).toBe(40);
    // A number on every response, for every project, forever. A browser left
    // open across a deploy is running the previous bundle: see projection.ts.
    expect(typeof body.projectedUsd).toBe("number");
    // When data last ARRIVED, not when this request ran. It is what turns a
    // silent SDK into something visible instead of a flat chart nobody
    // questions, so it must not be scoped to the month being read.
    expect(body.lastEventAt).not.toBeNull();
    expect(body.events).toBe(150);
    expect((body.topModels as { model: string }[])[0]!.model).toBe("gemini-test");
  });

  it("breakdown groups by provider", async () => {
    const res = await app.request(`/v1/projects/${projectId}/breakdown?by=provider`, {
      headers: { cookie: cookieA },
    });
    const body = (await res.json()) as { rows: { key: string; costUsd: number }[] };
    expect(body.rows.map((r) => r.key)).toEqual(["google", "openai"]);
  });

  it("users ranks end users by cost", async () => {
    const res = await app.request(`/v1/projects/${projectId}/users`, {
      headers: { cookie: cookieA },
    });
    const body = (await res.json()) as { users: { endUserId: string }[] };
    expect(body.users[0]!.endUserId).toBe("cus_1");
  });

  it("says how much of the period no customer accounts for", async () => {
    /**
     * The seed is $40 of spend with $25 of it tagged, so a third of this
     * screen's subject matter belongs to nobody. Only a call carrying an
     * endUserId reaches user_daily, and what falls in that gap is the work
     * nobody triggered by hand: nightly jobs, retries, evaluation runs. It is
     * real spend, usually caused by particular customers, so a ranking that
     * omits it silently makes the expensive accounts read as cheap.
     */
    const res = await app.request(`/v1/projects/${projectId}/users`, {
      headers: { cookie: cookieA },
    });
    const body = (await res.json()) as {
      users: { costUsd: number }[];
      totalUsd: number;
      attributedUsd: number;
      unattributedUsd: number;
    };

    expect(body.totalUsd).toBe(40);
    expect(body.attributedUsd).toBe(25);
    expect(body.unattributedUsd).toBe(15);
    // The whole point: the rows on screen do NOT add up to the total.
    expect(body.users.reduce((s, u) => s + u.costUsd, 0)).toBe(25);
  });

  it("computes the attributed side beyond the row limit", async () => {
    // The tempting version of this feature adds up the rows it just returned,
    // which is capped by `limit`. On a project with more customers than the cap
    // that understates the attributed side and reports a gap that is not there,
    // which is the same defect it exists to fix, pointed the other way.
    const res = await app.request(`/v1/projects/${projectId}/users?limit=1`, {
      headers: { cookie: cookieA },
    });
    const body = (await res.json()) as {
      users: unknown[];
      attributedUsd: number;
      unattributedUsd: number;
    };
    expect(body.users).toHaveLength(1);
    expect(body.attributedUsd).toBe(25);
    expect(body.unattributedUsd).toBe(15);
  });

  it("events paginates with a cursor", async () => {
    const res = await app.request(`/v1/projects/${projectId}/events?limit=2`, {
      headers: { cookie: cookieA },
    });
    const body = (await res.json()) as { events: unknown[]; nextCursor: string | null };
    expect(body.events).toHaveLength(2);
    expect(body.nextCursor).not.toBeNull();

    const res2 = await app.request(
      `/v1/projects/${projectId}/events?limit=2&cursor=${encodeURIComponent(body.nextCursor!)}`,
      { headers: { cookie: cookieA } },
    );
    const body2 = (await res2.json()) as { events: unknown[]; nextCursor: string | null };
    expect(body2.events).toHaveLength(1);
    expect(body2.nextCursor).toBeNull();
  });
});

describe("request pagination with tied timestamps", () => {
  it("skips no rows when several events land on the same instant", async () => {
    // A tie on `ts` is not a rare case: a file import writes the whole day at
    // T12:00:00Z, so a day with 300 combinations becomes 300 events with the same
    // timestamp down to the microsecond. With a pure `ts` cursor, the first page
    // consumed part of that instant and the next skipped ALL the rest of it: the
    // person saw 2 of 5 requests and the other 3 simply did not exist on screen.
    const sameInstant = new Date("2026-06-15T12:00:00.000Z");
    const created = await app.request(
      "/v1/projects",
      json({ name: "tied", organizationId: orgA }, cookieA),
    );
    expect(created.status).toBe(201);
    const projectId = ((await created.json()) as { project: { id: string } }).project.id;
    const projectRow = await projectUuid(db, projectId);
    for (let i = 0; i < 5; i += 1) {
      await db.insert(eventsTable).values({
        id: randomUUID(),
        projectId: projectRow,
        apiKeyId: null,
        ts: sameInstant,
        provider: "openai",
        model: "gpt-test",
        operation: "chat",
        inputTokens: 10,
        outputTokens: 5,
        cachedTokens: 0,
        reasoningTokens: 0,
        status: "ok",
        costUsd: "1.00000000",
        tags: {},
      });
    }

    const seen = new Set<string>();
    let cursor: string | null = null;
    for (let page = 0; page < 10; page += 1) {
      const url =
        `/v1/projects/${projectId}/events?limit=2` +
        (cursor ? `&cursor=${encodeURIComponent(cursor)}` : "");
      const res = await app.request(url, { headers: { cookie: cookieA } });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        events: { id: string }[];
        nextCursor: string | null;
      };
      for (const e of body.events) {
        // A row repeated across pages would be the other half of the same bug.
        expect(seen.has(e.id)).toBe(false);
        seen.add(e.id);
      }
      cursor = body.nextCursor;
      if (!cursor) break;
    }

    expect(seen.size).toBe(5);
  });

  it("rejects a malformed cursor instead of blowing up in the database", async () => {
    const res = await app.request(
      `/v1/projects/${projectId}/events?cursor=${encodeURIComponent("2026-06-15T12:00:00.000Z|not-a-uuid")}`,
      { headers: { cookie: cookieA } },
    );
    expect(res.status).toBe(400);
  });
});

describe("sorting requests by cost", () => {
  /**
   * "Which call cost me the most?" is the only direct cost question the product did
   * not answer on any screen. The risk of a useless test here is high: sorting by
   * date and by cost give the SAME result if the data is inserted in ascending order
   * of price, and then the test passes with the feature broken. So the expensive call
   * is written in the MIDDLE, with the oldest timestamp of all. The two orders
   * diverge on purpose.
   */
  let projectId: string;
  let projectRow: string;

  beforeAll(async () => {
    const created = await app.request(
      "/v1/projects",
      json({ name: "ranking", organizationId: orgA }, cookieA),
    );
    projectId = ((await created.json()) as { project: { id: string } }).project.id;
    projectRow = await projectUuid(db, projectId);

    // Relative to now, never fixed dates. The expensive row was pinned to
    // 2026-05-01 and the events route only reads inside the plan's window (90
    // days on Pro), so the row silently left the window and the test started
    // failing on a day when nothing had changed. Days, not calendar dates.
    const day = (ago: number) => new Date(Date.now() - ago * 24 * 60 * 60 * 1000).toISOString();
    const sample: { when: string; cost: string; model: string }[] = [
      { when: day(20), cost: "0.01000000", model: "cheap-1" },
      { when: day(40), cost: "9.90000000", model: "expensive" },
      { when: day(10), cost: "0.02000000", model: "cheap-2" },
    ];
    for (const l of sample) {
      await db.insert(eventsTable).values({
        id: randomUUID(),
        projectId: projectRow,
        apiKeyId: null,
        ts: new Date(l.when),
        provider: "openai",
        model: l.model,
        operation: "chat",
        inputTokens: 10,
        outputTokens: 5,
        cachedTokens: 0,
        reasoningTokens: 0,
        status: "ok",
        costUsd: l.cost,
        tags: {},
      });
    }
  });

  it("without sort, the most RECENT comes first", async () => {
    const res = await app.request(`/v1/projects/${projectId}/events`, {
      headers: { cookie: cookieA },
    });
    const { events } = (await res.json()) as { events: { model: string }[] };
    expect(events[0]!.model).toBe("cheap-2");
  });

  it("with sort=cost, the most EXPENSIVE comes first, even when it is the oldest", async () => {
    const res = await app.request(`/v1/projects/${projectId}/events?sort=cost`, {
      headers: { cookie: cookieA },
    });
    const { events, nextCursor } = (await res.json()) as {
      events: { model: string; costUsd: number }[];
      nextCursor: string | null;
    };
    expect(events.map((e) => e.model)).toEqual(["expensive", "cheap-2", "cheap-1"]);
    // A ranking does not paginate: returning a cursor would make the screen offer
    // "load more" on a list that already ended.
    expect(nextCursor).toBeNull();
  });

  it("the filter still applies inside the ranking", async () => {
    // Without this, "the most expensive of THIS model" would return the most
    // expensive of all of them. A ranking that ignores the filter is worse than no
    // ranking, because it looks like it answered.
    const res = await app.request(`/v1/projects/${projectId}/events?sort=cost&model=cheap-1`, {
      headers: { cookie: cookieA },
    });
    const { events } = (await res.json()) as { events: { model: string }[] };
    expect(events).toHaveLength(1);
    expect(events[0]!.model).toBe("cheap-1");
  });

  it("the model filter matches on a substring, case-insensitively", async () => {
    // The field on screen says "Filter by model..." and it was exact equality:
    // typing `cheap` in a project full of `cheap-1` and `cheap-2` returned "no
    // requests match these filters". Nobody memorises the whole id.
    const partial = await app.request(`/v1/projects/${projectId}/events?model=ChEa`, {
      headers: { cookie: cookieA },
    });
    const { events } = (await partial.json()) as { events: { model: string }[] };
    expect(events.map((e) => e.model).sort()).toEqual(["cheap-1", "cheap-2"]);
  });

  it("a typed wildcard is text, not a wildcard", async () => {
    // Without escaping, `%` would match everything and the search would return rows
    // that do not contain what was looked for, reinterpreted without telling anyone.
    const res = await app.request(`/v1/projects/${projectId}/events?model=${encodeURIComponent("%")}`, {
      headers: { cookie: cookieA },
    });
    const { events } = (await res.json()) as { events: unknown[] };
    expect(events).toHaveLength(0);
  });
});

describe("an empty Customers page says which tag keys DID arrive", () => {
  /**
   * "Add the endUserId tag" is the right answer for somebody who tagged
   * nothing, and the wrong one for somebody who tagged `end_user_id`. That
   * person knows they added it, so the screen reads as broken and there is
   * nowhere for them to go.
   *
   * The case is built in rather than hypothetical. The event schema is strict
   * at the top level and refuses an unknown FIELD with a 400, on purpose, so
   * `inputToken` without the s is a visible error instead of a silent zero.
   * Tags sit one level below under a catchall that accepts any key, because
   * custom tags are a feature. So a near miss of a reserved key is accepted,
   * stored, and invisible.
   *
   * Raised by a reader on 10/08/2026: the person who makes that typo
   * is by definition not the person reading the docs.
   */
  let taggedWrong: string;
  let taggedRight: string;
  let taggedPartly: string;

  beforeAll(async () => {
    /**
     * `endUserId` is a COLUMN as well as a tag, denormalised by the ingest so
     * the ranking can be indexed. A fixture that writes only the tag is not
     * what production stores, and it made the "stays quiet" case pass for the
     * wrong reason: the event looked untagged to the very query under test.
     */
    const mk = async (name: string, events: { tags: Record<string, string>; user?: string }[]) => {
      const created = await app.request(
        "/v1/projects",
        json({ name, organizationId: orgA }, cookieA),
      );
      const id = ((await created.json()) as { project: { id: string } }).project.id;
      const row = await projectUuid(db, id);
      for (const e of events) {
        await db.insert(eventsTable).values({
          id: randomUUID(),
          projectId: row,
          apiKeyId: null,
          ts: new Date(),
          provider: "openai",
          model: "gpt-test",
          operation: "chat",
          inputTokens: 10,
          outputTokens: 5,
          cachedTokens: 0,
          reasoningTokens: 0,
          status: "ok",
          costUsd: "0.10000000",
          priceUnknown: false,
          endUserId: e.user ?? null,
          tags: e.tags,
        });
        if (e.user) {
          await db.insert(userDaily).values({
            projectId: row,
            day: new Date().toISOString().slice(0, 10),
            endUserId: e.user,
            events: 1,
            costUsd: "0.10000000",
          });
        }
      }
      return id;
    };

    taggedWrong = await mk("wrong-key", [
      { tags: { end_user_id: "cus_42", feature: "summary" } },
    ]);
    taggedRight = await mk("right-key", [{ tags: { endUserId: "cus_7" }, user: "cus_7" }]);
    // The quiet case: the ranking fills up and is still short.
    taggedPartly = await mk("partly-wrong", [
      { tags: { endUserId: "cus_9" }, user: "cus_9" },
      { tags: { end_user_id: "cus_10" } },
    ]);
  });

  const users = async (id: string) => {
    const res = await app.request(`/v1/projects/${id}/users?limit=200`, {
      headers: { cookie: cookieA },
    });
    return (await res.json()) as { users: unknown[]; tagKeysSeen: string[] };
  };

  it("prints back the key the caller actually used", async () => {
    const body = await users(taggedWrong);
    expect(body.users).toHaveLength(0);
    // The whole point: `end_user_id` is on the screen, so the person who typed
    // it recognises their own mistake instead of being told to do what they did.
    expect(body.tagKeysSeen).toContain("end_user_id");
    expect(body.tagKeysSeen).toContain("feature");
  });

  it("stays quiet when every call is tagged correctly", async () => {
    const body = await users(taggedRight);
    expect(body.users).toHaveLength(1);
    // Nothing is missing from the ranking, so there is nothing to reflect back.
    // A line that appears on a healthy project teaches its reader to ignore it.
    expect(body.tagKeysSeen).toEqual([]);
  });

  /**
   * The quiet failure, and the reason the condition is not "the ranking is
   * empty". Most calls carry the right key and a few carry the typo: the table
   * fills up, nothing looks wrong, and the total is simply short. Raised by
   * a reader after the first version shipped.
   */
  it("speaks up when the ranking is populated and still short", async () => {
    const body = await users(taggedPartly);
    expect(body.users).toHaveLength(1);
    expect(body.tagKeysSeen).toContain("end_user_id");
    // And never the key that IS working, which would read as an accusation
    // against the calls that are right.
    expect(body.tagKeysSeen).not.toContain("endUserId");
  });
});
