import type Stripe from "stripe";
import { eq } from "drizzle-orm";
import { organization, orgPlans, type Db } from "@kostlens/db";
import { isDowngrade, isPlanId, type PlanId } from "@kostlens/shared";

/**
 * Stripe billing. Built account-agnostic: the code is complete and tested;
 * plugging a real account is ONLY env vars (secret key, webhook secret,
 * price ids). Until then the API answers 503 billing_disabled and the
 * admin plan-override covers manual upgrades.
 *
 * Design: plan/organizationId travel in metadata (checkout AND subscription)
 * so webhooks never need a price→plan lookup table.
 */

export interface BillingConfig {
  stripe: Stripe;
  webhookSecret: string;
  successUrl: string;
  cancelUrl: string;
  priceIds: { pro: string; scale: string };
}

export type PaidPlan = keyof BillingConfig["priceIds"];

export function isPaidPlan(value: string): value is PaidPlan {
  return value === "pro" || value === "scale";
}

export async function createCheckoutUrl(
  config: BillingConfig,
  organizationId: string,
  plan: PaidPlan,
): Promise<string | null> {
  const session = await config.stripe.checkout.sessions.create({
    mode: "subscription",
    line_items: [{ price: config.priceIds[plan], quantity: 1 }],
    success_url: config.successUrl,
    cancel_url: config.cancelUrl,
    // Without this the coupon field does not even appear at checkout, and there is
    // no way to run a promotion, give an early customer a month, or test the
    // subscription flow end to end without charging someone real.
    allow_promotion_codes: true,
    metadata: { organizationId, plan },
    subscription_data: { metadata: { organizationId, plan } },
  });
  return session.url ?? null;
}

/**
 * Cancels the organization's subscription BEFORE deleting its data.
 *
 * The purge deletes the `orgPlans` row, which is where the subscription id lives.
 * Without this step the customer deletes their account, everything disappears on
 * our side, and their card keeps being charged every month, with no record left to
 * work out whose charge it is. In a cost-control product, silently charging a
 * deleted account is the worst possible mistake.
 *
 * It does not throw: failing here must not block the account deletion (data
 * protection). The error goes to the log with the subscription id, which is what
 * makes a manual cancellation possible.
 */
export async function cancelOrgSubscription(
  config: BillingConfig,
  db: Db,
  organizationId: string,
): Promise<void> {
  const [row] = await db
    .select({ subscriptionId: orgPlans.stripeSubscriptionId })
    .from(orgPlans)
    .where(eq(orgPlans.organizationId, organizationId))
    .limit(1);
  if (!row?.subscriptionId) return;

  try {
    await config.stripe.subscriptions.cancel(row.subscriptionId);
  } catch (error) {
    // A subscription already cancelled in the Stripe dashboard lands here, and that
    // is not a problem.
    console.error(
      `stripe: could not cancel ${row.subscriptionId} for org ${organizationId} - cancel it by hand`,
      error,
    );
  }
}

/**
 * Stripe's hosted billing portal: upgrade, downgrade, change card, cancel,
 * download invoices.
 *
 * Deliberately NOT rebuilt in our UI. Every one of those flows is a place
 * to get proration, tax, dunning or the cancel-at-period-end rule subtly
 * wrong, and getting them wrong means charging someone the wrong amount.
 * Stripe maintains them, they are already localised, and the webhook we
 * already handle keeps our plan row in step with whatever the customer
 * does in there.
 *
 * Returns null when the org has no Stripe customer yet: a free account
 * that never checked out has nothing to manage.
 */
export async function createPortalUrl(
  config: BillingConfig,
  stripeCustomerId: string,
  returnUrl: string,
): Promise<string | null> {
  const session = await config.stripe.billingPortal.sessions.create({
    customer: stripeCustomerId,
    return_url: returnUrl,
  });
  return session.url ?? null;
}

