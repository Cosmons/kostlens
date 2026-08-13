import { describe, expect, it } from "vitest";
import { safeRedirectPath } from "./redirect.js";

describe("safeRedirectPath", () => {
  it("lets an internal path through, which is the reason it exists", () => {
    // The real case: a team invite. Without this the person creates an account
    // and never returns to the link, ending up in an empty organization of
    // their own.
    expect(safeRedirectPath("/accept-invite?id=abc-123")).toBe("/accept-invite?id=abc-123");
    expect(safeRedirectPath("/p/1/settings")).toBe("/p/1/settings");
    expect(safeRedirectPath("/")).toBe("/");
  });

  it("refuses an absolute address", () => {
    // Letting one through would turn the login page into an open redirector.
    expect(safeRedirectPath("https://evil.example/phish")).toBeNull();
    expect(safeRedirectPath("http://evil.example")).toBeNull();
    expect(safeRedirectPath("javascript:alert(1)")).toBeNull();
  });

  it("rejects both shapes that START with a slash and still leave the site", () => {
    // The exact point of the test: both pass "startsWith('/')" and the browser
    // treats both as absolute. Requiring only the leading slash would be a
    // guard that looks right and guards nothing.
    expect(safeRedirectPath("//evil.example/phish")).toBeNull();
    expect(safeRedirectPath("/\\evil.example")).toBeNull();
  });

  it("treats absence and junk as 'no destination', never as an error", () => {
    // The parameter is optional: someone landing on login directly has no
    // `next` at all.
    expect(safeRedirectPath(null)).toBeNull();
    expect(safeRedirectPath(undefined)).toBeNull();
    expect(safeRedirectPath("")).toBeNull();
    expect(safeRedirectPath("accept-invite")).toBeNull();
  });
});
