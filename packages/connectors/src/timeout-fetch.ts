/**
 * `fetch` with a deadline. Node's `fetch` has no timeout at all: an API that
 * accepts the connection and never answers leaves the call hanging until the
 * system's TCP stack gives up, which takes minutes.
 *
 * That matters more than it looks because of where these calls run. The job
 * pass is sequential: alerts, budgets, backfill, connection sync, retention
 * purge. One hanging connection blocks the whole pass, and systemd does not
 * start the next run until the previous one finishes. In other words: one slow
 * provider belonging to ONE customer holds up the budget alert for EVERYONE.
 *
 * The code already isolated each connection against ERRORS ("a revoked key
 * must not freeze everyone else's import"). It did not isolate against
 * silence, which is the most common failure mode of an API under load.
 */

/** A single call. Generous: a usage report is a heavy query. */
export const CALL_TIMEOUT_MS = 30_000;

/**
 * Ceiling for the whole set. The GitHub connector makes one request PER DAY,
 * up to 45. With a per-call timeout only, the worst case would still be 22
 * minutes blocking the rest of the pass, so the whole round has a deadline too.
 */
export const TOTAL_TIMEOUT_MS = 120_000;

/**
 * A `fetch` that gives up after `ms`, preserving any signal already there.
 *
 * `impl` exists so tests can inject a call that never answers, which is the
 * only way to verify a deadline without depending on the network. Without it
 * the test would pass by resolving DNS for a fake domain, that is, it would
 * pass for the wrong reason.
 */
export function timeoutFetch(ms: number = CALL_TIMEOUT_MS, impl: typeof fetch = fetch): typeof fetch {
  return ((input: RequestInfo | URL, init?: RequestInit) => {
    // A signal coming from outside (the total deadline) has to keep applying:
    // whichever aborts first, aborts.
    const signal = init?.signal
      ? AbortSignal.any([init.signal, AbortSignal.timeout(ms)])
      : AbortSignal.timeout(ms);
    return impl(input, { ...init, signal });
  }) as typeof fetch;
}

/** A deadline error becomes a message people understand, not "AbortError". */
export function describeFetchError(error: unknown, provider: string): string {
  const name = error instanceof Error ? error.name : "";
  if (name === "TimeoutError" || name === "AbortError") {
    return `${provider}: no answer within ${Math.round(CALL_TIMEOUT_MS / 1000)}s. The provider is slow or down; the next scheduled sync retries.`;
  }
  return error instanceof Error ? error.message : `${provider}: request failed`;
}