export interface PlanChange {
  plan: PlanId;
  status?: string;
  /** `undefined` leaves the stored value alone; `null` clears it. */
  stripeCustomerId?: string | null;
  stripeSubscriptionId?: string | null;
}

/**
 * The single writer for org_plans. Besides the upsert it stamps
 * previousPlan/downgradedAt whenever the tier drops, which is what buys the
 * retention job its grace period. Without it a failed card silently
 * deletes 83 days of events five minutes later. Any upgrade clears the mark.
 */
async function setOrgPlan(
  db: Db,
  organizationId: string,
  next: PlanChange,
  now: Date = new Date(),
  /**
   * `created` of the Stripe event that prompted the change. When present, an event
   * OLDER than the last one applied is discarded. Absent = a write of ours (manual
   * override), which always applies.
   */
  eventAt?: Date,
): Promise<void> {
  // The organization may have stopped existing between the event and its delivery.
  // The case is not hypothetical: deleting the account CANCELS the subscription,
  // Stripe answers with `customer.subscription.deleted`, and without this guard the
  // upsert below would resurrect the plan row of an already deleted org, junk
  // created by our own deletion path, on every paid account that leaves.
  const [org] = await db
    .select({ id: organization.id })
    .from(organization)
    .where(eq(organization.id, organizationId))
    .limit(1);
  if (!org) {
    console.warn(`stripe: event for organization ${organizationId}, which no longer exists - ignored`);
    return;
  }

  const [current] = await db
    .select({ plan: orgPlans.plan, stripeEventAt: orgPlans.stripeEventAt })
    .from(orgPlans)
    .where(eq(orgPlans.organizationId, organizationId));
  const currentPlan: PlanId = current && isPlanId(current.plan) ? current.plan : "free";

  // A late event: we have already applied a newer one. Applying this now would undo
  // the current truth with a snapshot of the past.
  if (eventAt && current?.stripeEventAt && current.stripeEventAt > eventAt) {
    console.warn(
      `stripe: event from ${eventAt.toISOString()} for ${organizationId} arrived after one from ` +
        `${current.stripeEventAt.toISOString()} - ignored`,
    );
    return;
  }

  // graceWarnedAt travels with the other two: an upgrade clears all three, so a
  // future drop in plan warns again instead of staying quiet because it thinks it
  // already warned.
  /**
   * THREE states, not two. The previous version treated "did not change" the same as
   * "upgraded" and cleared the grace period in both cases, and that is where the
   * problem was.
   *
   * Stripe redelivers events for up to 3 days, and on a cancellation it usually sends
   * `subscription.updated` (status canceled) AND `subscription.deleted`, which in our
   * code both become "free". So the second pass found the plan ALREADY at free:
   * free to free is not a downgrade, the grace period was wiped, and the purge cut
   * 395 days down to 7 on the next round. The customer lost over a year of history
   * because of a repeated delivery.
   *
   * The out-of-order event guard does not catch this case: it compares with STRICTLY
   * GREATER, and a redelivery carries the same timestamp.
   *
   * Now: a drop records, an upgrade clears, and "still on the same plan" leaves it
   * alone.
   */
  const grace = isDowngrade(currentPlan, next.plan)
    ? { previousPlan: currentPlan, downgradedAt: now, graceWarnedAt: null }
    : currentPlan === next.plan
      ? {} // the same thing again: preserve what was already there
      : { previousPlan: null, downgradedAt: null, graceWarnedAt: null };

  const set: Partial<typeof orgPlans.$inferInsert> = { plan: next.plan, ...grace, updatedAt: now };
  if (next.status !== undefined) set.status = next.status;
  if (next.stripeCustomerId !== undefined) set.stripeCustomerId = next.stripeCustomerId;
  if (next.stripeSubscriptionId !== undefined) set.stripeSubscriptionId = next.stripeSubscriptionId;
  if (eventAt) set.stripeEventAt = eventAt;

  await db
    .insert(orgPlans)
    .values({
      organizationId,
      plan: next.plan,
      status: next.status ?? "active",
      stripeCustomerId: next.stripeCustomerId ?? null,
      stripeSubscriptionId: next.stripeSubscriptionId ?? null,
      stripeEventAt: eventAt ?? null,
      ...grace,
      updatedAt: now,
    })
    .onConflictDoUpdate({ target: orgPlans.organizationId, set });
}

