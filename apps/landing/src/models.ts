import type { PriceRow } from "./prices";

/**
 * One page per model, generated from the catalog the product already syncs.
 *
 * WHY THIS EXISTS. The site had seven pages of product copy, which match almost
 * no search anybody types. The catalog is the one asset here nobody else has in
 * this shape: every LLM price table on the internet lists input and output,
 * while this one also carries the cache WRITE rate on 222 models, the one-hour
 * cache entry on 118, a separate reasoning rate, and the long-context band with
 * its threshold. Those are the numbers that actually decide the bill of anybody
 * reusing context, and they are already synced daily because billing depends on
 * them.
 *
 * WHY NOT EVERY MODEL, and the rule is stricter than it first was. A model earns
 * a page by being able to SAY something the table has not already said: a real
 * gap between what two providers charge for it, a cache write rate, a
 * long-context band, or a reasoning rate.
 *
 * It used to be "more than one provider, or any rate beyond input and output",
 * and that let `cached` through. Reading the cache back is published by almost
 * every provider, so it qualified pages that then had no section to render.
 * Measured on the live dump on 10/08/2026: of 787 published pages, 435 were the
 * bare table, 196 words with 87% of the text identical to every other one. That
 * is the thin-content pattern search engines demote, and on a domain with no
 * authority yet it is the whole domain at risk, not just those pages.
 */
export interface ModelPage {
  slug: string;
  /** The model id as the providers write it, e.g. "claude-sonnet-5". */
  name: string;
  /** Every provider selling it, cheapest input first. */
  rows: PriceRow[];
  /**
   * True when the page carries one of the rates the index page NAMES: the cache
   * write, the long-context band, or the reasoning rate. A price spread earns a
   * page without earning this, which is why the two are separate: the sentence
   * on /models/ counts these, and counting anything else makes it a false claim
   * about a public number.
   */
  deepRates: boolean;
}

/**
 * The rows each section needs, written ONCE.
 *
 * The template imports these to decide whether to render a section, and
 * `saysSomething` imports them to decide whether the page exists at all. That
 * is the point: the previous version had the qualification here and the section
 * conditions in the .astro, and the two disagreed for 435 pages.
 */
export const withCacheWrite = (rows: PriceRow[]): PriceRow[] =>
  rows.filter((r) => r.cacheWrite != null);
export const withLongBand = (rows: PriceRow[]): PriceRow[] =>
  rows.filter((r) => r.longThreshold != null);
export const withReasoning = (rows: PriceRow[]): PriceRow[] =>
  rows.filter((r) => r.reasoning != null);

/**
 * How much more the dearest provider charges than the cheapest, in percent.
 *
 * Zero for a single provider and zero when they all charge the same, because
 * a section announcing "0% more" is worse than no section at all.
 */
export function spreadPct(rows: PriceRow[]): number {
  if (rows.length < 2) return 0;
  const inputs = rows.map((r) => r.input);
  const cheapest = Math.min(...inputs);
  if (cheapest <= 0) return 0;
  return Math.round(((Math.max(...inputs) - cheapest) / cheapest) * 100);
}

/** Whether the page has a section to render beyond the price table. */
export function saysSomething(rows: PriceRow[]): boolean {
  return spreadPct(rows) > 0 || hasDeepRates(rows);
}

/** The three rates the /models/ index sentence names, and only those. */
export function hasDeepRates(rows: PriceRow[]): boolean {
  return (
    withCacheWrite(rows).length > 0 ||
    withLongBand(rows).length > 0 ||
    withReasoning(rows).length > 0
  );
}

/**
 * A URL-safe slug that survives the shapes real model ids take.
 *
 * The catalog carries slashes ("openai/gpt-oss-120b"), dots ("gpt-5.6"), colons
 * ("...:batch") and plenty of underscores. Everything outside [a-z0-9] folds to
 * a single hyphen, which is lossy on purpose: the page title carries the exact
 * id, the URL only has to be stable and readable.
 */
export function slugify(model: string): string {
  return model
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Groups the flat catalog into the pages worth publishing.
 *
 * COLLISIONS ARE REAL and silently destructive: "gpt-4.1" and "gpt_4_1" slug to
 * the same string, and the second would overwrite the first with no error
 * anywhere. When two model names collide, the one with more providers wins the
 * short URL and the other is dropped rather than published under a URL that
 * lies about which model it describes.
 */
export function modelPages(rows: PriceRow[]): ModelPage[] {
  const byName = new Map<string, PriceRow[]>();
  for (const row of rows) {
    const list = byName.get(row.model);
    if (list) list.push(row);
    else byName.set(row.model, [row]);
  }

  const pages: ModelPage[] = [];
  for (const [name, list] of byName) {
    const rows = [...list].sort((a, b) => a.input - b.input || a.provider.localeCompare(b.provider));
    if (!saysSomething(rows)) continue;
    pages.push({ slug: slugify(name), name, rows, deepRates: hasDeepRates(rows) });
  }

  const bySlug = new Map<string, ModelPage>();
  for (const page of pages) {
    const existing = bySlug.get(page.slug);
    if (!existing || page.rows.length > existing.rows.length) bySlug.set(page.slug, page);
  }
  return [...bySlug.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** "$1.25" for money that reads in dollars, "$0.150" for money that does not. */
export function rate(value: number): string {
  return value >= 1 ? `$${value.toFixed(2)}` : `$${value.toFixed(3)}`;
}

/** "200k" from 200000, because a threshold is read, not calculated. */
export function tokens(count: number): string {
  return count >= 1000 ? `${Math.round(count / 1000)}k` : String(count);
}
