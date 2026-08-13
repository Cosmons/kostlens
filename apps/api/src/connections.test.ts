import { beforeAll, describe, expect, it, vi } from "vitest";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import {
  events as eventsTable,
  usageDaily,
  importedUsageDaily,
  modelPrices,
  orgPlans,
  providerConnections,
  schema,
  type Db,
} from "@kostlens/db";
import { encryptSecret } from "@kostlens/connectors";
import { createAuth } from "@kostlens/auth";
import { createApp } from "./app.js";
import { projectUuid } from "./test-ids.js";

const MASTER_KEY = "test-master-key";

/**
 * The provider import lands in the PREVIOUS month, on purpose.
 *
 * It writes into the same project the `GET /imported` block queries, and that block
 * sums the whole month. With both in the same month, its total starts carrying $1.50
 * that is not its own, and the test that breaks is the other one, with a message that
 * does not point back here. A different month is what keeps each of them answering
 * only for what it seeded.
 *
 * The date is relative because a fixed date would fall in the current month once a
 * year.
 */
const PREVIOUS_MONTH = new Date();
PREVIOUS_MONTH.setUTCDate(1);
PREVIOUS_MONTH.setUTCMonth(PREVIOUS_MONTH.getUTCMonth() - 1);

const anthropicFixture = {
  data: [
    {
      starting_at: `${PREVIOUS_MONTH.toISOString().slice(0, 8)}14T00:00:00Z`,
      results: [
        {
          model: "claude-haiku-4-5",
          uncached_input_tokens: 1_000_000,
          output_tokens: 100_000,
        },
      ],
    },
  ],
  has_more: false,
};

let db: Db;
let app: ReturnType<typeof createApp>;
let cookieA: string;
let cookieB: string;
let projectId: string;
/** The same project's UUID: a foreign key, used only where the test writes straight to the database. */
let projectRow: string;
let connectionId: string;
let providerFetch: ReturnType<typeof vi.fn>;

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

  await db.insert(modelPrices).values({
    provider: "anthropic",
    model: "claude-haiku-4-5",
    inputPerMTok: "1",
    outputPerMTok: "5",
    effectiveFrom: new Date("2026-01-01T00:00:00Z"),
  });

  const auth = createAuth(db, { secret: "test-secret-with-32-characters!!" });
  providerFetch = vi.fn(async () => Response.json(anthropicFixture));
  app = createApp({
    db,
    auth,
    connections: { masterKey: MASTER_KEY, fetchFn: providerFetch as unknown as typeof fetch },
  });

  const signUp = async (email: string) => {
    const res = await app.request(
      "/api/auth/sign-up/email",
      json({ name: email, email, password: "very-strong-password-123" }),
    );
    return res.headers.get("set-cookie")!.split(";")[0]!;
  };
  cookieA = await signUp("duda@kostlens.test");
  cookieB = await signUp("edu@kostlens.test");

  const orgRes = await app.request(
    "/api/auth/organization/create",
    json({ name: "duda-co", slug: "duda-co" }, cookieA),
  );
  const orgBody = (await orgRes.json()) as { id?: string; organization?: { id: string } };
  const organizationId = orgBody.id ?? orgBody.organization!.id;
  /**
   * The test organization is born on Pro.
   *
   * The dashboard only reads inside the plan's window, and the free plan sees seven
   * days. The import block below needs two distinct days in the same month to prove
   * it groups by day, which does not fit in seven days early in a month. The limits
   * themselves have their own isolated test.
   */
  await db.insert(orgPlans).values({ organizationId, plan: "pro" });
  const projRes = await app.request("/v1/projects", json({ name: "app", organizationId }, cookieA));
  projectId = ((await projRes.json()) as { project: { id: string } }).project.id;
  projectRow = await projectUuid(db, projectId);
});

