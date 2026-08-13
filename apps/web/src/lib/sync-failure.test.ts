import { describe, expect, it } from "vitest";
import { syncFailureAdvice } from "./sync-failure.js";

/**
 * The strings here are the real ones. Every message this function will ever
 * see is thrown by a named function in @kostlens/connectors, so a test written
 * against invented text would pass while the screen stayed silent.
 */
describe("syncFailureAdvice", () => {
  it("tells the customer to replace a key the provider refused", () => {
    for (const real of [
      "OpenAI usage API: HTTP 401",
      "Anthropic usage API: HTTP 403",
      "Cursor admin API: HTTP 401",
      "GitHub billing API: HTTP 403",
      "Claude Code analytics API: HTTP 401",
    ]) {
      expect(syncFailureAdvice(real)).toContain("paste a new");
    }
  });

  it("does NOT send anyone to the key field for a fault that is not theirs", () => {
    // The whole point of separating these: a 500 looks identical to a 401 in
    // the table, and only one of them is worth interrupting a day for.
    expect(syncFailureAdvice("OpenAI usage API: HTTP 503")).toContain("retries on its own");
    expect(syncFailureAdvice("OpenAI usage API: HTTP 503")).not.toContain("paste a new");
    expect(syncFailureAdvice("Anthropic usage API: HTTP 429")).toContain("rate limiting");
  });

  it("says nothing rather than guess", () => {
    // A network failure carries no status, and there is no honest advice for
    // it. The stored line is still shown above; this only adds to it.
    expect(syncFailureAdvice("fetch failed")).toBeNull();
    expect(syncFailureAdvice("GitHub connection is missing the organization")).toBeNull();
  });

  it("does not read a status out of the middle of another number", () => {
    // The guard that would silently disappear if \b were dropped: a key named
    // in the error, or an id, must not be mistaken for a status code.
    expect(syncFailureAdvice("Cursor admin API: HTTP 4011")).toBeNull();
    expect(syncFailureAdvice("imported 401 rows")).toBeNull();
  });
});
