import { describe, expect, it } from "vitest";
import { PLANS, retentionDaysFor, retentionFloorDay } from "./plans.js";

/**
 * Date arithmetic with money on top of it: the floor decides what the customer
 * SEES, so getting it wrong either gives away for free the history a paid plan
 * buys, or hides from a free account the month it is living in. Both mistakes
 * are silent, because the screen answers normally, just for the wrong period.
 *
 * Tested with a fixed `now` rather than today's date, because the interesting
 * behaviour depends on WHICH DAY of the month it is.
 */
describe("read floor by plan", () => {
  const day29 = new Date("2026-07-29T10:00:00Z");
  const day3 = new Date("2026-07-03T10:00:00Z");

  it("never cuts the current month, even when the window is shorter than it", () => {
    // Seven days counted backwards would land on 22 July. With that as the
    // floor, a free account could not add up its own month: budget, projection
    // and invoice reconciliation would stop answering, and the alert would
    // start quoting a total the screen does not show.
    expect(retentionFloorDay(PLANS.free.retentionDays, day29)).toBe("2026-07-01");
  });

  it("uses the plan window when it reaches back before the current month", () => {
    // Early in the month seven days back reach into the previous month, and
    // there the window decides, otherwise the 3rd would show only three days.
    expect(retentionFloorDay(PLANS.free.retentionDays, day3)).toBe("2026-06-26");
  });

  it("keeps the upgrade trigger: a closed month falls out of the window", () => {
    // What Free loses is the question that only exists once a month is closed.
    expect(retentionFloorDay(PLANS.free.retentionDays, day29) > "2026-06-30").toBe(true);
  });

  it("changes nothing on paid plans: 90 and 395 days already predate the current month", () => {
    expect(retentionFloorDay(PLANS.pro.retentionDays, day29)).toBe("2026-04-30");
    expect(retentionFloorDay(PLANS.scale.retentionDays, day29)).toBe("2025-06-29");
  });
});

describe("downgrade grace period", () => {
  const downgradedAt = new Date("2026-07-01T00:00:00Z");

  it("keeps the larger window while the grace period runs", () => {
    // A declined card must not destroy data, and keeping what the person
    // cannot see would be half a promise: during the grace period they still
    // READ the old period.
    const now = new Date("2026-07-20T00:00:00Z");
    expect(retentionDaysFor("free", "pro", downgradedAt, now)).toBe(PLANS.pro.retentionDays);
  });

  it("applies the new window once the grace period expires", () => {
    const now = new Date("2026-08-05T00:00:00Z");
    expect(retentionDaysFor("free", "pro", downgradedAt, now)).toBe(PLANS.free.retentionDays);
  });

  it("never shrinks because of an upgrade", () => {
    // Upgrading also records previousPlan. If the rule looked only at the
    // previous plan, subscribing to Pro from Free would CUT the history of
    // someone who just paid, through the very line that exists to protect it.
    const now = new Date("2026-07-10T00:00:00Z");
    expect(retentionDaysFor("pro", "free", downgradedAt, now)).toBe(PLANS.pro.retentionDays);
  });
});