describe("provider connections", () => {
  it("creates a connection and never echoes the key", async () => {
    const res = await app.request(
      `/v1/projects/${projectId}/connections`,
      json({ provider: "anthropic", adminKey: "sk-ant-admin-secret-9876", label: "prod" }, cookieA),
    );
    expect(res.status).toBe(201);
    const text = JSON.stringify(await res.json());
    expect(text).not.toContain("sk-ant-admin-secret");
    expect(text).toContain("...9876");
    connectionId = (JSON.parse(text) as { connection: { id: string } }).connection.id;
  });

  /**
   * The key used to be accepted on its LENGTH. A wrong or revoked one was
   * saved, sat in the list looking exactly like a working connection, and only
   * failed hours later inside a job whose error nobody reads.
   */
  it("refuses a key the provider rejects, and saves nothing", async () => {
    providerFetch.mockResolvedValueOnce(new Response("no", { status: 401 }));
    const res = await app.request(
      `/v1/projects/${projectId}/connections`,
      json({ provider: "openai", adminKey: "sk-admin-wrong-one", label: "rejeitada" }, cookieA),
    );

    expect(res.status).toBe(422);
    expect((await res.json()) as { detail: string }).toMatchObject({
      detail: expect.stringContaining("rejected"),
    });
    expect(
      await db.select().from(providerConnections).where(eq(providerConnections.label, "rejeitada")),
    ).toHaveLength(0);
  });

  it("SAVES when the provider is merely down, because that says nothing about the key", async () => {
    // A 500, a timeout or a rate limit is the provider's afternoon, not the
    // credential. Refusing a good key because someone else is having an outage
    // is its own kind of wrong, and the scheduled sync retries anyway.
    providerFetch.mockResolvedValueOnce(new Response("boom", { status: 500 }));
    const res = await app.request(
      `/v1/projects/${projectId}/connections`,
      json({ provider: "openai", adminKey: "sk-admin-fine-one", label: "guardada" }, cookieA),
    );

    expect(res.status).toBe(201);
    expect(
      await db.select().from(providerConnections).where(eq(providerConnections.label, "guardada")),
    ).toHaveLength(1);
  });

  /**
   * The most ordinary thing a person does here used to double their money.
   *
   * Measured against the live database on 07/08/2026: the imported rows survive
   * a disconnect on purpose, the reconcile screen sums them by provider without
   * checking the connection still exists, and the primary key starts at the
   * connection. So reconnecting after a revoked key imported the same days
   * again under a new id and the provider's column went from $0.00039030 to
   * $0.00078060, on the one screen whose whole job is to be trusted against an
   * invoice.
   */
  it("does not double the provider's number when a connection is replaced", async () => {
    await db.insert(modelPrices).values({
      provider: "openai",
      model: "gpt-4o-mini",
      inputPerMTok: "0.15",
      outputPerMTok: "0.60",
      effectiveFrom: new Date("2026-01-01T00:00:00Z"),
    });
    // The same day the replacement connection is about to import again. That
    // overlap is the whole scenario: the old rows are still there and the new
    // sync writes the same days under a new id.
    const openaiUsage = {
      data: [
        {
          start_time: Date.parse("2026-07-14T00:00:00Z") / 1000,
          results: [{ model: "gpt-4o-mini", input_tokens: 62, output_tokens: 635 }],
        },
      ],
      has_more: false,
    };

    const [gone] = await db
      .insert(providerConnections)
      .values({
        projectId: projectRow,
        provider: "openai",
        encryptedKey: encryptSecret("sk-admin-old", MASTER_KEY),
        label: "a que sera removida",
      })
      .returning({ id: providerConnections.id });

    await db.insert(importedUsageDaily).values({
      connectionId: gone!.id,
      projectId: projectRow,
      day: "2026-07-14",
      provider: "openai",
      model: "gpt-4o-mini",
      inputTokens: 62,
      outputTokens: 635,
      cachedTokens: 0,
      costUsd: "0.00039030",
      billedUsd: "0.00039030",
    });

    // The key was revoked, so the connection goes and the history stays. That
    // is deliberate: nobody should lose months of provider-side history to a
    // rotated credential.
    await db.delete(providerConnections).where(eq(providerConnections.id, gone!.id));

    providerFetch.mockResolvedValueOnce(Response.json(openaiUsage)); // verifyAdminKey
    const created = await app.request(
      `/v1/projects/${projectId}/connections`,
      json({ provider: "openai", adminKey: "sk-admin-brand-new", label: "a nova" }, cookieA),
    );
    expect(created.status).toBe(201);
    const newId = ((await created.json()) as { connection: { id: string } }).connection.id;

    // The import that actually causes the doubling. Two calls: the usage
    // endpoint, then the costs endpoint, which this key is not going to answer.
    providerFetch.mockResolvedValueOnce(Response.json(openaiUsage));
    providerFetch.mockResolvedValueOnce(new Response("no costs", { status: 403 }));
    const synced = await app.request(
      `/v1/projects/${projectId}/connections/${newId}/sync`,
      json({}, cookieA),
    );
    expect(synced.status).toBe(200);

    const rows = await db
      .select()
      .from(importedUsageDaily)
      .where(eq(importedUsageDaily.day, "2026-07-14"));
    // ONE row, not two. Two rows means the provider's column on the reconcile
    // screen reads $0.00078060 for $0.00039030 of real spend.
    expect(rows).toHaveLength(1);
    expect(Number(rows[0]!.costUsd)).toBeCloseTo(0.0003903, 8);
    expect(rows[0]!.inputTokens).toBe(62);

    // Everything in this file shares one database, and the blocks below sum
    // whole months. Leaving these rows behind breaks a test that has nothing
    // to do with this one, with a message that points nowhere near here.
    await db.delete(importedUsageDaily).where(eq(importedUsageDaily.day, "2026-07-14"));
    await db.delete(providerConnections).where(eq(providerConnections.id, newId));
    await db.delete(modelPrices).where(eq(modelPrices.model, "gpt-4o-mini"));
  });

  it("leaves a LIVE second connection to the same provider alone", async () => {
    // Two organizations under one project is a real setup and their usage
    // genuinely adds up. Only the history of a connection that no longer exists
    // gets adopted.
    const [live] = await db
      .insert(providerConnections)
      .values({
        projectId: projectRow,
        provider: "anthropic",
        encryptedKey: encryptSecret("sk-ant-admin-live", MASTER_KEY),
        label: "org que continua",
      })
      .returning({ id: providerConnections.id });

    await db.insert(importedUsageDaily).values({
      connectionId: live!.id,
      projectId: projectRow,
      day: "2026-07-20",
      provider: "anthropic",
      model: "claude-sonnet-5",
      inputTokens: 100,
      outputTokens: 200,
      cachedTokens: 0,
      costUsd: "1.00000000",
    });

    const res = await app.request(
      `/v1/projects/${projectId}/connections`,
      json({ provider: "anthropic", adminKey: "sk-ant-admin-two", label: "segunda org" }, cookieA),
    );
    expect(res.status).toBe(201);

    const [row] = await db
      .select()
      .from(importedUsageDaily)
      .where(eq(importedUsageDaily.day, "2026-07-20"));
    expect(row!.connectionId).toBe(live!.id);

    // Same reason as above: this file shares one database across every block.
    await db.delete(importedUsageDaily).where(eq(importedUsageDaily.day, "2026-07-20"));
    await db.delete(providerConnections).where(eq(providerConnections.id, live!.id));
    await db.delete(providerConnections).where(eq(providerConnections.label, "segunda org"));
  });

  it("lists without any key material", async () => {
    const res = await app.request(`/v1/projects/${projectId}/connections`, {
      headers: { cookie: cookieA },
    });
    const text = JSON.stringify(await res.json());
    expect(text).not.toContain("encryptedKey");
    expect(text).not.toContain("v1:");
  });

  it("syncs: pulls provider usage, prices it and stores day×model rows", async () => {
    const res = await app.request(
      `/v1/projects/${projectId}/connections/${connectionId}/sync`,
      json({}, cookieA),
    );
    expect(res.status).toBe(200);
    // `billedUnavailable` is false, not absent: this provider has no cost
    // report at all, which is a different answer from having one we could not
    // read. The manual sync surfaces the difference so somebody pressing the
    // button learns why the billed column stayed empty.
    expect(await res.json()).toEqual({ rows: 1, priceUnknown: 0, billedUnavailable: false });

    const rows = await db.select().from(importedUsageDaily);
    expect(rows).toHaveLength(1);
    // 1M×$1 + 100k×$5 = 1.00 + 0.50
    expect(Number(rows[0]!.costUsd)).toBeCloseTo(1.5, 8);
  });

  it("says WHY the sync failed, with a status Cloudflare passes through", async () => {
    // A 502 from the origin becomes a Cloudflare page, and the customer reads "error
    // code: 502" instead of "your key was rejected". It has to be a 4xx with the reason.
    providerFetch.mockResolvedValueOnce(new Response("nope", { status: 401 }));
    const res = await app.request(
      `/v1/projects/${projectId}/connections/${connectionId}/sync`,
      json({}, cookieA),
    );
    expect(res.status).toBe(422);
    const body = (await res.json()) as { error: string; detail: string };
    expect(body.error).toBe("sync_failed");
    expect(body.detail).toMatch(/HTTP 401/);
    expect(body.detail).toMatch(/admin key was rejected/);
    // and the secret must not travel along with the explanation
    expect(JSON.stringify(body)).not.toContain("sk-ant-admin-secret");
  });

  it("is invisible to non-members (404) and validates payloads", async () => {
    const idor = await app.request(`/v1/projects/${projectId}/connections`, {
      headers: { cookie: cookieB },
    });
    expect(idor.status).toBe(404);

    const bad = await app.request(
      `/v1/projects/${projectId}/connections`,
      json({ provider: "aws", adminKey: "curta" }, cookieA),
    );
    expect(bad.status).toBe(400);
  });

  it("returns 503 when the master key is not configured", async () => {
    const auth2 = createAuth(db, { secret: "test-secret-with-32-characters!!" });
    const app2 = createApp({ db, auth: auth2 }); // no connections config
    const res = await app2.request(
      `/v1/projects/${projectId}/connections`,
      json({ provider: "openai", adminKey: "sk-admin-valida-123" }, cookieA),
    );
    expect(res.status).toBe(503);
  });

  it("deletes a connection", async () => {
    const res = await app.request(
      `/v1/projects/${projectId}/connections/${connectionId}`,
      { method: "DELETE", headers: { cookie: cookieA } },
    );
    expect(res.status).toBe(200);
  });
});

