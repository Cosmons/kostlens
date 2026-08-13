import { and, eq, isNotNull, isNull } from "drizzle-orm";
import { member, orgPlans, user, type Db } from "@kostlens/db";
import {
  DOWNGRADE_GRACE_DAYS,
  PLANS,
  isPlanId,
  planRank,
  type PlanId,
} from "@kostlens/shared";

/**
 * How many days BEFORE the grace period ends the warning goes out.
 *
 * Seven, not one: the most common reason a plan drops by itself is a card that
 * failed, and sorting that out with a company's finance side takes days.
 * Warning the day before would be ticking a box, not warning anyone.
 */
export const WARN_BEFORE_DAYS = 7;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Delivery of the warning. Injectable so the test needs no network. */
export interface GraceMailer {
  send(to: string, title: string, body: string): Promise<void>;
}

/**
 * Tells whoever dropped a plan that the longer history window is running out.
 *
 * Deletion by retention is the ONLY action in the product with no way back, and
 * until now it happened silently: the card failed, Stripe cancelled, the plan
 * became free, and thirty days later months of events vanished without anyone
 * having been told a deadline existed.
 *
 * It goes to the organization's MEMBERS, not to the project's `alertEmail`: that
 * one is an operations channel which may not even be configured, and this is an
 * account matter, which belongs to whoever pays.
 */
export async function warnExpiringGrace(
  db: Db,
  mailer: GraceMailer,
  now: Date = new Date(),
): Promise<{ warned: number }> {
  const rows = await db
    .select({
      organizationId: orgPlans.organizationId,
      plan: orgPlans.plan,
      previousPlan: orgPlans.previousPlan,
      downgradedAt: orgPlans.downgradedAt,
    })
    .from(orgPlans)
    .where(
      and(
        isNotNull(orgPlans.downgradedAt),
        isNotNull(orgPlans.previousPlan),
        isNull(orgPlans.graceWarnedAt),
      ),
    );

  let warned = 0;

  for (const row of rows) {
    const plan: PlanId = isPlanId(row.plan) ? row.plan : "free";
    const previous = row.previousPlan;
    const downgradedAt = row.downgradedAt;
    if (!previous || !isPlanId(previous) || !downgradedAt) continue;
    // A "downgrade" to an equal or larger plan shrinks no window at all.
    if (planRank(previous) <= planRank(plan)) continue;

    const graceEnds = new Date(downgradedAt.getTime() + DOWNGRADE_GRACE_DAYS * DAY_MS);
    const warnFrom = new Date(graceEnds.getTime() - WARN_BEFORE_DAYS * DAY_MS);
    // Still outside the window: too early. After the end: too late, and sending
    // a warning about something that already happened only frightens people.
    if (now < warnFrom || now >= graceEnds) continue;

    const people = await db
      .select({ email: user.email, name: user.name })
      .from(member)
      .innerJoin(user, eq(user.id, member.userId))
      .where(eq(member.organizationId, row.organizationId));
    if (people.length === 0) continue;

    const title = "Your KostLens history is about to be trimmed";
    const body = graceBody({
      previousPlan: previous,
      plan,
      downgradedAt,
      graceEnds,
    });

    for (const person of people) {
      // One address that bounces must not stop the others from receiving it.
      try {
        await mailer.send(person.email, title, body);
      } catch (error) {
        console.error(`grace warning to ${person.email} failed:`, error);
      }
    }

    await db
      .update(orgPlans)
      .set({ graceWarnedAt: now })
      .where(eq(orgPlans.organizationId, row.organizationId));
    warned += 1;
  }

  return { warned };
}

const day = (d: Date) => d.toISOString().slice(0, 10);

/**
 * The text says the three things the person needs: what happens, what does NOT
 * happen, and what to do to avoid it. The second matters as much as the first.
 * Without it the customer reads "I am going to lose everything" and the fright is
 * bigger than the real problem.
 */
export function graceBody(input: {
  previousPlan: PlanId;
  plan: PlanId;
  downgradedAt: Date;
  graceEnds: Date;
}): string {
  const from = PLANS[input.previousPlan];
  const to = PLANS[input.plan];
  return (
    `Your plan changed from ${from.name} to ${to.name} on ${day(input.downgradedAt)}.\n\n` +
    `Since then we have kept your ${from.retentionDays}-day history instead of ` +
    `applying the ${to.retentionDays}-day window straight away, so nothing was ` +
    `lost while you sorted it out.\n\n` +
    `That ends on ${day(input.graceEnds)}. After that date, request-level events ` +
    `older than ${to.retentionDays} days are deleted permanently.\n\n` +
    "Your charts, monthly totals and per-customer costs are NOT affected. Those " +
    "are kept for as long as you have an account, on every plan including Free. " +
    "What ages out is the individual request log.\n\n" +
    `If the change was not intentional (a failed card does this automatically), ` +
    `reactivating a paid plan before ${day(input.graceEnds)} keeps everything.\n\n` +
    "KostLens"
  );
}
