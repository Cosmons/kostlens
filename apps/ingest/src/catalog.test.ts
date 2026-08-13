import { beforeAll, describe, expect, it } from "vitest";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { and, eq } from "drizzle-orm";
import {
  PRICE_CATALOG,
  findPriceAt,
  modelPrices,
  schema,
  seedPriceCatalog,
  type Db,
} from "@kostlens/db";

let db: Db;

beforeAll(async () => {
  const pglite = drizzle(new PGlite(), { schema });
  const migrationsFolder = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../../packages/db/drizzle",
  );
  await migrate(pglite, { migrationsFolder });
  db = pglite as unknown as Db;
});

describe("price catalog", () => {
  it("seeds all entries and is idempotent", async () => {
    const first = await seedPriceCatalog(db);
    expect(first.inserted).toBe(PRICE_CATALOG.length);
    expect(first.skipped).toBe(0);

    const second = await seedPriceCatalog(db);
    expect(second.inserted).toBe(0);
    expect(second.skipped).toBe(PRICE_CATALOG.length);
  });

  it("keeps Sonnet 5 with two price windows (intro + standard)", async () => {
    const rows = await db
      .select()
      .from(modelPrices)
      .where(
        and(eq(modelPrices.provider, "anthropic"), eq(modelPrices.model, "claude-sonnet-5")),
      );
    expect(rows).toHaveLength(2);

    const intro = rows.find((r) => r.effectiveTo !== null)!;
    const standard = rows.find((r) => r.effectiveTo === null)!;
    expect(Number(intro.inputPerMTok)).toBe(2);
    expect(Number(standard.inputPerMTok)).toBe(3);
    // The intro window must end exactly when the standard one starts.
    expect(intro.effectiveTo!.toISOString()).toBe(standard.effectiveFrom.toISOString());
  });

  it("every entry carries a source", () => {
    for (const entry of PRICE_CATALOG) {
      expect(entry.source, `${entry.provider}/${entry.model}`).toContain("http");
    }
  });
});

describe("model alias matching (dated ids)", () => {
  const AT = new Date("2026-07-15T12:00:00Z");

  it("resolves dated ids to their base model", async () => {
    const rates = await findPriceAt(db, "anthropic", "claude-haiku-4-5-20251001", AT);
    expect(rates).not.toBeNull();
    expect(rates!.inputPerMTok).toBe(1); // Haiku 4.5 $1/M
  });

  it("the '-' boundary prevents false prefixes (gpt-5 ≠ gpt-5.4)", async () => {
    expect(await findPriceAt(db, "openai", "gpt-5", AT)).toBeNull();
  });

  it("longest catalog model wins (-lite never priced as plain flash)", async () => {
    const rates = await findPriceAt(db, "google", "gemini-2.5-flash-lite-preview-0611", AT);
    expect(rates).not.toBeNull();
    expect(rates!.inputPerMTok).toBe(0.1); // flash-lite, not flash ($0.30)
  });

  it("alias respects the price window (intro Sonnet in July)", async () => {
    const rates = await findPriceAt(db, "anthropic", "claude-sonnet-5-20260601", AT);
    expect(rates!.inputPerMTok).toBe(2); // intro price, not the $3 standard
  });
});
