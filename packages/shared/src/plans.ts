/**
 * Plan definitions: the single source of truth for limits and pricing.
 * Enforcement reads from here; Stripe products mirror these ids.
 *
 *
 * THE RULER IS CAPACITY, not volume.
 *
 * What separates the plans is HOW MANY people, HOW MANY projects and HOW MUCH
 * history, never how much went through the pipe. That is the result of
 * discarding the volume rulers one by one:
 *
 * Counting EVENTS does not work because an event means different things
 * depending on the door. Measured in production: the same $500 of spend
 * becomes 2,500 events through OpenTelemetry (each one is a whole export
 * window), 83 thousand through the SDK on a mid-range model and 20 MILLION
 * through the SDK on a cheap one. Eight thousand times apart for the same
 * money: any single number is far too generous on one side and unworkable on
 * the other. And the OpenTelemetry export interval is an environment variable
 * ON THE CUSTOMER'S MACHINE, so the meter would sit on their side of the
 * counter.
 *
 * Counting SPEND fixes the density and creates a worse problem: KostLens
 * exists to reduce AI spend, so revenue would fall exactly when the product
 * delivered more value. On top of that, for subscription tools the tracked
 * value is what it WOULD have cost at API rates (see providers.ts): someone
 * paying $20 for Claude Pro generates hundreds of tracked dollars, and the
 * meter would pick that person's plan from a number they never paid.
 *
 * Capacity has neither flaw, and it also spares the pricing page from having
 * to explain what an "event" is.
 *
 *
 * WHERE THE LINE FALLS, AND WHY THERE
 *
 * The free plan is the DISTRIBUTION CHANNEL, not a crippled demo: the bet is
 * that someone uses it for free in their own work, likes it, and takes it to
 * the company they work for, which pays. That is why Free has the WHOLE
 * product working for one person: every screen, alerts, budget, simulator,
 * cost per customer and per feature. Pulling alerts out of the free plan to
 * force a purchase would save a few dollars and cost the one thing that makes
 * this channel work, which is people recommending it without a caveat.
 *
 * The three Free limits are exactly the three things only a COMPANY needs:
 *
 *   second person   : if someone needs to look at it with you, that is a team,
 *                     and there is no middle ground between one person and two
 *   second project  : separating production from staging is a business need,
 *                     never an individual one
 *   long history    : 7 days answer "am I burning fast today?"; they do not
 *                     answer "how much was July?", and checking an invoice is
 *                     monthly, always
 *
 * Working around it by sharing one account is possible (two founders, one
 * login). It does not close, and pretending it does helps nobody, but it costs
 * the offender precisely what they came for: knowing who spent what.
 *
 *
 * 395 is not 365 rounded wrong: it is 365 + 30, and those 30 are the product.
 *
 * The Scale promise is "compare against the same month last year". With 365,
 * the window closes on the very day the comparison would become possible: on
 * 23 July, last year's 22 July data has just been deleted, and whoever opens
 * the dashboard to close the month has already lost half the period they
 * wanted to compare with. The extra month guarantees the whole previous year
 * stays whole throughout the current month. Do not touch this without
 * understanding it.
 *
 *
 * `maxMonthlyEvents` IS NOT A BILLING RULER, it is a disk guard. With no
 * volume limit at all, a free account running bulk classification on a cheap
 * model writes some 5 GB a month, and that is not even abuse, it is a
 * legitimate use case. The numbers are deliberately loose, an order of
 * magnitude above the plausible use of each tier: anyone who touches them
 * deserves a conversation, not a block calibrated to the edge. It never
 * appears on the pricing page.
 *
 * WHERE THESE NUMBERS COME FROM, measured rather than guessed.
 *
 * One event occupies 724 bytes in production, indexes included. What a plan
 * can occupy is therefore its ceiling times its RETENTION, because that is how
 * long the raw rows survive:
 *
 *   Free    1M/month  x  7 days   ~=   0.2 GB per account at the ceiling
 *   Pro    10M/month  x 90 days   ~=  22 GB
 *   Scale  40M/month  x 395 days  ~= 380 GB
 *
 * The first version of these numbers was 20M and 200M, and nothing derived
 * them. 200M put a single Scale account at roughly 2 TB, on a 193 GB disk: a
 * promise the hardware could not keep, written into the product where nobody
 * would meet it until a customer did. They were lowered while there were zero
 * customers, which is the only moment this costs nothing.
 *
 * They are still generous. A real customer spending $5,000 a month on AI
 * produces around 830 thousand events a month, so Pro's ceiling is about
 * twelve times a heavy customer's actual traffic.
 *
 * Scale at its ceiling still needs a disk this server does not have, and that
 * is deliberate rather than an oversight: an account paying $249 a month funds
 * far more storage than it consumes, so the answer there is to attach a volume,
 * not to shrink the product. The number to keep honest is the ratio, and the
 * place it becomes visible is the storage panel in /admin.
 *
 * OPEN QUESTION for the first real Scale customer: whether 395 days of RAW
 * events is needed at all. The Scale promise is comparing against the same
 * month last year, and that is answered by the daily rollups, which are kept
 * forever for every plan. Per-request detail from thirteen months ago is
 * something nobody has yet asked for, and it is what makes the number above
 * large. Do not change it on a hunch; change it when someone needs it.
 */
