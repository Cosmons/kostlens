import { describe, expect, it } from "vitest";
import { buildCsv, csvCell, neutralizeFormula, type CsvColumn } from "./csv.js";

describe("formula injection", () => {
  // The data leaving through this file is NOT ours: `endUserId` arrives on an
  // SDK tag, so the text is chosen by our customer's customer. If it starts
  // with a formula trigger the spreadsheet executes instead of displaying, and
  // the person opening it is the finance side of whoever pays us.
  it.each([
    ["=cmd|'/c calc'!A1", "the Excel classic: runs a command"],
    ["+1+1", "a sum, but the same path serves worse"],
    ["-2+3", "a hyphen fires too"],
    ["@SUM(A1:A9)", "so does an at sign"],
    ["\tSUM(1)", "a tab is a trigger in some versions"],
  ])("neutralises %j (%s)", (dangerous) => {
    expect(neutralizeFormula(dangerous)).toBe(`'${dangerous}`);
  });

  it("leaves an ordinary id alone", () => {
    for (const ok of ["cus_4242", "user@company.com", "Alpha Customer", "123abc"]) {
      expect(neutralizeFormula(ok)).toBe(ok);
    }
  });

  it("an ordinary email gets NO quote: only what STARTS with a trigger", () => {
    // An at sign in the middle is an address, not a formula. Marking everything
    // that contains @ would fill the most common column of all with junk.
    expect(neutralizeFormula("ana@company.com")).toBe("ana@company.com");
    expect(neutralizeFormula("@ana")).toBe("'@ana");
  });
});

describe("format escaping", () => {
  it("doubles quotes instead of breaking the column", () => {
    expect(csvCell('customer "Alpha"')).toBe('"customer ""Alpha"""');
  });

  it("commas and line breaks stay inside the cell", () => {
    // Without the surrounding quotes, a comma in the name would push the value
    // into the wrong column and the cost would show up where the id belongs.
    expect(csvCell("Alpha, Inc")).toBe('"Alpha, Inc"');
    expect(csvCell("line1\nline2")).toBe('"line1\nline2"');
  });

  it("a number does not become text with a formula quote", () => {
    expect(csvCell(12.5)).toBe('"12.5"');
    expect(csvCell(-3)).toBe('"-3"'); // a negative is a number, not a formula
  });

  it("empty and null become an empty cell, not 'undefined'", () => {
    expect(csvCell(null)).toBe('""');
    expect(csvCell(undefined)).toBe('""');
  });
});

describe("whole file", () => {
  interface Row {
    customer: string;
    cost: number;
  }
  const columns: CsvColumn<Row>[] = [
    { header: "Customer", value: (r) => r.customer },
    { header: "Cost (USD)", value: (r) => r.cost },
  ];

  it("header and rows, separated by CRLF", () => {
    const csv = buildCsv(columns, [
      { customer: "cus_1", cost: 12.5 },
      { customer: "cus_2", cost: 0 },
    ]);
    expect(csv).toBe(
      '"Customer","Cost (USD)"\r\n"cus_1","12.5"\r\n"cus_2","0"',
    );
  });

  it("with no rows at all it still produces the header", () => {
    // A truly empty file confuses people: they assume the download failed.
    expect(buildCsv(columns, [])).toBe('"Customer","Cost (USD)"');
  });

  it("the malicious row comes out neutralised in the file, not just in the function", () => {
    const csv = buildCsv(columns, [{ customer: "=1+1", cost: 1 }]);
    expect(csv).toContain(`"'=1+1"`);
    expect(csv).not.toContain('"=1+1"');
  });
});
