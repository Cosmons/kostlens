/**
 * Invoice projection.
 *
 * Deliberately boring arithmetic: a projection people can reproduce on a napkin
 * builds more trust than a clever one they cannot. Smarter methods (7-day
 * weighted, seasonality) are deliberately not built.
 *
 * Two rules make the boring version honest, and both were added after seeing
 * the number on day 1 of a real month: $44.03 spent, "$1,364.92" projected, to
 * the cent. Arithmetically correct, and a certainty that does not exist.
 *
 * 1. TODAY DOES NOT VOTE. Today is a partial day being divided as if it were a
 *    whole one, so it drags the average down every single time. The bias has a
 *    direction, and it is the dangerous one: a projected invoice that reads low
 *    is what someone budgets against. So the average is taken over the days
 *    that have FINISHED.
 *
 * 2. TWO FINISHED DAYS, MINIMUM. Below that the number is one sample stretched
 *    across a month, and the two decimal places make it a promise. The screen
 *    should say it is too early instead of inventing a forecast.
 *
 * `ready` carries rule 2 and `usd` stays a NUMBER either way. That split is not
 * cosmetic, and it cost a production outage to learn: the first version of this
 * returned `null` for "too early", which is the honest shape and a BREAKING
 * change to the response. The dashboard and the API deploy at the same instant;
 * the browsers do not. Every tab left open across that deploy was still running
 * the previous bundle, which did `usd(projectedUsd)` on a value that had just
 * become null, and threw on the error boundary. The rule that came out of
 * it: responses only ever GROW.
 */
export interface Projection {
  /** Never null. An older bundle reading this field must keep working. */
  usd: number;
  /** False when fewer than two days have finished, so `usd` is noise. */
  ready: boolean;
}

export function projectMonthUsd(
  monthToDateUsd: number,
  /** Spend over the days that have already ended. Excludes today. */
  completedDaysUsd: number,
  daysElapsed: number,
  daysInMonth: number,
): Projection {
  // A month that is over is not projected: what is there IS the total.
  if (daysElapsed >= daysInMonth) return { usd: roundUsd(monthToDateUsd), ready: true };
  if (daysElapsed <= 0) return { usd: roundUsd(monthToDateUsd), ready: false };

  const completedDays = daysElapsed - 1;
  if (completedDays < 2) {
    /**
     * The old arithmetic, kept only for the field's sake.
     *
     * A current bundle never shows this number, it shows the em dash. It is
     * here so a bundle from before `ready` existed renders exactly what it
     * rendered yesterday instead of crashing or printing a zero.
     */
    return { usd: roundUsd((monthToDateUsd / daysElapsed) * daysInMonth), ready: false };
  }

  const projected = (completedDaysUsd / completedDays) * daysInMonth;

  /**
   * Never below what is already spent.
   *
   * Quiet first days followed by a spike today would otherwise project a total
   * LOWER than the month-to-date sitting in the next card over. Money already
   * spent cannot be un-spent, and two numbers contradicting each other on the
   * same row costs more trust than a rough estimate ever would.
   */
  return { usd: roundUsd(Math.max(projected, monthToDateUsd)), ready: true };
}

/**
 * Rounds at the precision the DATABASE stores, not the one a person reads.
 *
 * This used to be roundCents, two decimals, and it quietly deleted small money.
 * Measured on 05/08/2026 against a real OpenAI key: five calls cost $0.00039030,
 * the browser received 0, and every card on the Overview said $0.00. No display
 * formatter can undo that, because the number arrives already destroyed.
 *
 * The rounding itself still earns its place: without it a sum of numerics comes
 * back as 0.30000000000000004 and that lands in JSON. Eight decimals is what
 * `numeric(14,8)` holds, so this kills the float noise and nothing else.
 *
 * Presentation belongs to the screen. `usd()` already collapses anything at or
 * above a cent to two decimals, so a projection of 103.33333333 still reads
 * $103.33, while a real 0.0003903 stops reading as nothing at all.
 */
export function roundUsd(value: number): number {
  return Math.round(value * 1e8) / 1e8;
}

export function daysInMonthUtc(year: number, month1to12: number): number {
  return new Date(Date.UTC(year, month1to12, 0)).getUTCDate();
}
