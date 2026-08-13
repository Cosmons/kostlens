import type { KostLensEvent } from "@kostlens/shared";

/**
 * `ts` is client-controlled and lands in usage_daily.day, which is what the
 * monthly quota counts. Unbounded, a single event dated 2099 permanently
 * inflates a month the org can never spend down, and one dated 1970 creates
 * rollup rows outside every retention window.
 *
 * Policy, chosen so a host never loses data silently:
 * - future beyond MAX_FUTURE_MS → CLAMPED to now. A clock skewed by minutes
 *   is the common case and dropping those events would lose real spend.
 * - past beyond MAX_PAST_DAYS → REJECTED with a 400 naming the event. This
 *   one cannot be clamped honestly (it would file old spend under today),
 *   and it is never an accident worth absorbing in silence.
 */
const MAX_FUTURE_MS = 60 * 60 * 1000;
const MAX_PAST_DAYS = 90;

const DAY_MS = 24 * 60 * 60 * 1000;

export interface TsIssue {
  path: (string | number)[];
  message: string;
}

export interface TsWindowResult {
  events: KostLensEvent[];
  /** How many had a future ts pulled back to now. */
  clamped: number;
  /** Non-empty = reject the batch; shaped like a Zod issue list. */
  issues: TsIssue[];
}

export function applyTsWindow(events: KostLensEvent[], now: Date = new Date()): TsWindowResult {
  const floor = now.getTime() - MAX_PAST_DAYS * DAY_MS;
  const ceiling = now.getTime() + MAX_FUTURE_MS;

  const out: KostLensEvent[] = [];
  const issues: TsIssue[] = [];
  let clamped = 0;

  for (const [index, event] of events.entries()) {
    const ts = event.ts.getTime();
    if (Number.isNaN(ts) || ts < floor) {
      issues.push({
        path: ["events", index, "ts"],
        message: `ts must be within the last ${MAX_PAST_DAYS} days`,
      });
      continue;
    }
    if (ts > ceiling) {
      clamped += 1;
      out.push({ ...event, ts: new Date(now) });
      continue;
    }
    out.push(event);
  }

  return { events: out, clamped, issues };
}
