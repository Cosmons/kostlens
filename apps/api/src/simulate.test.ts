import { beforeAll, describe, expect, it } from "vitest";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { modelPrices, orgPlans, schema, usageDaily, type Db } from "@kostlens/db";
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

interface SimResponse {
  rows: {
    provider: string;
    model: string;
    events: number;
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
    costUsd: number;
    alternatives: { provider: string; model: string; simUsd: number }[];
  }[];
}

/** Shared with the focus block, which seeds rates of its own. */
let orgA: string;
const past = new Date("2026-01-01T00:00:00Z");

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

/**
 * Every test organization is born on PRO.
 *
 * The free plan is ONE project and ONE person (see PLANS), and almost every test here
 * needs two projects or a second member to exercise what it actually cares about:
 * duplicate names, pagination, roles. Leaving them on Free would make each of those
 * fail with a 402 for a reason that is not their subject.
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

  cookieA = await signUp("alice@simulate.test");
  cookieB = await signUp("bob@simulate.test");
  orgA = await createOrg(cookieA, "sim-co");
  await createOrg(cookieB, "sim-b-co");

  const res = await app.request(
    "/v1/projects",
    json({ name: "sim-app", organizationId: orgA }, cookieA),
  );
  expect(res.status).toBe(201);
  projectId = ((await res.json()) as { project: { id: string } }).project.id;
  projectRow = await projectUuid(db, projectId);

  // One month on a DATED Sonnet id: 1M input (0.5M cached), 200k output.
  await db.insert(usageDaily).values({
    projectId: projectRow,
    day: "2026-07-01",
    provider: "anthropic",
    model: "claude-sonnet-5-20250929",
    feature: "",
    events: 1000,
    errors: 0,
    inputTokens: 1_000_000,
    outputTokens: 200_000,
    cachedTokens: 500_000,
    costUsd: "3.00000000",
  });

  await db.insert(modelPrices).values([
    // The model itself, reachable only via alias. It must NOT be an alternative.
    {
      provider: "anthropic",
      model: "claude-sonnet-5",
      inputPerMTok: "2",
      outputPerMTok: "10",
      effectiveFrom: past,
    },
    // Cheap candidate with a cache discount.
    {
      provider: "google",
      model: "gemini-sim-flash",
      inputPerMTok: "1",
      outputPerMTok: "4",
      cachedInputPerMTok: "0.1",
      effectiveFrom: past,
    },
    // Superseded price for the same candidate. The newest row must win.
    {
      provider: "google",
      model: "gemini-sim-flash",
      inputPerMTok: "99",
      outputPerMTok: "99",
      effectiveFrom: new Date("2025-01-01T00:00:00Z"),
    },
    // Expensive candidate without a cache rate (falls back to input rate).
    {
      provider: "openai",
      model: "gpt-sim-pro",
      inputPerMTok: "10",
      outputPerMTok: "40",
      effectiveFrom: past,
    },
    // Expired price. Must be ignored entirely.
    {
      provider: "openai",
      model: "gpt-sim-old",
      inputPerMTok: "0.01",
      outputPerMTok: "0.01",
      effectiveFrom: past,
      effectiveTo: new Date("2026-02-01T00:00:00Z"),
    },
  ]);
});

describe("repricing simulator", () => {
  it("prices the period's real tokens on every current catalog model", async () => {
    const res = await app.request(`/v1/projects/${projectId}/simulate`, {
      headers: { cookie: cookieA },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as SimResponse;

    expect(body.rows).toHaveLength(1);
    const row = body.rows[0]!;
    expect(row.model).toBe("claude-sonnet-5-20250929");
    expect(row.costUsd).toBe(3);
    expect(row.cachedTokens).toBe(500_000);

    // Sorted cheapest first; self (via alias) and expired prices excluded.
    expect(row.alternatives.map((a) => a.model)).toEqual(["gemini-sim-flash", "gpt-sim-pro"]);

    // The month ran on Sonnet 5, whose tokenizer cuts the same text into ~1.3x
    // the tokens of the candidates below. So the input is rescaled by 1/1.3
    // before being priced: 1M Sonnet input tokens are the same TEXT as ~769k
    // Gemini tokens, and it is the text the person would have sent either way.
    // Output is untouched - its length comes from the answer, not the prompt.
    //
    // Without this the switch always looked ~30% cheaper than it is, on the
    // one screen whose entire job is to advise a switch.
    const scale = 1 / 1.3;
    const input = Math.round(1_000_000 * scale);
    const cached = Math.round(500_000 * scale);
    const fresh = input - cached;

    // flash: fresh×$1 + cached×$0.1 + 0.2M×$4
    expect(row.alternatives[0]!.simUsd).toBeCloseTo(
      (fresh * 1 + cached * 0.1 + 200_000 * 4) / 1e6,
      8,
    );
    // pro (no cache rate → input rate): input×$10 + 0.2M×$40
    expect(row.alternatives[1]!.simUsd).toBeCloseTo((input * 10 + 200_000 * 40) / 1e6, 8);
  });

  it("respects the from/to period filter", async () => {
    const res = await app.request(
      `/v1/projects/${projectId}/simulate?from=2026-07-02&to=2026-07-31`,
      { headers: { cookie: cookieA } },
    );
    const body = (await res.json()) as SimResponse;
    expect(body.rows).toHaveLength(0);
  });

  it("hides the project from non-members as 404", async () => {
    const res = await app.request(`/v1/projects/${projectId}/simulate`, {
      headers: { cookie: cookieB },
    });
    expect(res.status).toBe(404);
  });

  /**
   * Own project, own rates: prices scoped to a project are invisible to every
   * other one, so the models below cannot disturb the exact-list assertions
   * above no matter what order the tests run in.
   */
  describe("focus and the whole catalog", () => {
    let focusId: string;

    beforeAll(async () => {
      const created = await app.request(
        "/v1/projects",
        json({ name: "sim-focus", organizationId: orgA }, cookieA),
      );
      focusId = ((await created.json()) as { project: { id: string } }).project.id;
      const focusRow = await projectUuid(db, focusId);

      // Two models used, so "which row carries the alternatives" is a real
      // question. The $20 one is the bigger spender, so it is the default.
      await db.insert(usageDaily).values([
        {
          projectId: focusRow,
          day: "2026-07-01",
          provider: "anthropic",
          model: "focus-big",
          feature: "",
          events: 10,
          errors: 0,
          inputTokens: 1_000_000,
          outputTokens: 0,
          cachedTokens: 0,
          costUsd: "20.00000000",
        },
        {
          projectId: focusRow,
          day: "2026-07-01",
          provider: "openai",
          model: "focus-small",
          feature: "",
          events: 5,
          errors: 0,
          inputTokens: 500_000,
          outputTokens: 0,
          cachedTokens: 0,
          costUsd: "1.00000000",
        },
      ]);

      await db.insert(modelPrices).values(
        Array.from({ length: 40 }, (_, i) => ({
          projectId: focusRow,
          provider: "bench",
          model: `bench-${String(i).padStart(2, "0")}`,
          inputPerMTok: String(i + 1),
          outputPerMTok: "0",
          effectiveFrom: past,
        })),
      );
    });

    it("gives the whole catalog for the focused model, cheapest first", async () => {
      const res = await app.request(`/v1/projects/${focusId}/simulate`, {
        headers: { cookie: cookieA },
      });
      const rows = ((await res.json()) as SimResponse).rows;

      // Biggest spender first, and it is the one carrying the alternatives.
      expect(rows.map((r) => r.model)).toEqual(["focus-big", "focus-small"]);
      // 40 bench rates plus the 3 priced catalog models seeded above: no cut.
      expect(rows[0]!.alternatives).toHaveLength(43);
      expect(rows[0]!.alternatives.map((a) => a.simUsd)).toEqual(
        [...rows[0]!.alternatives].sort((a, b) => a.simUsd - b.simUsd).map((a) => a.simUsd),
      );

      // The other rows stay empty. That is what keeps the response from
      // growing with the number of models the project uses.
      expect(rows[1]!.alternatives).toEqual([]);
    });

    it("moves the alternatives to whichever model is asked for", async () => {
      const res = await app.request(
        `/v1/projects/${focusId}/simulate?model=focus-small`,
        { headers: { cookie: cookieA } },
      );
      const rows = ((await res.json()) as SimResponse).rows;

      expect(rows.find((r) => r.model === "focus-big")!.alternatives).toEqual([]);
      expect(rows.find((r) => r.model === "focus-small")!.alternatives).toHaveLength(43);
    });

    it("falls back to the biggest spender when asked for a model not in use", async () => {
      const res = await app.request(`/v1/projects/${focusId}/simulate?model=never-used`, {
        headers: { cookie: cookieA },
      });
      const rows = ((await res.json()) as SimResponse).rows;
      expect(rows[0]!.model).toBe("focus-big");
      expect(rows[0]!.alternatives.length).toBeGreaterThan(0);
    });
  });
});
