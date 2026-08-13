import { buildCsv, type CsvColumn } from "@kostlens/shared";

export type { CsvColumn };

/**
 * Downloads the table currently on screen, as CSV.
 *
 * Done in the browser on purpose, with the data the page already fetched: it
 * adds no route, makes no new query and cannot get slow with volume, because
 * it exports exactly the rows the person is looking at. A full account export
 * ("give me everything you have on me") is a different problem, a privacy one,
 * and is still handled on request.
 *
 * The last step of a cost tool's job is the number reaching the spreadsheet of
 * whoever approves the budget, and that person is almost never the one who
 * opens the dashboard.
 *
 * Assembling the file (escaping, formula neutralisation) lives in
 * @kostlens/shared, where it has tests. Only the DOM part stays here.
 */
export function downloadCsv<T>(filename: string, columns: CsvColumn<T>[], rows: T[]): void {
  // The BOM is what makes Excel open accented characters correctly. Without it,
  // "Café" becomes "CafÃ©" and the spreadsheet arrives broken.
  const blob = new Blob(["﻿" + buildCsv(columns, rows)], {
    type: "text/csv;charset=utf-8;",
  });

  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

/** Date suffix in the filename: two exports never overwrite each other. */
export function csvName(base: string): string {
  return `kostlens-${base}-${new Date().toISOString().slice(0, 10)}.csv`;
}
