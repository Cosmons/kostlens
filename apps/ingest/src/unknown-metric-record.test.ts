import { beforeAll, describe, expect, it } from "vitest";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import {
  apiKeys,
  projects,
  schema,
  unknownMetrics,
  PostgresEventStore,
  type Db,
} from "@kostlens/db";
import { createApp } from "./app.js";
import { PriceResolver } from "./price-resolver.js";
import { hashIngestKey } from "./auth.js";

const INGEST_KEY = "kl_test_unknown_metric";
let db: Db;
let app: ReturnType<typeof createApp>;

/** A minimal OTLP export carrying a metric name we do not know. */
function otlpExport(metricName: string) {
  return {
    resourceMetrics: [
      {
        resource: { attributes: [{ key: "user.email", value: { stringValue: "ana@x.com" } }] },
        scopeMetrics: [
          {
            metrics: [
              {
                name: metricName,
                sum: {
                  aggregationTemporality: 1,
                  dataPoints: [
                    {
                      asInt: "1000",
                      timeUnixNano: String(Date.now() * 1_000_000),
                      attributes: [
                        { key: "gen_ai.request.model", value: { stringValue: "gpt-5" } },
                        { key: "type", value: { stringValue: "input" } },
                      ],
                    },
                  ],
                },
              },
            ],
          },
        ],
      },
    ],
  };
}

function post(body: unknown) {
  return app.request("/v1/metrics", {
    method: "POST",
    headers: { authorization: `Bearer ${INGEST_KEY}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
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

  const [project] = await db
    .insert(projects)
    .values({ name: "otlp-unknown" })
    .returning({ id: projects.id });
  await db
    .insert(apiKeys)
    .values({ projectId: project!.id, keyHash: hashIngestKey(INGEST_KEY), label: "ci" });

  app = createApp({
    db,
    eventStore: new PostgresEventStore(db),
    priceResolver: new PriceResolver(db),
  });
});

describe("recording an unknown OTLP metric", () => {
  it("stores the unknown name so the job can warn about it", async () => {
    // This path lives inside a try/catch that swallows errors (losing the
    // customer's batch in order to record a warning would invert the priority).
    // That is exactly why it needs a test: broken, it would fail silently and
    // the rename warning, the only defence against spend vanishing from the
    // dashboard, would never go out.
    const res = await post(otlpExport("gen_ai.client.tokens.v2"));
    expect(res.status).toBe(200);

    const rows = await db.select().from(unknownMetrics);
    expect(rows.map((l) => l.name)).toContain("gen_ai.client.tokens.v2");
    expect(rows[0]!.hits).toBe(1);
    expect(rows[0]!.alertedAt).toBeNull();
  });

  it("the same name again counts a hit instead of duplicating", async () => {
    await post(otlpExport("gen_ai.client.tokens.v2"));

    const [row] = await db.select().from(unknownMetrics);
    expect(row!.hits).toBeGreaterThan(1);
    // The primary key is the name: an insistent exporter must not fill the table
    // with identical rows.
    const all = await db.select().from(unknownMetrics);
    expect(all.filter((l) => l.name === "gen_ai.client.tokens.v2")).toHaveLength(1);
  });

  it("a known metric is NOT recorded as unknown", async () => {
    // The opposite matters just as much: if the official name landed here, the
    // email would become daily noise and the real warning would be ignored with
    // it.
    await post(otlpExport("gen_ai.client.token.usage"));

    const rows = await db.select().from(unknownMetrics);
    expect(rows.map((l) => l.name)).not.toContain("gen_ai.client.token.usage");
  });
});

describe("ceiling on the unknown-metrics table", () => {
  it("stops writing once full, since the name comes from the client and cannot grow without bound", async () => {
    // Anyone with a valid key chooses the text of the name. With no cap, sending
    // endless unique names would fill the table forever AND fire an email on
    // every pass. Same care PriceResolver and RateLimiter already apply to input
    // that arrives with a key.
    await db.delete(unknownMetrics);
    await db.insert(unknownMetrics).values(
      Array.from({ length: 200 }, (_, i) => ({ name: `token.filler.${i}` })),
    );

    const res = await post(otlpExport("token.past.the.cap"));
    expect(res.status).toBe(200); // the customer's batch is still accepted

    const rows = await db.select().from(unknownMetrics);
    expect(rows).toHaveLength(200);
    expect(rows.map((l) => l.name)).not.toContain("token.past.the.cap");
  });
});