export const PLANS = {
  free: {
    name: "Free",
    maxProjects: 1,
    maxMembers: 1,
    retentionDays: 7,
    maxMonthlyEvents: 1_000_000,
    priceUsd: 0,
  },
  pro: {
    name: "Pro",
    maxProjects: Infinity,
    maxMembers: Infinity,
    retentionDays: 90,
    maxMonthlyEvents: 10_000_000,
    priceUsd: 49,
  },
  scale: {
    name: "Scale",
    maxProjects: Infinity,
    maxMembers: Infinity,
    retentionDays: 395,
    maxMonthlyEvents: 40_000_000,
    priceUsd: 249,
  },
} as const;

export type PlanId = keyof typeof PLANS;

export function isPlanId(value: string): value is PlanId {
  return value in PLANS;
}

/** Cheapest → most generous. Ordering is what makes "downgrade" definable. */
export const PLAN_ORDER = ["free", "pro", "scale"] as const satisfies readonly PlanId[];

export function planRank(plan: PlanId): number {
  return PLAN_ORDER.indexOf(plan);
}

/** True when moving from `from` to `to` loses limits/retention. */
export function isDowngrade(from: PlanId, to: PlanId): boolean {
  return planRank(to) < planRank(from);
}

/**
 * How long a downgraded org keeps its old (larger) retention window. Long
 * enough for a customer to notice a failed card and fix it before any raw
 * event is destroyed: deletion is the one action we cannot undo.
 */
export const DOWNGRADE_GRACE_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Retention window in days, honouring the downgrade grace period: while it
 * lasts the org keeps whichever window is larger, so shrinking the plan
 * never destroys data the customer could still be about to pay for.
 *
 * This lives here, and not in the cleanup service, because TWO sides depend on
 * it and have to agree: the job that DELETES old events and the API that
 * decides how far back the dashboard READS. If each kept its own arithmetic,
 * the grace period would become a half-kept promise: the data would stay in
 * the database, invisible, until it was deleted.
 */
export function retentionDaysFor(
  plan: PlanId,
  previousPlan: string | null,
  downgradedAt: Date | null,
  now: Date,
): number {
  const current = PLANS[plan].retentionDays;
  if (!downgradedAt || !previousPlan || !isPlanId(previousPlan)) return current;
  if (now.getTime() >= downgradedAt.getTime() + DOWNGRADE_GRACE_DAYS * DAY_MS) return current;
  return planRank(previousPlan) > planRank(plan) ? PLANS[previousPlan].retentionDays : current;
}

/**
 * The oldest day a plan is allowed to READ, as `YYYY-MM-DD`.
 *
 * The daily rollups are kept forever on purpose: whoever subscribes gets the
 * whole history back immediately, without having to resend anything. So what
 * separates the plans cannot be what exists in the database. It has to be how
 * far the query can see. Without this floor, "7 days of history" is pricing
 * page copy the product does not honour: last month's chart still opens
 * normally on the free plan, and nobody subscribes for history.
 *
 *
 * THE CURRENT MONTH IS NEVER CUT, even when it is longer than the window.
 *
 * Without this part, on the 29th the free plan saw seven days of a
 * twenty-nine-day month, which means it could not answer how much was spent
 * THIS month. That breaks the budget, the projection and the invoice check all
 * at once, and it makes the alert lie: the email says the month reached $50
 * and the dashboard opens at $12, with nothing on screen explaining the gap.
 *
 * That is not what the plans promised. Seven days answer "am I burning fast?"
 * and do not answer "how much was July?", and the second question only comes
 * up once the month CLOSES. So the right cut is at the previous month, not
 * inside the month the person is still living through. The reason to subscribe
 * stays intact: come August, July is gone.
 *
 * On paid plans this changes nothing: ninety and 395 days already start before
 * the first day of the current month on any date.
 */
export function retentionFloorDay(retentionDays: number, now: Date): string {
  const byPlan = new Date(now.getTime() - retentionDays * DAY_MS).toISOString().slice(0, 10);
  const monthStart = `${now.toISOString().slice(0, 7)}-01`;
  return byPlan < monthStart ? byPlan : monthStart;
}
