import { beforeAll, describe, expect, it } from "vitest";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { eq } from "drizzle-orm";
import {
  PostgresEventStore,
  apiKeys,
  deploys,
  projects,
  schema,
  type Db,
} from "@kostlens/db";
import { createApp } from "./app.js";
import { PriceResolver } from "./price-resolver.js";
import { hashIngestKey } from "./auth.js";

const INGEST_KEY = "kl_test_deploys_key";

let db: Db;
let app: ReturnType<typeof createApp>;
let projectId: string;

function postDeploy(body: unknown, key = INGEST_KEY) {
  return app.request("/v1/deploys", {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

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
    .values({ name: "deploy-project" })
    .returning({ id: projects.id });
  projectId = project!.id;

  await db.insert(apiKeys).values({
    projectId,
    keyHash: hashIngestKey(INGEST_KEY),
    label: "ci",
  });

  app = createApp({
    db,
    eventStore: new PostgresEventStore(db),
    priceResolver: new PriceResolver(db),
  });
});

describe("POST /v1/deploys", () => {
  it("rejects a missing or invalid key", async () => {
    const missing = await app.request("/v1/deploys", { method: "POST" });
    expect(missing.status).toBe(401);
    const wrong = await postDeploy({}, "kl_wrong");
    expect(wrong.status).toBe(401);
  });

  it("rejects unknown fields and an oversized sha", async () => {
    const unknown = await postDeploy({ nope: true });
    expect(unknown.status).toBe(400);
    const oversized = await postDeploy({ sha: "x".repeat(81) });
    expect(oversized.status).toBe(400);
  });

  it("records a marker with ts/sha/label and defaults missing fields", async () => {
    const res = await postDeploy({
      ts: "2026-07-10T14:30:00.000Z",
      sha: "abc1234def",
      label: "v1.4.0",
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { deploy: { id: string; ts: string } };
    expect(body.deploy.id).toBeTruthy();

    const bare = await postDeploy({});
    expect(bare.status).toBe(201);

    const rows = await db.select().from(deploys).where(eq(deploys.projectId, projectId));
    expect(rows).toHaveLength(2);
    const tagged = rows.find((r) => r.sha === "abc1234def")!;
    expect(tagged.label).toBe("v1.4.0");
    expect(tagged.ts.toISOString()).toBe("2026-07-10T14:30:00.000Z");
    const untagged = rows.find((r) => r.sha === "")!;
    expect(untagged.label).toBe("");
  });
});
