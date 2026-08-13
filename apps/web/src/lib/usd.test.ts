import { describe, expect, it } from "vitest";
import { usd } from "./api.js";

/**
 * The money formatter, pinned at both ends.
 *
 * The sub-cent behaviour exists because of a real first-run failure: five test
 * calls costing $0.00039030 rendered as "$0.00" on every screen, which reads as
 * "the integration did not work". The two-decimal behaviour above a cent has to
 * stay byte-identical, because it is what every paying account sees and it feeds
 * chart axes and table columns that are aligned on width.
 */
describe("usd", () => {
  it("keeps two decimals for anything a paying account sees", () => {
    expect(usd(0)).toBe("$0.00");
    expect(usd(0.01)).toBe("$0.01");
    expect(usd(1)).toBe("$1.00");
    expect(usd(49)).toBe("$49.00");
    expect(usd(1234.5)).toBe("$1,234.50");
    expect(usd(1234.567)).toBe("$1,234.57");
  });

  it("stops rounding real spend down to zero", () => {
    // The exact figure the smoke test produced against a real OpenAI key.
    expect(usd(0.0003903)).toBe("$0.00039");
    // The cheaper of the two customers in that same run: still not zero.
    expect(usd(0.0000144)).toBe("$0.000014");
  });

  it("separates two amounts that used to print identically", () => {
    // 26x apart, and both were "$0.00" beside a 96% and a 4%.
    expect(usd(0.0003759)).not.toBe(usd(0.0000144));
  });

  it("never returns more decimals than the database stores", () => {
    expect(usd(0.000000001)).toBe("$0.00000000");
  });

  it("handles negative amounts, which the simulator prints as deltas", () => {
    expect(usd(-12.5)).toBe("$-12.50");
    expect(usd(-0.0003903)).toBe("$-0.00039");
  });
});
