/**
 * CSV assembly. It lives here, and not in the dashboard app, because escaping
 * is the part that needs tests and the dashboard has no suite. The download
 * itself (Blob, click) is DOM and stays there.
 */

/**
 * Cells that Excel and Google Sheets treat as a FORMULA.
 *
 * This is not a nicety. `endUserId` is text our customer's customer controls:
 * it arrives through an SDK tag and ends up in the spreadsheet. An id like
 * `=cmd|'/c calc'!A1` becomes a command when the file opens. The attack has a
 * name (CSV formula injection) and the victim is our customer's finance
 * person, who only wanted to sum a column.
 *
 * The leading single quote is what the spreadsheet reads as "this is text",
 * and it does not show up in the cell. `\t` and `\r` are on the list because
 * they also work as triggers in some versions of Excel.
 */
const FORMULA_TRIGGER = /^[=+\-@\t\r]/;

export function neutralizeFormula(text: string): string {
  return FORMULA_TRIGGER.test(text) ? `'${text}` : text;
}

/** One finished cell: formula neutralised and quotes escaped. */
export function csvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '""';
  const text = typeof value === "number" ? String(value) : neutralizeFormula(value);
  // Doubled double quotes: that is how the format escapes itself.
  return `"${text.replace(/"/g, '""')}"`;
}

export interface CsvColumn<T> {
  header: string;
  value: (row: T) => string | number | null | undefined;
}

/** The whole file, with CRLF, which is what Excel expects. */
export function buildCsv<T>(columns: CsvColumn<T>[], rows: T[]): string {
  return [
    columns.map((c) => csvCell(c.header)).join(","),
    ...rows.map((row) => columns.map((c) => csvCell(c.value(row))).join(",")),
  ].join("\r\n");
}