describe("GET /v1/projects/:id/imported", () => {
  const conn = "11111111-1111-4111-8111-111111111111";
  /**
   * The 10th and 11th of the CURRENT month, not a hand-written date.
   *
   * A fixed date ages by itself now that reading respects the plan's window: it would
   * become a test that breaks on a day when nobody touched anything. These two days
   * always exist, always in the same month, and are never more than thirty days
   * apart, inside Pro's ninety on any run.
   */
  const MONTH = new Date().toISOString().slice(0, 7);

  beforeAll(async () => {
    // Two people on the same model, plus one org-level row (no person) -
    // exactly the shape a seat tool and a provider cost API produce.
    await db.insert(importedUsageDaily).values([
      {
        connectionId: conn,
        projectId: projectRow,
        day: `${MONTH}-10`,
        provider: "anthropic",
        model: "claude-sonnet-5",
        endUserId: "joao@company.com",
        inputTokens: 1000,
        outputTokens: 100,
        cachedTokens: 0,
        costUsd: "3.00000000",
        priceUnknown: false,
      },
      {
        connectionId: conn,
        projectId: projectRow,
        day: `${MONTH}-10`,
        provider: "anthropic",
        model: "claude-sonnet-5",
        endUserId: "maria@company.com",
        inputTokens: 2000,
        outputTokens: 200,
        cachedTokens: 0,
        costUsd: "7.00000000",
        priceUnknown: false,
      },
      {
        connectionId: conn,
        projectId: projectRow,
        day: `${MONTH}-11`,
        provider: "openai",
        model: "gpt-5.4",
        endUserId: "",
        inputTokens: 500,
        outputTokens: 50,
        cachedTokens: 0,
        costUsd: "2.00000000",
        priceUnknown: false,
      },
    ]);
  });

  it("reports imported spend by day, by model and by person", async () => {
    const res = await app.request(`/v1/projects/${projectId}/imported?month=${MONTH}`, {
      headers: { cookie: cookieA },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      totalUsd: number;
      byDay: { day: string; costUsd: number }[];
      byModel: { model: string; costUsd: number }[];
      byPerson: { endUserId: string; costUsd: number }[];
    };

    expect(body.totalUsd).toBe(12);
    expect(body.byDay).toHaveLength(2);
    expect(body.byModel[0]).toMatchObject({ model: "claude-sonnet-5", costUsd: 10 });

    // The org-level row has no person and must not show up as a "" user.
    expect(body.byPerson).toEqual([
      { endUserId: "maria@company.com", costUsd: 7 },
      { endUserId: "joao@company.com", costUsd: 3 },
    ]);
  });

  it("is empty for a month with no imports", async () => {
    const res = await app.request(`/v1/projects/${projectId}/imported?month=2026-01`, {
      headers: { cookie: cookieA },
    });
    const body = (await res.json()) as { totalUsd: number; byPerson: unknown[] };
    expect(body.totalUsd).toBe(0);
    expect(body.byPerson).toEqual([]);
  });

  it("404s for someone outside the project (never 403)", async () => {
    const res = await app.request(`/v1/projects/${projectId}/imported`, {
      headers: { cookie: cookieB },
    });
    expect(res.status).toBe(404);
  });

  it("rejects a malformed month", async () => {
    const res = await app.request(`/v1/projects/${projectId}/imported?month=julho`, {
      headers: { cookie: cookieA },
    });
    expect(res.status).toBe(400);
  });
});

describe("GitHub connection needs the organization", () => {
  it("persists externalAccountId so the sync can build the URL", async () => {
    const res = await app.request(
      `/v1/projects/${projectId}/connections`,
      json({ provider: "github", adminKey: "ghp_token_valid_123", externalAccountId: "acme-corp" }, cookieA),
    );
    expect(res.status).toBe(201);
    const [row] = await db
      .select({ ext: providerConnections.externalAccountId })
      .from(providerConnections)
      .where(eq(providerConnections.provider, "github"));
    expect(row!.ext).toBe("acme-corp");
  });

  it("refuses a github connection without the org, at creation not at sync", async () => {
    // Saved empty it would look fine in the list and only break hours later,
    // inside a job whose error the customer never sees.
    const res = await app.request(
      `/v1/projects/${projectId}/connections`,
      json({ provider: "github", adminKey: "ghp_token_valid_123" }, cookieA),
    );
    expect(res.status).toBe(400);
    expect((await res.json()) as unknown).toEqual({ error: "missing_organization" });
  });

  it("does not demand an org from the providers that have no use for one", async () => {
    const res = await app.request(
      `/v1/projects/${projectId}/connections`,
      json({ provider: "cursor", adminKey: "key_admin_cursor_123" }, cookieA),
    );
    expect(res.status).toBe(201);
  });
});

describe("POST /v1/projects/:id/import", () => {
  const csv = [
    "date,model,user_email,input_tokens,output_tokens",
    "2026-06-10,claude-haiku-4-5,ana@company.com,1000000,100000",
    "2026-06-10,claude-haiku-4-5,ana@company.com,1000000,100000",
    "2026-06-11,claude-haiku-4-5,bruno@company.com,1000000,100000",
  ].join("\n");

  it("shows the mapping before writing (dryRun writes nothing)", async () => {
    const res = await app.request(
      `/v1/projects/${projectId}/import`,
      json({ csv, provider: "anthropic", dryRun: true }, cookieA),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { mapping: Record<string, string>; groups: number; totalUsd: number; rowsRead: number };
    expect(body.mapping).toMatchObject({ day: "date", model: "model", endUser: "user_email" });
    expect(body.rowsRead).toBe(3);
    expect(body.groups).toBe(2); // ana's two rows collapse into a single group
    // 2M input × $1 + 200k output × $5 = 2.00 + 1.00, plus another 1.00 + 0.50
    expect(body.totalUsd).toBeCloseTo(4.5, 2);

    const rows = await db.select().from(eventsTable);
    expect(rows.filter((r) => r.model === "claude-haiku-4-5")).toHaveLength(0);
  });

  it("writes, prices from the catalog and needs no ingest key", async () => {
    const res = await app.request(
      `/v1/projects/${projectId}/import`,
      json({ csv, provider: "anthropic" }, cookieA),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { inserted: number; totalUsd: number; priceUnknown: number };
    expect(body.inserted).toBe(2);
    expect(body.priceUnknown).toBe(0);
    expect(body.totalUsd).toBeCloseTo(4.5, 2);

    const rows = await db.select().from(eventsTable);
    const imported = rows.filter((r) => r.model === "claude-haiku-4-5");
    expect(imported).toHaveLength(2);
    // an event with no API key: an import is done by a person, not by a service
    expect(imported[0]!.apiKeyId).toBeNull();
    expect(imported.some((r) => r.endUserId === "ana@company.com")).toBe(true);
  });

  it("re-importing the same file never doubles the bill", async () => {
    const res = await app.request(
      `/v1/projects/${projectId}/import`,
      json({ csv, provider: "anthropic" }, cookieA),
    );
    const body = (await res.json()) as { inserted: number; duplicates: number };
    expect(body.inserted).toBe(0);
    expect(body.duplicates).toBe(2);

    const rows = await db.select().from(eventsTable);
    expect(rows.filter((r) => r.model === "claude-haiku-4-5")).toHaveLength(2);
  });

  it("uses the vendor's own amount when the file carries cost (resellers have margin)", async () => {
    const withCost = "date,model,member,cost\n2026-06-12,windsurf-pro,carla@company.com,$42.00";
    const res = await app.request(
      `/v1/projects/${projectId}/import`,
      json({ csv: withCost, provider: "other" }, cookieA),
    );
    const body = (await res.json()) as { totalUsd: number; priceUnknown: number };
    // the catalog does not know "windsurf-pro" and the spend is still not lost
    expect(body.totalUsd).toBeCloseTo(42, 2);
    expect(body.priceUnknown).toBe(0);
  });

  it("says WHICH column is missing, listing the ones the file has", async () => {
    const res = await app.request(
      `/v1/projects/${projectId}/import`,
      json({ csv: "Modelo;Quantia\nx;1", provider: "other" }, cookieA),
    );
    expect(res.status).toBe(422);
    const body = (await res.json()) as { error: string; detail: string };
    expect(body.error).toBe("unreadable_file");
    expect(body.detail).toMatch(/Modelo, Quantia/);
  });

  it("is invisible outside the project (404, never 403)", async () => {
    const res = await app.request(
      `/v1/projects/${projectId}/import`,
      json({ csv, provider: "anthropic" }, cookieB),
    );
    expect(res.status).toBe(404);
  });

  it("rejects a body with no csv", async () => {
    const res = await app.request(`/v1/projects/${projectId}/import`, json({ provider: "openai" }, cookieA));
    expect(res.status).toBe(400);
  });
});

describe("label is mandatory", () => {
  it("refuses to create an unnamed key, whitespace included", async () => {
    // The field used to be optional and the screen filled with "unnamed". The bill
    // only arrives on the day of a REVOKE: with no name the choice becomes a guess,
    // and the wrong guess brings down the service that was still using the other key,
    // usually during a leak, which is the worst possible time to get it wrong.
    for (const body of [{}, { label: "" }, { label: "   " }]) {
      const res = await app.request(`/v1/projects/${projectId}/keys`, json(body, cookieA));
      expect(res.status).toBe(400);
      expect((await res.json()) as { error: string }).toMatchObject({ error: "label_required" });
    }
  });

  it("stores the name without surrounding whitespace", async () => {
    const res = await app.request(
      `/v1/projects/${projectId}/keys`,
      json({ label: "  claude-code  " }, cookieA),
    );
    expect(res.status).toBe(201);
    const { key } = (await res.json()) as { key: { label: string } };
    expect(key.label).toBe("claude-code");
  });
});

describe("a label that looks like a credential", () => {
  it("rejects a key pasted into the label field", async () => {
    // It really happened, on a screen full of key fields. The label is stored in
    // PLAIN TEXT and appears in lists: a secret there is exposed and its owner never
    // finds out.
    for (const label of [
      "sk-ant-admin-01234567890123456789",
      // Synthetic on purpose, like the three around it. The value here used to be
      // random-looking, which is the one shape a fixture must never have: nobody
      // reading it could tell it from a real credential, and this repository has
      // already had a real one of exactly this prefix slip past a secret sweep.
      "AQ.0123456789abcdefghijklmnopqrstuvwxyz0123456789ab",
      "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      "kl_live_0123456789abcdef0123456789abcdef",
    ]) {
      const res = await app.request(`/v1/projects/${projectId}/keys`, json({ label }, cookieA));
      expect(res.status).toBe(400);
      expect((await res.json()) as { error: string }).toMatchObject({
        error: "label_looks_like_a_secret",
      });
    }
  });

  it("does not get in the way of a normal label, or a genuinely long name", async () => {
    for (const label of [
      "production",
      "payments team key",
      "staging-checkout-api-billing-service",
      "sk-team", // too short to be a key
    ]) {
      const res = await app.request(`/v1/projects/${projectId}/keys`, json({ label }, cookieA));
      expect(res.status).toBe(201);
    }
  });

  it("applies to the connection form too, where the risk is higher", async () => {
    const res = await app.request(
      `/v1/projects/${projectId}/connections`,
      json(
        { provider: "openai", adminKey: "sk-admin-valid-for-the-test", label: "sk-ant-admin-01234567890123456789" },
        cookieA,
      ),
    );
    expect(res.status).toBe(400);
    expect((await res.json()) as { error: string }).toMatchObject({
      error: "label_looks_like_a_secret",
    });
  });
});

/**
 * The gap between our number and the provider's, which is the question a buyer
 * asks in the first minute and the one a cost tool is judged on.
 */
describe("GET /v1/projects/:id/reconcile", () => {
  const MONTH = PREVIOUS_MONTH.toISOString().slice(0, 7);
  const DAY = `${MONTH}-14`;

  beforeAll(async () => {
    // What the SDK saw. Deliberately NOT equal to the $1.50 the connection
    // imported for the same day and provider: a reconcile that only ever runs
    // on identical numbers proves nothing.
    await db.insert(usageDaily).values({
      projectId: projectRow,
      day: DAY,
      provider: "anthropic",
      model: "claude-haiku-4-5",
      feature: "",
      events: 10,
      errors: 0,
      inputTokens: 1_000_000,
      outputTokens: 90_000,
      cachedTokens: 0,
      costUsd: "1.45000000",
      unpricedEvents: 0,
    });
  });

  it("reports both totals, the gap, and what it could rule out", async () => {
    const res = await app.request(`/v1/projects/${projectId}/reconcile?month=${MONTH}`, {
      headers: { cookie: cookieA },
    });
    expect(res.status).toBe(200);

    const body = (await res.json()) as { providers: Record<string, number | string | null>[] };
    const anthropic = body.providers.find((p) => p.provider === "anthropic")!;

    expect(anthropic).toMatchObject({
      trackedUsd: 1.45,
      reportedUsd: 1.5,
      // We are BELOW them, and the sign has to survive: a gap in the other
      // direction means something completely different to whoever reads it.
      deltaUsd: -0.05,
      // Of the provider's number, which is the one nearer the invoice.
      deltaPct: -3.33,
      // The facts the screen turns into "checked, and ruled out".
      unpricedEvents: 0,
      daysTracked: 1,
      daysReported: 1,
      events: 10,
    });
    // Null here, and correctly so: an earlier test in this file deletes the
    // connection, and deleting one KEEPS the history it imported. The screen
    // says "no live connection" rather than "never synced", because the number
    // is real and simply has nobody left to refresh it.
    expect(anthropic.lastSyncedAt).toBeNull();
  });

  it("says nothing when only ONE side exists, because that is not a gap", async () => {
    // openai has SDK spend here and no connection, so there is nothing to
    // reconcile against. An empty card asking to be explained is worse than
    // no card.
    await db.insert(usageDaily).values({
      projectId: projectRow,
      day: DAY,
      provider: "openai",
      model: "gpt-4o-mini",
      feature: "",
      events: 3,
      errors: 0,
      inputTokens: 100,
      outputTokens: 100,
      cachedTokens: 0,
      costUsd: "0.00050000",
      unpricedEvents: 0,
    });

    const res = await app.request(`/v1/projects/${projectId}/reconcile?month=${MONTH}`, {
      headers: { cookie: cookieA },
    });
    const body = (await res.json()) as { providers: { provider: string }[] };
    expect(body.providers.map((p) => p.provider)).toEqual(["anthropic"]);
  });

  it("is invisible to non-members", async () => {
    const res = await app.request(`/v1/projects/${projectId}/reconcile?month=${MONTH}`, {
      headers: { cookie: cookieB },
    });
    expect(res.status).toBe(404);
  });
});

/**
 * Claude Code is billed by Anthropic and labelled two different ways on
 * purpose, and the reconcile has to know that or it invents a gap.
 */
describe("reconcile folds Claude Code into Anthropic", () => {
  const MONTH2 = PREVIOUS_MONTH.toISOString().slice(0, 7);

  it("counts the seat report on the provider side, since telemetry lands under anthropic", async () => {
    // Telemetry normalises claude_code.* metrics to "anthropic" (otlp.ts), so
    // our tracked bucket already holds both. The connector keeps the two
    // reports apart, so without folding, their side is short by the Claude
    // Code half and the card shows a gap that is not real.
    // imported_usage_daily always belongs to a connection: the column is NOT
    // NULL, which is also why a CSV import lands in `events` and not here.
    const [seatConn] = await db
      .insert(providerConnections)
      .values({
        projectId: projectRow,
        provider: "claude_code",
        encryptedKey: "v1:irrelevant-for-this-test",
        label: "seats",
      })
      .returning({ id: providerConnections.id });

    await db.insert(importedUsageDaily).values({
      projectId: projectRow,
      connectionId: seatConn!.id,
      day: `${MONTH2}-14`,
      provider: "claude_code",
      model: "claude-haiku-4-5",
      endUserId: "dev@kostlens.test",
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      costUsd: "0.40000000",
      priceUnknown: false,
    });

    const res = await app.request(`/v1/projects/${projectId}/reconcile?month=${MONTH2}`, {
      headers: { cookie: cookieA },
    });
    const body = (await res.json()) as { providers: { provider: string; reportedUsd: number }[] };

    // 1.50 from the Anthropic API report + 0.40 from the Claude Code one.
    expect(body.providers.find((p) => p.provider === "anthropic")!.reportedUsd).toBe(1.9);
    // And never as a row of its own: nothing is tracked under that label, so a
    // claude_code line would be one side of a comparison talking to itself.
    expect(body.providers.some((p) => p.provider === "claude_code")).toBe(false);
  });
});

/**
 * One delta answers "is today right". A row of closed months answers "is this
 * drifting", which is the question somebody closing the books actually has.
 */
describe("GET /v1/projects/:id/reconcile/history", () => {
  it("returns closed months only, and never the one still moving", async () => {
    const res = await app.request(`/v1/projects/${projectId}/reconcile/history`, {
      headers: { cookie: cookieA },
    });
    expect(res.status).toBe(200);

    const body = (await res.json()) as { months: { month: string; deltaUsd: number }[] };
    const thisMonth = new Date().toISOString().slice(0, 7);

    // The previous month was seeded with 1.45 tracked against 1.90 reported
    // (1.50 from the API report plus 0.40 from the Claude Code one).
    expect(body.months).toHaveLength(1);
    expect(body.months[0]).toMatchObject({
      month: PREVIOUS_MONTH.toISOString().slice(0, 7),
      provider: "anthropic",
      trackedUsd: 1.45,
      reportedUsd: 1.9,
      deltaUsd: -0.45,
    });
    // A month that has not ended is not a closed comparison: both sides are
    // still arriving, so its gap would change by itself every hour.
    expect(body.months.some((m) => m.month === thisMonth)).toBe(false);
  });

  it("is invisible to non-members", async () => {
    const res = await app.request(`/v1/projects/${projectId}/reconcile/history`, {
      headers: { cookie: cookieB },
    });
    expect(res.status).toBe(404);
  });
});

/**
 * Signing off a month, and being told when the figure you signed has moved.
 *
 * This product reprices history on purpose, which is a promise on the docs
 * page. That promise and "finance booked this number" pull against each other,
 * and the close is what lets both be true.
 */
describe("POST /v1/projects/:id/reconcile/close", () => {
  const MONTH3 = PREVIOUS_MONTH.toISOString().slice(0, 7);

  it("records what the month read, and who signed it", async () => {
    const res = await app.request(
      `/v1/projects/${projectId}/reconcile/close`,
      json({ month: MONTH3 }, cookieA),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ month: MONTH3, closed: 1 });

    const hist = await app.request(`/v1/projects/${projectId}/reconcile/history`, {
      headers: { cookie: cookieA },
    });
    const body = (await hist.json()) as {
      months: { closed: { trackedUsd: number; closedBy: string; movedSinceUsd: number } | null }[];
    };
    expect(body.months[0]!.closed).toMatchObject({
      trackedUsd: 1.45,
      closedBy: "duda@kostlens.test",
      // Nothing has changed since the signature, which is the quiet case.
      movedSinceUsd: 0,
    });
  });

  it("says how far the figure moved after it was signed off", async () => {
    // A retroactive reprice: exactly what the backfill does when the catalog
    // corrects a rate. The signed figure stays 1.45 and today reads 1.95.
    await db
      .update(usageDaily)
      .set({ costUsd: "1.95000000" })
      .where(eq(usageDaily.provider, "anthropic"));

    const hist = await app.request(`/v1/projects/${projectId}/reconcile/history`, {
      headers: { cookie: cookieA },
    });
    const body = (await hist.json()) as {
      months: { trackedUsd: number; closed: { trackedUsd: number; movedSinceUsd: number } | null }[];
    };
    expect(body.months[0]!.trackedUsd).toBe(1.95);
    // The signature is NOT overwritten by the reprice: that is the whole point.
    expect(body.months[0]!.closed).toMatchObject({ trackedUsd: 1.45, movedSinceUsd: 0.5 });
  });

  it("refuses a month that has not ended, because its figures still move", async () => {
    const res = await app.request(
      `/v1/projects/${projectId}/reconcile/close`,
      json({ month: new Date().toISOString().slice(0, 7) }, cookieA),
    );
    expect(res.status).toBe(400);
    expect((await res.json()) as { error: string }).toMatchObject({ error: "month_not_closed" });
  });

  it("lets a month be re-signed after a correction, keeping the newest signature", async () => {
    // Re-closing is the normal accounting motion after a reprice, and refusing
    // would leave the person holding a stale figure with no way forward. Who
    // closed it and when lives in the activity log.
    const res = await app.request(
      `/v1/projects/${projectId}/reconcile/close`,
      json({ month: MONTH3 }, cookieA),
    );
    expect(res.status).toBe(200);

    const hist = await app.request(`/v1/projects/${projectId}/reconcile/history`, {
      headers: { cookie: cookieA },
    });
    const body = (await hist.json()) as {
      months: { closed: { trackedUsd: number; movedSinceUsd: number } | null }[];
    };
    expect(body.months[0]!.closed).toMatchObject({ trackedUsd: 1.95, movedSinceUsd: 0 });
  });
});
