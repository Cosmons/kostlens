import { describe, expect, it } from "vitest";
import {
  fetchAnthropicUsage,
  fetchClaudeCodeUsage,
  fetchCursorUsage,
  fetchGitHubCopilotUsage,
  fetchOpenAIUsage,
} from "./providers.js";
import { timeoutFetch } from "./timeout-fetch.js";

/**
 * Provider connections, against the REAL vendor APIs, with a deliberately
 * invalid key.
 *
 * Every other test in this repository feeds these functions a fake `fetch`, so
 * all of them would keep passing if OpenAI moved the endpoint, renamed a header
 * or changed how a refusal comes back. That gap is the one thing standing
 * between "connect an admin key" and a customer, and it is the reason this
 * product could not be sold with a straight face until now.
 *
 * WHAT A BAD KEY PROVES, which is most of it:
 *
 *   - the host resolves and answers, so the URL still exists
 *   - the vendor UNDERSTOOD the request well enough to reject the credential
 *     rather than reject the shape: a 400 would mean our parameters are wrong,
 *     a 404 that the path moved, and both are our bug, not the key's
 *   - the refusal reaches syncConnection as a thrown Error carrying the status,
 *     which is what turns into a sentence on the customer's screen instead of a
 *     silent import of zero rows
 *
 * WHAT IT DOES NOT PROVE: reading a SUCCESSFUL response. That needs real usage
 * on a real account, so it is left to the recorded-shape tests in
 * connectors.test.ts.
 *
 * NOT part of the normal suite: it depends on four companies being up, and a
 * vendor outage must never look like a broken build. Run it deliberately:
 *
 *   LIVE_PROVIDERS=1 yarn workspace @kostlens/connectors test
 *
 * Worth running before a launch, and whenever a vendor announces an API change.
 */

const live = process.env.LIVE_PROVIDERS === "1";

/**
 * Shaped like a real key and belonging to nobody.
 *
 * Not a random string: several of these APIs check the format before checking
 * the secret, and a malformed value would earn a 400 that we would then have to
 * tell apart from a 400 caused by our own parameters. The whole point is to
 * reach the AUTHENTICATION layer.
 */
const DEAD_KEY = `sk-admin-${"0".repeat(48)}`;
const SINCE = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);

/**
 * `timeoutFetch` is a FACTORY, not a fetch: it takes a deadline and RETURNS the
 * fetch. Passing the factory itself is the first mistake this file made, and it
 * failed in the most misleading way available. The connectors read `res.ok` on
 * a function, got undefined, and threw "HTTP undefined" for all five providers
 * in under two seconds, which reads exactly like four vendors refusing at once.
 */
const net = timeoutFetch();

/** The statuses that mean "we were understood, and the credential was refused". */
const REFUSED = [401, 403];

async function refusalStatus(call: () => Promise<unknown>): Promise<number> {
  try {
    await call();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const status = Number(/HTTP (\d{3})/.exec(message)?.[1]);
    if (Number.isFinite(status)) return status;
    // A message with no status is a network or parsing failure, and the point
    // of the assertion below is that it should never be one of those.
    throw new Error(`expected an HTTP status in the error, got: ${message}`);
  }
  throw new Error("the call SUCCEEDED with a dead key, which is worse than any failure");
}

describe.skipIf(!live)("provider connections, live, with a dead key", () => {
  it("OpenAI answers the organization usage endpoint and refuses the key", async () => {
    const status = await refusalStatus(() => fetchOpenAIUsage(net, DEAD_KEY, SINCE));
    expect(REFUSED, `OpenAI answered ${status}`).toContain(status);
  }, 30_000);

  it("Anthropic answers the usage report endpoint and refuses the key", async () => {
    const status = await refusalStatus(() => fetchAnthropicUsage(net, DEAD_KEY, SINCE));
    expect(REFUSED, `Anthropic answered ${status}`).toContain(status);
  }, 30_000);

  it("Anthropic answers the Claude Code report too", async () => {
    // A different path on the same host, and it has its own way of being wrong:
    // the Claude Code report was added later and is the one most likely to move.
    const status = await refusalStatus(() => fetchClaudeCodeUsage(net, DEAD_KEY, SINCE));
    expect(REFUSED, `Claude Code report answered ${status}`).toContain(status);
  }, 30_000);

  it("Cursor accepts the Basic-auth shape and refuses the key", async () => {
    // Cursor is the odd one: the admin key goes in as the Basic-auth USER with
    // an empty password. Get that wrong and the failure looks identical to a
    // wrong key, which is exactly the confusion this test exists to prevent.
    const status = await refusalStatus(() => fetchCursorUsage(net, DEAD_KEY, SINCE));
    expect(REFUSED, `Cursor answered ${status}`).toContain(status);
  }, 30_000);

  it("GitHub answers the billing endpoint and refuses the token", async () => {
    const status = await refusalStatus(() =>
      fetchGitHubCopilotUsage(net, DEAD_KEY, "github", SINCE),
    );
    // GitHub answers 401 for a bad token and 403 when the token is fine but
    // lacks admin:org. Both are honest refusals; a 404 would mean the path
    // moved, and that is ours to fix.
    expect(REFUSED, `GitHub answered ${status}`).toContain(status);
  }, 30_000);
});

describe("the test's own guard", () => {
  it("treats a call that SUCCEEDS with a dead key as a failure", async () => {
    // Without this, a connector rewritten to swallow errors and return [] would
    // make every test above pass by never throwing at all.
    await expect(refusalStatus(async () => [])).rejects.toThrow(/SUCCEEDED with a dead key/);
  });

  it("refuses to accept a network failure as a refusal", async () => {
    await expect(
      refusalStatus(async () => {
        throw new Error("fetch failed");
      }),
    ).rejects.toThrow(/expected an HTTP status/);
  });
});
