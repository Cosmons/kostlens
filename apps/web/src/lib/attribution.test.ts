import { describe, expect, it } from "vitest";
import { readGap } from "./attribution.js";

const gap = (
  total: number,
  unattributed: number,
  previousTotal: number | null = null,
  previousUnattributed: number | null = null,
) => ({ total, unattributed, previousTotal, previousUnattributed });

describe("when the unattributed box speaks", () => {
  it("speaks at the level, with or without a window to compare against", () => {
    expect(readGap(gap(100, 6)).show).toBe(true);
    expect(readGap(gap(100, 6, 100, 6)).show).toBe(true);
  });

  it("stays quiet on the few cents every project has", () => {
    // 0.4% every day is the line people stop seeing, which costs the reading of
    // the day it says sixty percent.
    expect(readGap(gap(1000, 4)).show).toBe(false);
  });

  /**
   * The creep, and the reason the level is not the only way in. Raised by
   * a reader: the gap grows on its own every time somebody ships a call
   * path that forgets to pass the id, and at that point it is still far below
   * the floor.
   */
  it("speaks below the floor when the share rose a point since the window before", () => {
    const reading = readGap(gap(1000, 14, 1000, 4));
    expect(reading.show).toBe(true);
    expect(reading.moved).toBe(true);
    // And it must be the OLD share on screen, not the old dollars: the two
    // windows can differ in size, and 4 dollars against 14 reads as a rise even
    // when the share fell.
    expect(reading.previousShare).toBeCloseTo(0.004);
  });

  it("stays quiet on a drift too small to be a regression", () => {
    // 1.5% to 1.8% is neither the level nor a point, so nothing appears. It
    // will cross the floor on its own if it keeps going.
    expect(readGap(gap(1000, 18, 1000, 15)).show).toBe(false);
  });

  it("does not read a rise out of a previous window with no spend", () => {
    // A project's first month. 0/0 is not zero percent, it is no answer.
    const reading = readGap(gap(1000, 14, 0, 0));
    expect(reading.previousShare).toBeNull();
    expect(reading.show).toBe(false);
    expect(reading.moved).toBe(false);
  });

  it("does not read a rise out of an absent comparison", () => {
    // What an unbounded period returns, and what an older API returns during a
    // deploy. Both have to leave the level rule working on its own.
    expect(readGap(gap(1000, 14)).show).toBe(false);
    expect(readGap(gap(1000, 60)).show).toBe(true);
  });

  it("prints the direction when the share fell", () => {
    // The box is open because 3% is over the floor. Someone who fixed a tagging
    // bug last week should see that it worked, not just today's number.
    const reading = readGap(gap(1000, 30, 1000, 80));
    expect(reading.show).toBe(true);
    expect(reading.moved).toBe(true);
    expect(reading.previousShare).toBeGreaterThan(reading.share);
  });

  it("says nothing about a move that is not one", () => {
    expect(readGap(gap(1000, 60, 1000, 60.5)).moved).toBe(false);
  });

  it("survives a period with no spend at all", () => {
    const reading = readGap(gap(0, 0, 1000, 500));
    expect(reading.show).toBe(false);
    expect(reading.share).toBe(0);
  });
});
