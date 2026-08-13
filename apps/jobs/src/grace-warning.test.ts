import { describe, expect, it } from "vitest";
import { DOWNGRADE_GRACE_DAYS } from "@kostlens/shared";
import { WARN_BEFORE_DAYS, graceBody } from "./grace-warning.js";

const DAY_MS = 24 * 60 * 60 * 1000;

describe("grace-period warning window", () => {
  // The whole rule is date arithmetic, and getting a sign wrong here sends the
  // email after the data was deleted, which is worse than not sending it.
  const downgradedAt = new Date("2026-07-01T00:00:00Z");
  const graceEnds = new Date(downgradedAt.getTime() + DOWNGRADE_GRACE_DAYS * DAY_MS);
  const warnFrom = new Date(graceEnds.getTime() - WARN_BEFORE_DAYS * DAY_MS);

  const inside = (now: Date) => now >= warnFrom && now < graceEnds;

  it("does not warn on the day of the downgrade", () => {
    expect(inside(downgradedAt)).toBe(false);
  });

  it("does not warn a day before the window opens", () => {
    expect(inside(new Date(warnFrom.getTime() - DAY_MS))).toBe(false);
  });

  it("warns when the window opens", () => {
    expect(inside(warnFrom)).toBe(true);
  });

  it("still warns on the eve of the deadline", () => {
    expect(inside(new Date(graceEnds.getTime() - DAY_MS))).toBe(true);
  });

  it("stops warning once the grace period is over", () => {
    // A warning about something that already happened frightens, it does not help.
    expect(inside(graceEnds)).toBe(false);
    expect(inside(new Date(graceEnds.getTime() + DAY_MS))).toBe(false);
  });

  it("gives at least a week to react", () => {
    expect(graceEnds.getTime() - warnFrom.getTime()).toBe(WARN_BEFORE_DAYS * DAY_MS);
    expect(WARN_BEFORE_DAYS).toBeGreaterThanOrEqual(7);
  });
});

describe("warning copy", () => {
  const body = graceBody({
    previousPlan: "scale",
    plan: "free",
    downgradedAt: new Date("2026-07-01T00:00:00Z"),
    graceEnds: new Date("2026-07-31T00:00:00Z"),
  });

  it("says which plan to which, with both windows", () => {
    expect(body).toContain("Scale");
    expect(body).toContain("Free");
    expect(body).toContain("395-day");
    expect(body).toContain("7-day");
  });

  it("states the deadline", () => {
    expect(body).toContain("2026-07-31");
  });

  it("says what is NOT lost, which is half the message", () => {
    // Without this sentence the customer reads "I am going to lose everything"
    // and the fright is bigger than the problem: charts and per-customer cost are
    // never deleted.
    expect(body).toContain("NOT affected");
    expect(body).toMatch(/charts|monthly totals|per-customer/);
  });

  it("says what to do to avoid it", () => {
    expect(body).toMatch(/reactivating/i);
    expect(body).toMatch(/failed card/i);
  });

  it("uses no typographic punctuation", () => {
    // By character code, not by the literal character: written out literally, a
    // sweep that swaps em dashes for hyphens rewrites the TEST line too, and it
    // then demands that the body contain no hyphen at all. The deadline date has
    // two. The test dies quietly on the day it was supposed to catch something.
    expect(body).not.toMatch(/[\u2013\u2014\u2018\u2019\u201C\u201D\u2026]/);
  });
});
