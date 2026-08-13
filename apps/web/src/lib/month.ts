/**
 * The month the dashboard is looking at, as a YYYY-MM string.
 *
 * These three live in their own module so they can be TESTED. They used to sit
 * inline in Shell.tsx, and the validator among them was written as
 * `/^d{4}-(0[1-9]|1[0-2])$/`: four literal letter-d characters instead of four
 * digits, because the backslash was lost. No real month ever matched, so the
 * selector rewrote the URL and the screen kept rendering the current month.
 *
 * What made that survive was the FALLBACK. An unparseable month deliberately
 * degrades to the current one instead of blanking the screen, so a validator
 * that rejects everything degrades everything, quietly, and looks exactly like
 * "that month has no data". A screen that fails safe hides the failure.
 *
 * Nothing here touches the DOM or the network on purpose: the test can import
 * it in plain Node, with no browser to fake.
 */

/** Every month the UI accepts. Anything else falls back to the current month. */
export const isMonth = (m: string) => /^\d{4}-(0[1-9]|1[0-2])$/.test(m);

/** "2026-07" to "July 2026", for the header. */
export const monthLabel = (m: string) =>
  new Date(`${m}-15T00:00:00Z`).toLocaleDateString("en-US", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });

/**
 * Moves by whole months. Anchored on the 15th and in UTC because both ends of
 * a month are traps: from the 31st, "minus one month" in local time lands on
 * the 1st or the 3rd depending on the browser's zone, and a date built at
 * midnight can already belong to the previous day for anyone west of UTC.
 */
export const shiftMonth = (m: string, delta: number) => {
  const d = new Date(`${m}-15T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + delta);
  return d.toISOString().slice(0, 7);
};
