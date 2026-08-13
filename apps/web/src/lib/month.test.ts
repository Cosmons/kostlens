import { describe, expect, it } from "vitest";
import { isMonth, monthLabel, shiftMonth } from "./month.js";

/**
 * The first tests in apps/web, written because a one-character bug in the month
 * validator reached production and stayed there: the dashboard's month selector
 * never moved, and the only visible symptom was a screen that looked empty in
 * the way an unused month legitimately looks empty.
 */
describe("isMonth", () => {
  /**
   * The one that matters. The broken version rejected every real month, and no
   * amount of testing malformed input would have caught that: the malformed
   * cases passed, because the broken regex rejected those too.
   */
  it("accepts real months", () => {
    for (const m of ["2026-01", "2026-06", "2026-07", "2026-12", "1999-09", "2100-10"]) {
      expect(isMonth(m), m).toBe(true);
    }
  });

  it("rejects impossible or malformed months", () => {
    for (const m of ["2026-00", "2026-13", "2026-6", "26-06", "2026/06", "2026-06-15", "", "  "]) {
      expect(isMonth(m), m).toBe(false);
    }
  });

  it("rejects a month with anything appended", () => {
    // Anchors are what stop `?month=2026-06'; DROP` from being read as June.
    expect(isMonth("2026-06x")).toBe(false);
    expect(isMonth("x2026-06")).toBe(false);
    expect(isMonth("2026-06\n2026-07")).toBe(false);
  });
});

describe("shiftMonth", () => {
  it("steps one month in each direction", () => {
    expect(shiftMonth("2026-07", -1)).toBe("2026-06");
    expect(shiftMonth("2026-07", 1)).toBe("2026-08");
  });

  it("crosses the year boundary", () => {
    expect(shiftMonth("2026-01", -1)).toBe("2025-12");
    expect(shiftMonth("2025-12", 1)).toBe("2026-01");
  });

  /**
   * February is where a naive "same day, previous month" collapses: the 31st of
   * March minus one month is the 3rd of March, and the screen would jump back
   * to the month it started from. Anchoring on the 15th is what avoids it.
   */
  it("survives the short months", () => {
    expect(shiftMonth("2026-03", -1)).toBe("2026-02");
    expect(shiftMonth("2026-02", 1)).toBe("2026-03");
    expect(shiftMonth("2024-02", -1)).toBe("2024-01");
  });

  it("always returns something the validator accepts", () => {
    let m = "2026-07";
    for (let i = 0; i < 30; i++) {
      m = shiftMonth(m, -1);
      expect(isMonth(m), m).toBe(true);
    }
  });
});

describe("monthLabel", () => {
  it("names the month a person recognizes", () => {
    expect(monthLabel("2026-07")).toBe("July 2026");
    expect(monthLabel("2026-06")).toBe("June 2026");
    expect(monthLabel("2026-01")).toBe("January 2026");
    expect(monthLabel("2025-12")).toBe("December 2025");
  });
});
