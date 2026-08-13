import { describe, expect, it } from "vitest";
import { daysInMonthUtc, projectMonthUsd } from "./projection.js";

describe("projectMonthUsd", () => {
  it("extrapolates from the days that have FINISHED, not from today", () => {
    /**
     * Day 11 of a 30-day month: 10 finished days worth $100, plus $3 so far
     * today. The old version divided $103 by 11 and projected $280.91, because
     * a partial day counted as a whole one. Ten finished days at $10 project
     * $300.
     */
    expect(projectMonthUsd(103, 100, 11, 30)).toEqual({ usd: 300, ready: true });
  });

  it("is NOT ready in the first two days", () => {
    // One sample stretched across a month, printed to the cent, is a promise
    // the data cannot keep. The flag lets the screen say "too early".
    expect(projectMonthUsd(44.03, 0, 1, 31).ready).toBe(false);
    expect(projectMonthUsd(90, 44.03, 2, 31).ready).toBe(false);
  });

  it("still returns a NUMBER when it is not ready, and that is the whole point", () => {
    /**
     * The regression this file exists to prevent.
     *
     * The first version returned `null` here. Honest shape, breaking change:
     * the dashboard and the API ship together but the BROWSERS do not, and
     * every tab left open across that deploy was still running a bundle that
     * called `usd(projectedUsd)`. They all hit the error boundary at once.
     *
     * So the field stays a number forever, and the news travels in a field an
     * older bundle can ignore. Responses only grow.
     */
    for (const p of [
      projectMonthUsd(44.03, 0, 1, 31),
      projectMonthUsd(90, 44.03, 2, 31),
      projectMonthUsd(0, 0, 0, 31),
      projectMonthUsd(0, 0, 1, 31),
    ]) {
      expect(typeof p.usd).toBe("number");
      expect(Number.isFinite(p.usd)).toBe(true);
    }
  });

  it("keeps the OLD arithmetic while it is not ready, so an old bundle is unchanged", () => {
    // $44.03 on day 1 of a 31-day month rendered $1,364.93 yesterday. A current
    // bundle shows the em dash; one from before the flag renders what it always
    // rendered rather than a zero that reads as "you spent nothing".
    expect(projectMonthUsd(44.03, 0, 1, 31).usd).toBe(1364.93);
  });

  it("starts projecting on day 3, off the two days that ended", () => {
    expect(projectMonthUsd(150, 100, 3, 30)).toEqual({ usd: 1500, ready: true });
  });

  it("returns the actual total for a complete month, unrounded", () => {
    // Used to expect 123.46. The API stopped rounding to cents on 05/08/2026,
    // because doing it here deleted any month worth less than half a cent: a
    // real $0.00039030 arrived in the browser as 0 and every card said $0.00.
    // Cents are a PRESENTATION choice and usd() still makes it, so this reads
    // $123.46 on screen either way.
    expect(projectMonthUsd(123.456, 123.456, 30, 30)).toEqual({ usd: 123.456, ready: true });
  });

  it("never projects LESS than what is already spent", () => {
    // Two quiet days, then a spike today. Extrapolating the quiet days alone
    // would print a projected total below the month-to-date sitting in the card
    // next to it, and two numbers contradicting each other on the same row cost
    // more trust than a rough estimate.
    expect(projectMonthUsd(900, 10, 3, 30).usd).toBe(900);
  });

  it("does not divide by zero on day 0", () => {
    expect(projectMonthUsd(5, 0, 0, 30)).toEqual({ usd: 5, ready: false });
  });

  it("rounds off float noise without deleting real money", () => {
    // 10/3*31 is 103.33333333333333 in binary floating point, and that string
    // has no business landing in a JSON response. Eight decimals is what
    // numeric(14,8) holds, so the noise goes and the value does not.
    expect(projectMonthUsd(10, 10, 4, 31).usd).toBe(103.33333333);
  });

  it("keeps a month worth a fraction of a cent, which is why any of this changed", () => {
    // The exact figure five real OpenAI calls produced. Under the old cent
    // rounding this was 0, and 0 is what the whole dashboard printed.
    expect(projectMonthUsd(0.0003903, 0.0003903, 30, 30).usd).toBe(0.0003903);
  });
});

describe("daysInMonthUtc", () => {
  it("knows month lengths", () => {
    expect(daysInMonthUtc(2026, 7)).toBe(31);
    expect(daysInMonthUtc(2026, 6)).toBe(30);
    expect(daysInMonthUtc(2028, 2)).toBe(29); // leap year
  });
});
