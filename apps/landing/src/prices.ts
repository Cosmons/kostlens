import { effectiveCatalog } from "@kostlens/shared";

export interface PriceRow {
  provider: string;
  model: string;
  input: number;
  output: number;
  /**
   * The rates that make a page per model worth writing.
   *
   * All optional, and null rather than zero when the provider does not publish
   * one: zero would read as "writing to this cache is free", which is a claim
   * about somebody's bill.
   *
   * The curated fallback below carries none of them, which is why every reader
   * has to cope with them being absent.
   */
  cached?: number | null;
  cacheWrite?: number | null;
  cacheWrite1h?: number | null;
  reasoning?: number | null;
  /** Token count where the long-context band starts, not a rate. */
  longThreshold?: number | null;
  longInput?: number | null;
  longOutput?: number | null;
  longCached?: number | null;
}

/**
 * The full live catalog, dumped by `yarn workspace @kostlens/db
 * export-prices` before the build (the deploy does it). When the dump is
 * absent (a local build, a machine with no database) we fall back to the
 * curated catalog: a shorter list, never a wrong one, and never a stale
 * hand-typed copy.
 */
export async function loadCatalog(): Promise<{
  models: PriceRow[];
  generatedAt: string;
  full: boolean;
}> {
  // Read, not import: a missing dump has to be a runtime no-op, and a
  // bundler resolves `import "./data/prices.json"` at build time and fails
  // the whole build when the file is not there.
  try {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    // From the project root, not import.meta.url: during the Astro build
    // this module is bundled and its own URL no longer points at src/.
    const path = join(process.cwd(), "src", "data", "prices.json");
    const dump = JSON.parse(readFileSync(path, "utf8")) as {
      generatedAt: string;
      models: PriceRow[];
    };
    if (Array.isArray(dump?.models) && dump.models.length > 0) {
      return { models: dump.models, generatedAt: dump.generatedAt, full: true };
    }
  } catch {
    // no dump on this machine, fall through
  }
  return {
    models: effectiveCatalog().map((e) => ({
      provider: e.provider,
      model: e.model,
      input: Number(e.inputPerMTok),
      output: Number(e.outputPerMTok),
    })),
    generatedAt: new Date().toISOString().slice(0, 10),
    full: false,
  };
}
