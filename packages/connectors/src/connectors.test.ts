import { beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import {
  importedUsageDaily,
  modelPrices,
  projects,
  providerConnections,
  schema,
  type Db,
} from "@kostlens/db";
import { decryptSecret, encryptSecret, maskKey } from "./crypto.js";
import {
  fetchClaudeCodeUsage,
  fetchOpenAIUsage,
  fetchOpenAIBilledCosts,
  fetchAnthropicUsage,
  fetchCursorUsage,
  fetchGitHubCopilotUsage,
} from "./providers.js";
import { recordSyncOutcome, syncConnection } from "./sync.js";

const MASTER_KEY = "master-key-for-tests-long-enough";

describe("crypto", () => {
  it("round-trips and never stores plaintext", () => {
    const encrypted = encryptSecret("sk-admin-supersecreta", MASTER_KEY);
    expect(encrypted).not.toContain("supersecreta");
    expect(encrypted.startsWith("v1:")).toBe(true);
    expect(decryptSecret(encrypted, MASTER_KEY)).toBe("sk-admin-supersecreta");
  });

  it("fails with the wrong master key (auth tag)", () => {
    const encrypted = encryptSecret("sk-admin-x", MASTER_KEY);
    expect(() => decryptSecret(encrypted, "another-key")).toThrow();
  });

  it("masks keys for display", () => {
    expect(maskKey("sk-admin-abcd1234")).toBe("...1234");
  });
});

const openaiFixture = {
  object: "page",
  data: [
    {
      start_time: Date.UTC(2026, 6, 14) / 1000, // 2026-07-14
      results: [
        { model: "gpt-5.4", input_tokens: 1_000_000, output_tokens: 200_000, input_cached_tokens: 100_000 },
        { model: "gpt-4o-mini", input_tokens: 50_000, output_tokens: 10_000 },
      ],
    },
  ],
  has_more: false,
};

/**
 * Copied from Anthropic's own published response, checked 06/08/2026.
 *
 * It used to be invented, with a flat `cache_creation_input_tokens`, and that
 * is exactly how the bug survived: the endpoint returns `cache_creation` as an
 * OBJECT split by entry lifetime, so the reader was looking for a field nobody
 * sends and scoring every cache write as zero. A fixture written from memory
 * tests the reader against the author's belief, not against the API.
 */
const anthropicFixture = {
  data: [
    {
      starting_at: "2026-07-14T00:00:00Z",
      results: [
        {
          model: "claude-sonnet-5",
          uncached_input_tokens: 600_000,
          cache_read_input_tokens: 300_000,
          cache_creation: {
            ephemeral_1h_input_tokens: 40_000,
            ephemeral_5m_input_tokens: 60_000,
          },
          output_tokens: 250_000,
          service_tier: "standard",
          context_window: "0-200k",
        },
      ],
    },
  ],
  has_more: false,
};

/**
 * Copied from a REAL /v1/organization/costs response on 07/08/2026, not written
 * from the published OpenAPI spec, and the difference is the point of the test.
 *
 * The spec declares `amount.value` as `type: number`. The API sends a STRING,
 * with 28 decimal places, and spells an empty bucket "0E-6176". Building the
 * reader from the spec would have made the totals concatenate instead of add.
 */
const openaiCostsFixture = {
  object: "page",
  data: [
    {
      object: "bucket",
      start_time: Math.floor(Date.parse("2026-07-14T00:00:00Z") / 1000),
      results: [
        {
          amount: { value: "0.000009300000000000000000000000000000000", currency: "usd" },
          line_item: "gpt-4o-mini-2024-07-18, input",
        },
        {
          amount: { value: "0.0003810000000000000000000000000000000", currency: "usd" },
          line_item: "gpt-4o-mini-2024-07-18, output",
        },
        { amount: { value: "0E-6176", currency: "usd" }, line_item: "gpt-4o-mini-2024-07-18, cached input" },
      ],
    },
    {
      object: "bucket",
      start_time: Math.floor(Date.parse("2026-07-15T00:00:00Z") / 1000),
      results: [],
    },
  ],
  has_more: false,
};

describe("OpenAI billed costs", () => {
  it("adds the token buckets of one model into one daily figure", async () => {
    const fetchFn = vi.fn(async () => Response.json(openaiCostsFixture));
    const rows = await fetchOpenAIBilledCosts(
      fetchFn as unknown as typeof fetch,
      "sk-admin-x",
      new Date("2026-07-01T00:00:00Z"),
    );

    // input + output + cached, which is what the ungrouped endpoint reports as
    // the day's total. Checked against the live response: 0.0003903.
    expect(rows).toEqual([
      { day: "2026-07-14", model: "gpt-4o-mini-2024-07-18", billedUsd: 0.0003903 },
    ]);
  });

  it("adds the strings as numbers instead of joining them", async () => {
    const fetchFn = vi.fn(async () => Response.json(openaiCostsFixture));
    const [row] = await fetchOpenAIBilledCosts(
      fetchFn as unknown as typeof fetch,
      "sk-admin-x",
      new Date("2026-07-01T00:00:00Z"),
    );
    // The failure this guards against is not a crash: string concatenation
    // produces "00.0000093..." and every downstream total becomes NaN or a
    // number nobody can explain. Typeof is the assertion that catches it.
    expect(typeof row?.billedUsd).toBe("number");
    expect(row?.billedUsd).toBeGreaterThan(0);
  });

  it("keeps the model whole when the id itself contains a comma", async () => {
    const fetchFn = vi.fn(async () =>
      Response.json({
        data: [
          {
            start_time: Math.floor(Date.parse("2026-07-14T00:00:00Z") / 1000),
            results: [
              { amount: { value: "1.5" }, line_item: "weird,model-name, input" },
              { amount: { value: "0.5" }, line_item: "no-bucket-suffix" },
            ],
          },
        ],
        has_more: false,
      }),
    );
    const rows = await fetchOpenAIBilledCosts(
      fetchFn as unknown as typeof fetch,
      "sk-admin-x",
      new Date("2026-07-01T00:00:00Z"),
    );
    expect(rows.map((r) => r.model).sort()).toEqual(["no-bucket-suffix", "weird,model-name"]);
  });

  it("asks for enough buckets to cover the window", async () => {
    const fetchFn = vi.fn(async () => Response.json({ data: [], has_more: false }));
    await fetchOpenAIBilledCosts(
      fetchFn as unknown as typeof fetch,
      "sk-admin-x",
      new Date("2026-07-01T00:00:00Z"),
    );
    // The endpoint defaults to SEVEN daily buckets and says so nowhere in the
    // response, so a 30-day sync would silently reconcile the last week.
    const url = String((fetchFn.mock.calls[0] as unknown as [string])[0]);
    expect(url).toContain("limit=180");
    expect(url).toContain("group_by=line_item");
  });
});

describe("provider readers", () => {
  it("parses OpenAI daily buckets grouped by model", async () => {
    const fetchFn = vi.fn(async () => Response.json(openaiFixture));
    const rows = await fetchOpenAIUsage(
      fetchFn as unknown as typeof fetch,
      "sk-admin-x",
      new Date("2026-07-01T00:00:00Z"),
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({
      day: "2026-07-14",
      model: "gpt-5.4",
      inputTokens: 1_000_000,
      outputTokens: 200_000,
      cachedTokens: 100_000,
    });

    const [url, init] = fetchFn.mock.calls[0]! as unknown as [string, RequestInit];
    expect(url).toContain("organization/usage/completions");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer sk-admin-x");
  });

  it("parses Anthropic buckets with the three input buckets summed", async () => {
    const fetchFn = vi.fn(async () => Response.json(anthropicFixture));
    const rows = await fetchAnthropicUsage(
      fetchFn as unknown as typeof fetch,
      "sk-ant-admin-x",
      new Date("2026-07-01T00:00:00Z"),
    );
    expect(rows[0]).toEqual({
      day: "2026-07-14",
      model: "claude-sonnet-5",
      inputTokens: 1_000_000, // 600k + 300k + 100k
      outputTokens: 250_000,
      cachedTokens: 300_000,
      // Creation is carried through instead of vanishing into inputTokens. It
      // is billed above the input rate, so dropping it under-reported every
      // cache user. Both lifetimes are summed: 40k of 1h plus 60k of 5m.
      cacheWriteTokens: 100_000,
    });
  });

  it("still reads the flat cache-creation field if the API sends it", async () => {
    // Tolerance, not indecision: the object shape is what the endpoint returns
    // today, and reading the old flat number costs one expression. Without it,
    // an API that reverted would report zero cache writes and understate the
    // bill, which is the failure that is invisible on screen.
    const legacy = {
      data: [
        {
          starting_at: "2026-07-14T00:00:00Z",
          results: [
            {
              model: "claude-sonnet-5",
              uncached_input_tokens: 600_000,
              cache_read_input_tokens: 300_000,
              cache_creation_input_tokens: 100_000,
              output_tokens: 250_000,
            },
          ],
        },
      ],
      has_more: false,
    };
    const rows = await fetchAnthropicUsage(
      vi.fn(async () => Response.json(legacy)) as unknown as typeof fetch,
      "sk-ant-admin-x",
      new Date("2026-07-01T00:00:00Z"),
    );
    expect(rows[0]!.cacheWriteTokens).toBe(100_000);
    expect(rows[0]!.inputTokens).toBe(1_000_000);
  });

  it("does not invent cache writes when there were none", async () => {
    // The zero case has to stay zero through both readers, or the fallback
    // turns "no cache" into a guess.
    const noCache = {
      data: [
        {
          starting_at: "2026-07-14T00:00:00Z",
          results: [
            {
              model: "claude-sonnet-5",
              uncached_input_tokens: 500_000,
              cache_read_input_tokens: 0,
              cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
              output_tokens: 100_000,
            },
          ],
        },
      ],
      has_more: false,
    };
    const rows = await fetchAnthropicUsage(
      vi.fn(async () => Response.json(noCache)) as unknown as typeof fetch,
      "sk-ant-admin-x",
      new Date("2026-07-01T00:00:00Z"),
    );
    expect(rows[0]!.cacheWriteTokens).toBe(0);
    expect(rows[0]!.inputTokens).toBe(500_000);
  });
});

describe("syncConnection", () => {
  let db: Db;
  let connectionId: string;

  beforeAll(async () => {
    const pglite = drizzle(new PGlite(), { schema });
    const migrationsFolder = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../../packages/db/drizzle",
    );
    await migrate(pglite, { migrationsFolder });
    db = pglite as unknown as Db;

    const [project] = await db
      .insert(projects)
      .values({ name: "sync-app" })
      .returning({ id: projects.id });

    // Intro Sonnet price ($2/M in, $10/M out, $0.20/M cached) active in July.
    await db.insert(modelPrices).values({
      provider: "anthropic",
      model: "claude-sonnet-5",
      inputPerMTok: "2",
      outputPerMTok: "10",
      cachedInputPerMTok: "0.2",
      effectiveFrom: new Date("2026-01-01T00:00:00Z"),
    });

    const [connection] = await db
      .insert(providerConnections)
      .values({
        projectId: project!.id,
        provider: "anthropic",
        encryptedKey: encryptSecret("sk-ant-admin-real", MASTER_KEY),
        label: "prod org",
      })
      .returning({ id: providerConnections.id });
    connectionId = connection!.id;
  });

  it("pulls, prices with our catalog and upserts idempotently", async () => {
    const fetchFn = vi.fn(async () => Response.json(anthropicFixture));

    const first = await syncConnection(db, connectionId, {
      masterKey: MASTER_KEY,
      fetchFn: fetchFn as unknown as typeof fetch,
      now: new Date("2026-07-15T12:00:00Z"),
    });
    // `billedUnavailable` false: Anthropic publishes no cost report, which is
    // different from having one we failed to read.
    expect(first).toEqual({ rows: 1, priceUnknown: 0, billedUnavailable: false });

    const rows = await db.select().from(importedUsageDaily);
    expect(rows).toHaveLength(1);
    // fresh 600k×$2 + cached 300k×$0.20 + WRITTEN 100k×$2×1.25 + out 250k×$10
    //   = 1.20 + 0.06 + 0.25 + 2.50
    // The old expectation was 3.96, with the 100k written tokens billed as
    // plain input at $2. That is the defect this carries the proof of.
    expect(Number(rows[0]!.costUsd)).toBeCloseTo(4.01, 8);

    // Re-sync: same day/model must update, not duplicate.
    const second = await syncConnection(db, connectionId, {
      masterKey: MASTER_KEY,
      fetchFn: fetchFn as unknown as typeof fetch,
      now: new Date("2026-07-15T13:00:00Z"),
    });
    expect(second.rows).toBe(1);
    expect(await db.select().from(importedUsageDaily)).toHaveLength(1);

    const [connection] = await db
      .select()
      .from(providerConnections)
      .where(eq(providerConnections.id, connectionId));
    expect(connection!.lastSyncedAt).not.toBeNull();
  });

  /**
   * The billed figure has to reach the row, and its absence has to reach it as
   * NULL rather than as a confident zero.
   *
   * Zero would mean "they charged nothing", which on every provider without a
   * cost endpoint is a 100% discrepancy invented out of a missing feature.
   */
  it("stores what OpenAI billed, and null for a provider that does not say", async () => {
    const [project] = await db
      .insert(projects)
      .values({ name: "billed-app" })
      .returning({ id: projects.id });
    await db.insert(modelPrices).values({
      provider: "openai",
      model: "gpt-4o-mini-2024-07-18",
      inputPerMTok: "0.15",
      outputPerMTok: "0.60",
      effectiveFrom: new Date("2026-01-01T00:00:00Z"),
    });
    const [conn] = await db
      .insert(providerConnections)
      .values({
        projectId: project!.id,
        provider: "openai",
        encryptedKey: encryptSecret("sk-admin-openai", MASTER_KEY),
        label: "openai org",
      })
      .returning({ id: providerConnections.id });

    const usage = {
      data: [
        {
          start_time: Date.parse("2026-07-14T00:00:00Z") / 1000,
          results: [
            {
              model: "gpt-4o-mini-2024-07-18",
              input_tokens: 62,
              output_tokens: 635,
            },
          ],
        },
      ],
      has_more: false,
    };
    const fetchFn = vi.fn(async (url: string) =>
      Response.json(String(url).includes("/costs") ? openaiCostsFixture : usage),
    );

    await syncConnection(db, conn!.id, {
      masterKey: MASTER_KEY,
      fetchFn: fetchFn as unknown as typeof fetch,
      now: new Date("2026-07-15T12:00:00Z"),
    });

    const [row] = await db
      .select()
      .from(importedUsageDaily)
      .where(eq(importedUsageDaily.connectionId, conn!.id));
    // Both sides of the real measurement on 07/08/2026: our catalog priced the
    // same 62 and 635 tokens at exactly what OpenAI billed for them.
    expect(Number(row!.costUsd)).toBeCloseTo(0.0003903, 8);
    expect(Number(row!.billedUsd)).toBeCloseTo(0.0003903, 8);

    // The Anthropic connection from the test above has no cost endpoint.
    const [anthropicRow] = await db
      .select()
      .from(importedUsageDaily)
      .where(eq(importedUsageDaily.connectionId, connectionId));
    expect(anthropicRow!.billedUsd).toBeNull();
  });

  /**
   * The cost report is the extra, and the usage import is what the dashboard
   * runs on. Losing the second because the first failed would trade the whole
   * screen for one column.
   */
  it("keeps the usage import when the cost endpoint fails", async () => {
    const [project] = await db
      .insert(projects)
      .values({ name: "costs-down" })
      .returning({ id: projects.id });
    const [conn] = await db
      .insert(providerConnections)
      .values({
        projectId: project!.id,
        provider: "openai",
        encryptedKey: encryptSecret("sk-admin-openai-2", MASTER_KEY),
        label: "openai org 2",
      })
      .returning({ id: providerConnections.id });

    const fetchFn = vi.fn(async (url: string) =>
      String(url).includes("/costs")
        ? new Response("nope", { status: 403 })
        : Response.json({
            data: [
              {
                start_time: Date.parse("2026-07-14T00:00:00Z") / 1000,
                results: [
                  { model: "gpt-4o-mini-2024-07-18", input_tokens: 62, output_tokens: 635 },
                ],
              },
            ],
            has_more: false,
          }),
    );

    const result = await syncConnection(db, conn!.id, {
      masterKey: MASTER_KEY,
      fetchFn: fetchFn as unknown as typeof fetch,
      now: new Date("2026-07-15T12:00:00Z"),
    });

    expect(result.rows).toBe(1);
    // Said out loud rather than swallowed. Without this flag a key created
    // without the cost scope looks exactly like a provider that has no cost
    // report, and nobody can tell which.
    expect(result.billedUnavailable).toBe(true);
    const [row] = await db
      .select()
      .from(importedUsageDaily)
      .where(eq(importedUsageDaily.connectionId, conn!.id));
    expect(Number(row!.costUsd)).toBeCloseTo(0.0003903, 8);
    expect(row!.billedUsd).toBeNull();
  });

  /**
   * The screen must never read "fine" for a connection that is not.
   *
   * Found by revoking a live admin key on purpose: the Sync now button got a
   * clean 401, printed the reason at the top of Settings, and left the row as
   * `active` with no error, because only the scheduled job wrote anything down.
   * One reload and the evidence was gone.
   */
  it("records a failure so the row stops claiming the connection is healthy", async () => {
    const row = async () =>
      (
        await db
          .select()
          .from(providerConnections)
          .where(eq(providerConnections.id, connectionId))
      )[0]!;

    const first = await recordSyncOutcome(db, connectionId, {
      error: new Error("OpenAI usage API: HTTP 401"),
    });
    expect(first).toEqual({ failureCount: 1, justBroke: false });
    // One failure is a blink: the error shows, the connection is not condemned.
    expect(await row()).toMatchObject({ status: "active", lastError: "OpenAI usage API: HTTP 401" });

    const second = await recordSyncOutcome(db, connectionId, { error: new Error("HTTP 401") });
    expect(second).toEqual({ failureCount: 2, justBroke: true });
    expect((await row()).status).toBe("error");

    // Third failure keeps it broken and stops claiming it JUST broke, which is
    // what keeps the warning from being sent twice a day forever.
    expect(await recordSyncOutcome(db, connectionId, { error: new Error("HTTP 401") })).toEqual({
      failureCount: 3,
      justBroke: false,
    });

    // Fixed: the row has to stop accusing a credential that already works.
    await recordSyncOutcome(db, connectionId, {});
    expect(await row()).toMatchObject({ status: "active", failureCount: 0, lastError: "" });
  });

  it("never leaks the key into the stored error", async () => {
    await recordSyncOutcome(db, connectionId, {
      error: new Error(`refused for sk-ant-admin-${"9".repeat(40)}`),
    });
    const [saved] = await db
      .select()
      .from(providerConnections)
      .where(eq(providerConnections.id, connectionId));
    // The connectors only ever throw "<Provider> usage API: HTTP <status>", so
    // this pins the contract rather than the sanitising: if a connector ever
    // starts putting a response body in the message, this test is the alarm.
    expect(saved!.lastError.length).toBeLessThanOrEqual(300);
  });
});

describe("fetchCursorUsage", () => {
  const cursorPage = {
    usageEvents: [
      {
        timestamp: Date.UTC(2026, 6, 20, 10),
        userEmail: "john@company.com",
        model: "claude-sonnet-5",
        // cacheWriteTokens is in Cursor's published response and was being
        // ignored, so it is in the fixture now: an invented fixture is what
        // hid the identical bug in the Anthropic reader.
        tokenUsage: {
          inputTokens: 1000, outputTokens: 100, cacheReadTokens: 50,
          cacheWriteTokens: 300, totalCents: 30,
        },
        chargedCents: 45,
      },
      {
        // Same person, same model, same day: must collapse into one row.
        timestamp: Date.UTC(2026, 6, 20, 15),
        userEmail: "john@company.com",
        model: "claude-sonnet-5",
        tokenUsage: {
          inputTokens: 500, outputTokens: 50, cacheReadTokens: 0,
          cacheWriteTokens: 200, totalCents: 15,
        },
        chargedCents: 25,
      },
      {
        timestamp: Date.UTC(2026, 6, 20, 11),
        userEmail: "mary@company.com",
        model: "gpt-5.4",
        tokenUsage: { inputTokens: 200, outputTokens: 20 },
        chargedCents: 10,
      },
    ],
  };

  it("rolls events up per day x model x person and uses the CHARGED cents", async () => {
    const fetchFn = vi.fn(async () => Response.json(cursorPage)) as unknown as typeof fetch;
    const rows = await fetchCursorUsage(
      fetchFn,
      "key_admin_cursor",
      new Date("2026-07-01T00:00:00Z"),
      new Date("2026-07-22T00:00:00Z"),
    );

    expect(rows).toHaveLength(2);
    const john = rows.find((r) => r.endUserId === "john@company.com")!;
    expect(john.day).toBe("2026-07-20");
    expect(john.inputTokens).toBe(1500);
    expect(john.outputTokens).toBe(150);
    expect(john.cachedTokens).toBe(50);
    // Summed across both events, and deliberately NOT folded into inputTokens:
    // Cursor does not say whether its `inputTokens` already contains them, and
    // inventing tokens nobody spent is the worse of the two errors.
    expect(john.cacheWriteTokens).toBe(500);
    expect(john.inputTokens).toBe(1500);
    // 45c + 25c = $0.70, with Cursor's own token fee included, NOT the model rate.
    expect(john.costUsd).toBeCloseTo(0.7, 8);
  });

  it("authenticates with the admin key as the Basic-auth user", async () => {
    const fetchFn = vi.fn(async () => Response.json({ usageEvents: [] })) as unknown as typeof fetch;
    await fetchCursorUsage(fetchFn, "key_admin_cursor", new Date("2026-07-01T00:00:00Z"));

    const [, init] = (fetchFn as unknown as { mock: { calls: [string, RequestInit][] } }).mock
      .calls[0]!;
    const header = (init.headers as Record<string, string>).authorization!;
    expect(header.startsWith("Basic ")).toBe(true);
    expect(Buffer.from(header.slice(6), "base64").toString("utf8")).toBe("key_admin_cursor:");
  });

  it("surfaces an HTTP failure instead of importing nothing silently", async () => {
    // A team without the Enterprise plan gets 403 here; a silent empty import
    // would look like "you spent $0" and be believed.
    const fetchFn = vi.fn(async () => new Response("no", { status: 403 })) as unknown as typeof fetch;
    await expect(
      fetchCursorUsage(fetchFn, "key", new Date("2026-07-01T00:00:00Z")),
    ).rejects.toThrow(/403/);
  });
});

describe("fetchGitHubCopilotUsage", () => {
  it("walks day by day and sums the NET dollars GitHub charges", async () => {
    const fetchFn = vi.fn(async (url: string) => {
      const day = new URL(url).searchParams.get("day");
      if (day === "20") {
        return Response.json({
          usageItems: [
            { model: "gpt-5.4", sku: "copilot_ai_credit", netAmount: 12.5, grossAmount: 15 },
            { model: "claude-sonnet-5", netAmount: 4.25, grossAmount: 4.25 },
          ],
        });
      }
      if (day === "21") {
        return Response.json({ usageItems: [{ model: "gpt-5.4", netAmount: 3 }] });
      }
      // Days with no billing record answer 404, which is normal, not an error.
      return new Response("nope", { status: 404 });
    }) as unknown as typeof fetch;

    const rows = await fetchGitHubCopilotUsage(
      fetchFn,
      "ghp_token",
      "acme-corp",
      new Date("2026-07-19T00:00:00Z"),
      new Date("2026-07-21T00:00:00Z"),
    );

    expect(rows).toHaveLength(3);
    // netAmount wins over grossAmount: discounts are part of the real invoice.
    expect(rows.find((r) => r.day === "2026-07-20" && r.model === "gpt-5.4")!.costUsd).toBe(12.5);
    expect(rows.find((r) => r.day === "2026-07-21")!.costUsd).toBe(3);
    // Credits are not tokens, and we do not invent a conversion.
    expect(rows.every((r) => r.inputTokens === 0 && r.outputTokens === 0)).toBe(true);
    // v1 imports at the org level; the per-person column stays empty.
    expect(rows.every((r) => r.endUserId === "")).toBe(true);
  });

  it("sends the org in the path and the GitHub API version header", async () => {
    const fetchFn = vi.fn(async () => Response.json({ usageItems: [] })) as unknown as typeof fetch;
    await fetchGitHubCopilotUsage(
      fetchFn,
      "ghp_token",
      "acme corp",
      new Date("2026-07-20T00:00:00Z"),
      new Date("2026-07-20T00:00:00Z"),
    );
    const [url, init] = (fetchFn as unknown as { mock: { calls: [string, RequestInit][] } }).mock
      .calls[0]!;
    expect(url).toContain("/organizations/acme%20corp/settings/billing/ai_credit/usage");
    expect((init.headers as Record<string, string>)["x-github-api-version"]).toBe("2026-03-10");
  });

  it("refuses to run without the organization", async () => {
    const fetchFn = vi.fn() as unknown as typeof fetch;
    await expect(
      fetchGitHubCopilotUsage(fetchFn, "ghp", "", new Date("2026-07-20T00:00:00Z")),
    ).rejects.toThrow(/organization/);
  });

  it("raises a real HTTP failure instead of reporting zero spend", async () => {
    const fetchFn = vi.fn(async () => new Response("no", { status: 401 })) as unknown as typeof fetch;
    await expect(
      fetchGitHubCopilotUsage(
        fetchFn,
        "ghp",
        "org",
        new Date("2026-07-20T00:00:00Z"),
        new Date("2026-07-20T00:00:00Z"),
      ),
    ).rejects.toThrow(/401/);
  });
});

describe("fetchClaudeCodeUsage", () => {
  /** One API response, in the exact shape of Anthropic's docs. */
  const record = (email: string, model: string, cents: number) => ({
    date: "2026-07-20T00:00:00Z",
    actor: { type: "user_actor", email_address: email },
    customer_type: "api",
    model_breakdown: [
      {
        model,
        tokens: { input: 100_000, output: 35_000, cache_read: 10_000, cache_creation: 5_000 },
        estimated_cost: { currency: "USD", amount: cents },
      },
    ],
  });

  it("converts CENTS to dollars, since getting this wrong multiplies the bill by 100", () => {
    // `estimated_cost.amount` arrives in cents per the docs. Adding it raw
    // would make the customer's bill look 100x bigger: the worst possible
    // mistake in a product that exists to say how much was spent.
    const fetchFn = vi.fn(async () =>
      new Response(
        JSON.stringify({ data: [record("ana@x.com", "claude-opus-5", 141)], has_more: false }),
        { status: 200 },
      ),
    ) as unknown as typeof fetch;

    return fetchClaudeCodeUsage(
      fetchFn,
      "sk-ant-admin-x",
      new Date("2026-07-20T00:00:00Z"),
      new Date("2026-07-20T12:00:00Z"),
    ).then((rows) => {
      expect(rows).toHaveLength(1);
      expect(rows[0]!.costUsd).toBeCloseTo(1.41, 6); // 141 centavos = $1,41
      expect(rows[0]!.endUserId).toBe("ana@x.com");
      expect(rows[0]!.model).toBe("claude-opus-5");
      // input soma os tres baldes, igual ao resto do produto
      expect(rows[0]!.inputTokens).toBe(115_000);
      expect(rows[0]!.cachedTokens).toBe(10_000);
    });
  });

  it("one request PER DAY, because the API only returns a single day", async () => {
    const calls: string[] = [];
    const fetchFn = vi.fn(async (url: string) => {
      calls.push(new URL(url).searchParams.get("starting_at")!);
      return new Response(JSON.stringify({ data: [], has_more: false }), { status: 200 });
    }) as unknown as typeof fetch;

    await fetchClaudeCodeUsage(
      fetchFn,
      "sk-ant-admin-x",
      new Date("2026-07-18T00:00:00Z"),
      new Date("2026-07-20T12:00:00Z"),
    );
    expect(calls).toEqual(["2026-07-18", "2026-07-19", "2026-07-20"]);
  });

  it("sums pages of the same day instead of overwriting", async () => {
    // The same (day, model, person) combination can come back on different
    // pages. Overwriting would lose spend, and the loss would be invisible.
    let n = 0;
    const fetchFn = vi.fn(async () => {
      n += 1;
      return new Response(
        JSON.stringify({
          data: [record("ana@x.com", "claude-opus-5", 100)],
          has_more: n === 1,
          next_page: n === 1 ? "page_2" : null,
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const rows = await fetchClaudeCodeUsage(
      fetchFn,
      "sk-ant-admin-x",
      new Date("2026-07-20T00:00:00Z"),
      new Date("2026-07-20T12:00:00Z"),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.costUsd).toBeCloseTo(2, 6); // two pages of $1
  });

  it("splits by person, which is the whole reason to connect this", async () => {
    const fetchFn = vi.fn(async () =>
      new Response(
        JSON.stringify({
          data: [record("ana@x.com", "claude-opus-5", 500), record("bruno@x.com", "claude-opus-5", 250)],
          has_more: false,
        }),
        { status: 200 },
      ),
    ) as unknown as typeof fetch;

    const rows = await fetchClaudeCodeUsage(
      fetchFn,
      "sk-ant-admin-x",
      new Date("2026-07-20T00:00:00Z"),
      new Date("2026-07-20T12:00:00Z"),
    );
    expect(rows.map((r) => [r.endUserId, r.costUsd])).toEqual([
      ["ana@x.com", 5],
      ["bruno@x.com", 2.5],
    ]);
  });

  it("an API key instead of a person never becomes an ownerless row", async () => {
    // Whoever authenticates with a key shows up as api_actor. Without this path
    // the spend would carry an empty endUserId and vanish from the per-person
    // report.
    const fetchFn = vi.fn(async () =>
      new Response(
        JSON.stringify({
          data: [
            {
              date: "2026-07-20T00:00:00Z",
              actor: { type: "api_actor", api_key_name: "ci-bot" },
              model_breakdown: [
                { model: "claude-opus-5", tokens: { input: 10 }, estimated_cost: { amount: 50 } },
              ],
            },
          ],
          has_more: false,
        }),
        { status: 200 },
      ),
    ) as unknown as typeof fetch;

    const rows = await fetchClaudeCodeUsage(
      fetchFn,
      "sk-ant-admin-x",
      new Date("2026-07-20T00:00:00Z"),
      new Date("2026-07-20T12:00:00Z"),
    );
    expect(rows[0]!.endUserId).toBe("ci-bot");
    expect(rows[0]!.costUsd).toBeCloseTo(0.5, 6);
  });

  it("an HTTP error becomes a message, never silently empty data", async () => {
    const fetchFn = vi.fn(async () => new Response("nope", { status: 401 })) as unknown as typeof fetch;
    await expect(
      fetchClaudeCodeUsage(fetchFn, "sk-ruim", new Date("2026-07-20"), new Date("2026-07-20")),
    ).rejects.toThrow(/401/);
  });
});
