/**
 * When the unattributed spend box speaks, and what it says about the move.
 *
 * Only a call carrying an `endUserId` reaches the per customer ranking, so the
 * rows on that screen always add up to less than the project spent. Stating the
 * gap is half the job. The other half is that the gap MOVES, and the level on
 * its own cannot tell you that it did.
 *
 * TWO WAYS IN, expressed in the same unit so they read as one scale:
 *
 *   - the LEVEL, at two percent of the period. That is the amount worth acting
 *     on no matter how long it has been there.
 *   - the RISE, at one point above the window before. That is the creep:
 *     somebody ships a call path that forgets the id and the share walks from
 *     0.4% to 1.4%, which is the cheapest possible moment to catch it and the
 *     one the level alone stays silent through.
 *
 * The floor is NOT lowered to catch the creep, and that is the whole design.
 * A box that appears at 0.4% on a healthy project is a box people learn to
 * skip, which costs the reading of the day it says sixty percent. A permanent
 * row has the same defect with the sign flipped. What changes is that the floor
 * stops being the only way in.
 *
 * It lives here, like month.ts and sync-failure.ts, for the reason those do:
 * it is four comparisons whose failure is SILENT. A rule that quietly stops
 * firing looks exactly like a project with nothing to report.
 */

export interface AttributionGap {
  /** Everything the project spent in the window. */
  total: number;
  /** The part of that with no customer on it. */
  unattributed: number;
  /** The same two figures for the window immediately before, null when there is none. */
  previousTotal: number | null;
  previousUnattributed: number | null;
}

export interface GapReading {
  /** Whether the box appears at all. */
  show: boolean;
  /** The unattributed share of this window, 0 when the window has no spend. */
  share: number;
  /** The same share for the window before, null when there is nothing to compare against. */
  previousShare: number | null;
  /** Whether the two windows differ enough to be worth printing. */
  moved: boolean;
}

/** The level worth acting on, whatever it was last time. */
const FLOOR = 0.02;
/** The rise worth acting on, however low the level still is. */
const RISE = 0.01;
/** Under a tenth of a point the two windows are the same number, and "unchanged" is not news. */
const NOISE = 0.001;

export function readGap(gap: AttributionGap): GapReading {
  const share = gap.total > 0 ? gap.unattributed / gap.total : 0;
  // A previous window with no spend gives 0/0, and a project's first month
  // would report a rise out of nothing. Null is the honest answer there, and it
  // is the only thing null means in this function.
  const previousShare =
    gap.previousTotal != null && gap.previousTotal > 0 && gap.previousUnattributed != null
      ? gap.previousUnattributed / gap.previousTotal
      : null;
  const rose = previousShare != null && share - previousShare >= RISE;
  return {
    share,
    previousShare,
    show: gap.total > 0 && (share >= FLOOR || rose),
    moved: previousShare != null && Math.abs(share - previousShare) >= NOISE,
  };
}
