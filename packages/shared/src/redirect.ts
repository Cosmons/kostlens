/**
 * Where a sign-in screen is allowed to send someone after login.
 *
 * It exists because of team invitations: the invite screen sends whoever has
 * no account yet to the login page with `?next=` pointing back at the link,
 * and login needs that value to return the person to the team. The parameter
 * comes from the address bar, so it is text anyone can write.
 *
 * Why this is a security guard and not a navigation detail: if an absolute
 * address got through, login would become an open redirector. The link would
 * start at kostlens.com, which is exactly what makes someone trust it and type
 * their password, and it would end at the site of whoever wrote the link. That
 * is the classic phishing shape against any product with a login, and the
 * legitimate domain at the start of the URL is what sells the lie.
 *
 * Requiring the leading slash is not enough: `//other.com` and `/\other.com`
 * are absolute to the browser despite starting with `/`. Both are blocked
 * explicitly, and that is why this function lives here with tests instead of
 * being a loose line inside the component.
 *
 * @returns the path when it is internal; `null` when it is not (the caller
 * falls back to its own default destination).
 */
export function safeRedirectPath(raw: string | null | undefined): string | null {
  if (!raw || !raw.startsWith("/")) return null;
  if (raw.startsWith("//") || raw.startsWith("/\\")) return null;
  return raw;
}
