import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { APIRoute } from "astro";
import { loadCatalog } from "../prices";
import { modelPages } from "../models";

/**
 * A sitemap generated at build time, with a real <lastmod>.
 *
 * The static file that used to live here had <changefreq> and <priority> on every URL
 * and no <lastmod>. Google has ignored the first two for years (publicly stated) and
 * uses the third, so the sitemap was 100% dead field and 0% signal.
 *
 * The date comes from git: the last commit that touched the page's file. Not the deploy
 * date, which would mark every page as changed every time any one of them did.
 * lastmod is only worth anything while it is true; the moment it becomes an automatic
 * stamp, Google stops believing it.
 */

const appRoot = fileURLToPath(new URL("../../", import.meta.url));

/**
 * Read from the pages FOLDER, never hand-listed.
 *
 * The hand-written version of this list had six entries and the folder had
 * seven: `/pricing/` was missing, so the page with the highest buying intent on
 * the whole site was invisible to the one file whose job is to tell Google what
 * exists. It had a title, it returned 200, it was linked from the nav, and it
 * simply was not here.
 *
 * Nobody forgot it twice, they forgot it once and the list had no way to
 * notice. Same shape as the long-context thresholds that were typed next to a
 * feed that already published them: a list written beside its own source ends
 * up one release behind it.
 */
function pageFiles(dir: string, prefix = ""): { url: string; source: string }[] {
  const out: { url: string; source: string }[] = [];
  for (const entry of readdirSync(join(appRoot, dir), { withFileTypes: true })) {
    if (entry.isDirectory()) {
      out.push(...pageFiles(`${dir}/${entry.name}`, `${prefix}${entry.name}/`));
      continue;
    }
    if (!entry.name.endsWith(".astro")) continue; // sitemap.xml.ts, and any endpoint
    // Not a page anybody should be sent to from a search result.
    if (entry.name === "404.astro") continue;
    // A dynamic route is a template, not a URL: listing it verbatim would
    // publish "/models/[slug]/" to Google. Its real URLs are added below, from
    // the same catalog the pages themselves are generated from.
    if (entry.name.includes("[")) continue;
    const slug = entry.name.replace(/\.astro$/, "");
    out.push({
      url: slug === "index" ? `/${prefix}` : `/${prefix}${slug}/`,
      source: `${dir}/${entry.name}`,
    });
  }
  return out;
}

const PAGES = pageFiles("src/pages").sort((a, b) => a.url.localeCompare(b.url));

/** The file's last commit date, or null if git does not answer. */
function lastModified(sourcePath: string): string | null {
  try {
    const out = execFileSync("git", ["log", "-1", "--format=%cI", "--", sourcePath], {
      cwd: appRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    // No commits for the file (shallow checkout, new file): better no lastmod at all
    // than a wrong one.
    return out ? out.slice(0, 10) : null;
  } catch {
    return null;
  }
}

export const GET: APIRoute = async ({ site }) => {
  const base = (site ?? new URL("https://kostlens.com")).origin;
  const fixed = PAGES.map(({ url, source }) => {
    const data = lastModified(source);
    return `  <url><loc>${base}${url}</loc>${data ? `<lastmod>${data}</lastmod>` : ""}</url>`;
  });

  /**
   * The generated model pages, from the same catalog that generates them.
   *
   * Their lastmod is the catalog dump date rather than a commit date: the file
   * that renders them barely changes, while what they SAY changes whenever a
   * provider moves a price. Stamping them with the template's commit would tell
   * Google they are older than they are.
   */
  const catalog = await loadCatalog();
  const models = modelPages(catalog.models).map(
    ({ slug }) =>
      `  <url><loc>${base}/models/${slug}/</loc><lastmod>${catalog.generatedAt}</lastmod></url>`,
  );

  const urls = [...fixed, ...models].join("\n");

  return new Response(
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`,
    { headers: { "Content-Type": "application/xml; charset=utf-8" } },
  );
};
