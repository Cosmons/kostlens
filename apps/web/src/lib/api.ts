/**
 * Where this visit came from, from a `?from=` on the link that was clicked.
 *
 * Kept in sessionStorage and not in a cookie: it dies with the tab, it is never
 * sent anywhere but to our own signup, and there is nothing to disclose in a
 * banner. That is the whole point of this product's attribution. One string,
 * given by someone who then chose to create an account, instead of a script
 * watching everyone who ever loaded the page.
 *
 * Read at import time because the auth flow rewrites the URL long before the
 * onboarding screen runs.
 */
const SOURCE_KEY = "kl_from";
try {
  const from = new URLSearchParams(window.location.search).get("from");
  if (from && !sessionStorage.getItem(SOURCE_KEY)) {
    sessionStorage.setItem(SOURCE_KEY, from.slice(0, 60));
  }
} catch {
  // Private browsing can refuse storage. Losing the source is not worth an error.
}

/** The recorded source, or undefined when the visit carried none. */
export function signupSource(): string | undefined {
  try {
    return sessionStorage.getItem(SOURCE_KEY) ?? undefined;
  } catch {
    return undefined;
  }
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    credentials: "include",
    headers: init?.body ? { "content-type": "application/json" } : undefined,
    ...init,
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string; detail?: string };
    // A session that expires mid-use would otherwise leave every screen stuck
    // on "couldn't load" with no way back, since nothing else handles 401. The
    // pathname check keeps /login itself from reloading in a loop.
    if (res.status === 401 && !window.location.pathname.startsWith("/login")) {
      // `replace`, so Back does not return to the screen that just lost its
      // session and bounce the person straight out again.
      window.location.replace("/login");
    }
    // `detail` is the sentence written for a person to read ("the key was
    // rejected"); `error` is the code that code compares against. When the
    // sentence exists it wins: "sync_failed" on screen helps nobody fix
    // anything.
    throw new ApiError(res.status, body.detail ?? body.error ?? `HTTP ${res.status}`);
  }
  return res.json() as Promise<T>;
}

/**
 * Money, and never a rounded zero for money that was actually spent.
 *
 * Two decimals is right for almost every number on these screens. It is wrong
 * for the one moment that decides whether anybody trusts this product: the
 * first integration. Somebody wires up the SDK, fires five test calls worth a
 * few hundredths of a cent, opens the dashboard, and every figure says $0.00.
 * The conclusion is "it did not work", and they leave without filing a bug.
 *
 * Measured on 05/08/2026 with a real OpenAI key: 5 calls, $0.00039030 stored,
 * and Overview, Costs, Customers, Requests and Simulator all showed $0.00. The
 * Customers table was the worst of them, printing 96% and 4% beside two
 * identical zeroes, which reads as broken rather than empty.
 *
 * So below a cent, and only there, show enough places to stop being zero. A
 * true zero keeps "$0.00": there is nothing hidden to reveal. Every amount a
 * paying account actually sees is untouched.
 */
export const usd = (n: number) => {
  const abs = Math.abs(n);
  if (abs > 0 && abs < 0.01) {
    // Two meaningful digits, capped at the 8 decimals the database itself
    // stores, so the string still fits a table cell and a chart axis tick.
    const places = Math.min(8, Math.ceil(-Math.log10(abs)) + 1);
    return "$" + n.toFixed(places);
  }
  return "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
};

export const compact = (n: number) => n.toLocaleString("en-US");
