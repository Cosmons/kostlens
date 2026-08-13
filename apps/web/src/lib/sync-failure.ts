/**
 * What a failed provider sync means, for the person who has to fix it.
 *
 * What we STORE is what the provider answered, and that is deliberate:
 * "OpenAI usage API: HTTP 401" is the truth, it is what support needs on a
 * ticket, and rewriting it into something friendlier at write time would
 * destroy the only evidence of what actually happened. The screen keeps
 * showing it for the same reason.
 *
 * But a status code answers "what broke", and whoever is reading that row is
 * asking "what do I do". Those are different questions, and only a handful of
 * codes carry an action at all: two of them mean go and fix something, the
 * rest mean wait, because the sync retries by itself and telling somebody to
 * act on a 503 sends them hunting a fault that was never theirs.
 *
 * Anything unrecognised returns null rather than a guess. A sentence invented
 * for an error nobody has classified is worse than the raw line above it,
 * which at least is true.
 *
 * It lives in its own module, like month.ts and for the same reason: it is
 * three regexes, and a regex that quietly stops matching degrades into
 * "no advice available", which looks exactly like a healthy connection with
 * nothing to say. That failure is invisible without a test.
 */
export function syncFailureAdvice(error: string): string | null {
  // 401 and 403 are one situation from the customer's side. Whether the key
  // was revoked or never had the right scope, the fix is the same key field.
  if (/HTTP 40[13]\b/.test(error)) {
    return (
      "The provider rejected the key. Most often it was rotated or revoked: paste a new " +
      "admin key below and the next sync backfills the days that were missed."
    );
  }
  if (/HTTP 429\b/.test(error)) {
    return "The provider is rate limiting us. This retries on its own.";
  }
  if (/HTTP 5\d\d\b/.test(error)) {
    return "The provider is failing, not your key. This retries on its own.";
  }
  return null;
}
