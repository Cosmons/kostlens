import { describe, expect, it } from "vitest";
import { SOURCE_MAX, withSource } from "./source";

describe("carrying the source to the app", () => {
  it("keeps the parameters the link already had", () => {
    // `mode=signup` decides which form the app opens on. Losing it to make room
    // for attribution would trade a signup for a measurement of one.
    const out = withSource("https://app.kostlens.com/login?mode=signup", "reddit-llmdevs");
    expect(out).toContain("mode=signup");
    expect(out).toContain("from=reddit-llmdevs");
  });

  it("adds the source to a link with no query at all", () => {
    expect(withSource("https://app.kostlens.com/login", "hn")).toBe(
      "https://app.kostlens.com/login?from=hn",
    );
  });

  it("leaves a source that was written by hand", () => {
    // A link built for one campaign is more specific than whatever is in the
    // address bar of the page it happens to be rendered on.
    const href = "https://app.kostlens.com/login?from=newsletter";
    expect(withSource(href, "reddit")).toBe(href);
  });

  it("changes nothing when the visit carried no source", () => {
    const href = "https://app.kostlens.com/login?mode=signup";
    expect(withSource(href, null)).toBe(href);
    expect(withSource(href, undefined)).toBe(href);
    expect(withSource(href, "")).toBe(href);
    expect(withSource(href, "   ")).toBe(href);
  });

  it("caps the source at the length the API stores", () => {
    // The API trims to 60. A longer value here would produce a link whose tail
    // is silently discarded on the other side, so two different campaigns could
    // land as the same string.
    const out = new URL(withSource("https://app.kostlens.com/login", "x".repeat(200)));
    expect(out.searchParams.get("from")).toHaveLength(SOURCE_MAX);
  });

  it("encodes a source that would otherwise break the link", () => {
    const out = new URL(withSource("https://app.kostlens.com/login", "a b&c=d"));
    // Read back through the parser, because what matters is that the app
    // receives the string that was sent, not how it was spelled on the wire.
    expect(out.searchParams.get("from")).toBe("a b&c=d");
    expect(out.searchParams.get("c")).toBeNull();
  });

  it("returns a malformed link untouched instead of throwing", () => {
    // This runs in a loop over every anchor on the page. One bad href must not
    // stop the buttons after it from being rewritten.
    expect(withSource("/pricing/", "reddit")).toBe("/pricing/");
    expect(withSource("mailto:support@kostlens.com", "reddit")).toBe(
      "mailto:support@kostlens.com",
    );
  });
});
