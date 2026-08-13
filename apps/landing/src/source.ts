/**
 * Carrying `?from=` across the boundary between the site and the app.
 *
 * The app already records where an account came from: it reads `?from=` on
 * arrival, keeps it for the tab, and writes it once when the first project is
 * created. One string, given by somebody who then chose to sign up, instead of
 * a script watching everyone who ever loaded a page. That is the whole design,
 * and it is why there is no banner on this site.
 *
 * What was missing is the handover. This site is a different origin, so its
 * storage is not the app's, and every button here pointed at a bare
 * `app.kostlens.com/login`. A visit that arrived from a link with `?from=` and
 * then clicked Start free reached the app carrying nothing, and the account
 * that came out of it was recorded as `direct`. Every free channel was
 * therefore unmeasurable: one post gets comments, another gets none, and the
 * screen that should say which one produced the signup says "direct" for both.
 *
 * Done by REWRITING THE LINKS at load rather than by writing the parameter
 * into twelve href attributes. Twelve copies of the same URL is the shape this
 * repository keeps getting bitten by, and the thirteenth would be written by
 * whoever adds the next button and does not know this exists.
 */

/** The one query parameter this site forwards. The app reads the same name. */
export const SOURCE_PARAM = "from";

/**
 * The API trims and caps at 60 characters. Cutting here too keeps a hand
 * written link from producing a URL that is mostly source and no page.
 */
export const SOURCE_MAX = 60;

/**
 * Session key, held only for this origin. The app keeps its own under the same
 * name, and they never meet: separate origins have separate storage, so the
 * value has to travel in the URL and not in a shared bucket.
 */
export const SOURCE_KEY = "kl_from";

/** The only host worth rewriting a link for. */
export const APP_HOST = "app.kostlens.com";

/**
 * `href` with the source attached, or unchanged when there is nothing to add.
 *
 * NEVER OVERWRITES a source already on the link: one written by hand is more
 * specific than one inherited from the address bar.
 *
 * Absolute web URLs only. A relative one returns unchanged rather than
 * throwing, because this runs in a loop and one malformed link must not stop
 * the rest of the page from being rewritten.
 *
 * The protocol check is not caution, it is a bug this test caught: `mailto:` is
 * a perfectly valid URL, so it parses without complaint and comes back out as
 * `mailto:support@kostlens.com?from=reddit`, which is a broken address in the
 * footer of every page.
 */
export function withSource(href: string, from: string | null | undefined): string {
  const trimmed = (from ?? "").trim().slice(0, SOURCE_MAX);
  if (!trimmed) return href;
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return href;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return href;
  if (url.searchParams.has(SOURCE_PARAM)) return href;
  url.searchParams.set(SOURCE_PARAM, trimmed);
  return url.toString();
}