/** Which plan a price corresponds to. Null = a price that is not ours. */
function planForPriceId(
  priceIds: BillingConfig["priceIds"],
  priceId: string,
): PaidPlan | null {
  if (priceId === priceIds.pro) return "pro";
  if (priceId === priceIds.scale) return "scale";
  return null;
}

/** Applies a verified Stripe event to org_plans. Idempotent by nature (upserts). */
export async function applyStripeEvent(
  db: Db,
  event: Stripe.Event,
  priceIds: BillingConfig["priceIds"],
): Promise<void> {
  // `created` arrives in seconds, on Stripe's clock. It is the only timestamp that
  // orders two events against each other. Our clock only says when the delivery
  // arrived, and delivery is exactly what comes out of order.
  //
  // Validated before becoming a Date: a payload with no `created` would produce
  // "Invalid Date", the INSERT would break, and Stripe would redeliver forever an
  // event that will never go through. With no trustworthy timestamp the ordering
  // simply does not apply. The plan change is still recorded.
  const eventAt =
    typeof event.created === "number" && Number.isFinite(event.created)
      ? new Date(event.created * 1000)
      : undefined;

  switch (event.type) {
    case "checkout.session.completed": {
      const session = event.data.object as Stripe.Checkout.Session;
      const organizationId = session.metadata?.organizationId;
      const plan = session.metadata?.plan;
      if (!organizationId || !plan || !isPlanId(plan)) return;

      await setOrgPlan(
        db,
        organizationId,
        {
          plan,
          status: "active",
          stripeCustomerId: typeof session.customer === "string" ? session.customer : null,
          stripeSubscriptionId:
            typeof session.subscription === "string" ? session.subscription : null,
        },
        new Date(),
        eventAt,
      );
      return;
    }

    case "customer.subscription.deleted": {
      const subscription = event.data.object as Stripe.Subscription;
      const organizationId = subscription.metadata?.organizationId;
      if (!organizationId) return;

      await setOrgPlan(
        db,
        organizationId,
        { plan: "free", status: "canceled", stripeSubscriptionId: null },
        new Date(),
        eventAt,
      );
      return;
    }

    case "customer.subscription.updated": {
      const subscription = event.data.object as Stripe.Subscription;
      const organizationId = subscription.metadata?.organizationId;
      if (!organizationId) return;

      // Past-due grace is Stripe's job (Smart Retries); we only downgrade
      // on terminal states.
      const terminal = ["canceled", "unpaid", "incomplete_expired"];
      if (terminal.includes(subscription.status)) {
        await setOrgPlan(
          db,
          organizationId,
          { plan: "free", status: subscription.status },
          new Date(),
          eventAt,
        );
        return;
      }

      // The plan comes from the PRICE the subscription carries now, not from the
      // metadata. Metadata is written once, at checkout, and freezes on whatever was
      // bought that day: someone who changes plan through the Stripe portal starts
      // paying for Scale with `plan: "pro"` recorded there. Before this the event was
      // only read for cancellations, so a plan change was billed by Stripe and simply
      // ignored by us.
      const priceId = subscription.items?.data?.[0]?.price?.id;
      const plan = priceId ? planForPriceId(priceIds, priceId) : null;
      if (!plan) return;
      await setOrgPlan(
        db,
        organizationId,
        { plan, status: subscription.status },
        new Date(),
        eventAt,
      );
      return;
    }

    default:
      return; // unhandled event types are fine
  }
}
