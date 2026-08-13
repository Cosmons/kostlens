import { beforeAll, describe, expect, it, vi } from "vitest";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { eq } from "drizzle-orm";
import Stripe from "stripe";
import { member, organization, orgPlans, schema, user, type Db } from "@kostlens/db";
import { createAuth } from "@kostlens/auth";
import { createApp } from "./app.js";
import { cancelOrgSubscription, createCheckoutUrl, type BillingConfig } from "./billing.js";

const WEBHOOK_SECRET = "whsec_test_secret";

// Real Stripe instance: offline crypto only (signature generation/verification).
const stripe = new Stripe("sk_test_dummy");

let db: Db;
let app: ReturnType<typeof createApp>;
let cookie: string;
let orgId: string;
const checkoutCreate = vi.fn(async (_params: Record<string, unknown>) => ({
  url: "https://checkout.stripe.test/cs_1",
}));

function json(body: unknown, c?: string): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/json", ...(c ? { cookie: c } : {}) },
    body: JSON.stringify(body),
  };
}

function signedWebhook(event: Record<string, unknown>): RequestInit {
  const payload = JSON.stringify(event);
  const signature = stripe.webhooks.generateTestHeaderString({
    payload,
    secret: WEBHOOK_SECRET,
  });
  return {
    method: "POST",
    headers: { "stripe-signature": signature, "content-type": "application/json" },
    body: payload,
  };
}

beforeAll(async () => {
  const pglite = drizzle(new PGlite(), { schema });
  const migrationsFolder = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../../packages/db/drizzle",
  );
  await migrate(pglite, { migrationsFolder });
  db = pglite as unknown as Db;

  const billing: BillingConfig = {
    // Checkout is network-bound → faked; webhooks verify with real crypto.
    stripe: {
      checkout: { sessions: { create: checkoutCreate } },
      webhooks: stripe.webhooks,
    } as unknown as Stripe,
    webhookSecret: WEBHOOK_SECRET,
    successUrl: "http://localhost/success",
    cancelUrl: "http://localhost/cancel",
    priceIds: { pro: "price_pro_test", scale: "price_scale_test" },
  };

  const auth = createAuth(db, { secret: "test-secret-with-32-characters!!" });
  app = createApp({ db, auth, billing });

  const signUpRes = await app.request(
    "/api/auth/sign-up/email",
    json({ name: "clara", email: "clara@kostlens.test", password: "very-strong-password-123" }),
  );
  cookie = signUpRes.headers.get("set-cookie")!.split(";")[0]!;

  const orgRes = await app.request(
    "/api/auth/organization/create",
    json({ name: "clara-co", slug: "clara-co" }, cookie),
  );
  const orgBody = (await orgRes.json()) as { id?: string; organization?: { id: string } };
  orgId = orgBody.id ?? orgBody.organization!.id;
});

describe("checkout", () => {
  it("creates a session with plan + org in metadata", async () => {
    const res = await app.request(
      `/v1/orgs/${orgId}/billing/checkout`,
      json({ plan: "pro" }, cookie),
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as { url: string }).url).toContain("checkout.stripe.test");

    const params = checkoutCreate.mock.calls[0]![0] as unknown as Record<string, unknown>;
    expect(params.metadata).toEqual({ organizationId: orgId, plan: "pro" });
    expect((params.line_items as { price: string }[])[0]!.price).toBe("price_pro_test");
  });

  it("rejects the free plan and unknown plans", async () => {
    for (const plan of ["free", "vip"]) {
      const res = await app.request(`/v1/orgs/${orgId}/billing/checkout`, json({ plan }, cookie));
      expect(res.status).toBe(400);
    }
  });

  it("404s for non-members", async () => {
    const res = await app.request(`/v1/orgs/${orgId}/billing/checkout`, json({ plan: "pro" }));
    expect(res.status).toBe(401); // no session at all
  });
});

describe("stripe webhook", () => {
  it("rejects an invalid signature", async () => {
    const res = await app.request("/webhooks/stripe", {
      method: "POST",
      headers: { "stripe-signature": "t=1,v1=garbage" },
      body: JSON.stringify({ type: "checkout.session.completed" }),
    });
    expect(res.status).toBe(400);
  });

  it("activates the plan on checkout.session.completed", async () => {
    const res = await app.request(
      "/webhooks/stripe",
      signedWebhook({
        id: "evt_1",
        created: 1770000060,
        object: "event",
        type: "checkout.session.completed",
        data: {
          object: {
            object: "checkout.session",
            customer: "cus_123",
            subscription: "sub_123",
            metadata: { organizationId: orgId, plan: "pro" },
          },
        },
      }),
    );
    expect(res.status).toBe(200);

    const [row] = await db.select().from(orgPlans).where(eq(orgPlans.organizationId, orgId));
    expect(row).toMatchObject({
      plan: "pro",
      status: "active",
      stripeCustomerId: "cus_123",
      stripeSubscriptionId: "sub_123",
    });
  });

  it("downgrades to free on customer.subscription.deleted", async () => {
    const res = await app.request(
      "/webhooks/stripe",
      signedWebhook({
        id: "evt_2",
        created: 1770000120,
        object: "event",
        type: "customer.subscription.deleted",
        data: {
          object: {
            object: "subscription",
            status: "canceled",
            metadata: { organizationId: orgId },
          },
        },
      }),
    );
    expect(res.status).toBe(200);

    const [row] = await db.select().from(orgPlans).where(eq(orgPlans.organizationId, orgId));
    expect(row).toMatchObject({ plan: "free", status: "canceled", stripeSubscriptionId: null });
  });
});

/**
 * The two ways a customer gets billed wrong. Both existed for real and only showed
 * up while setting up production Stripe, not in the tests: the first charges twice,
 * the second charges correctly and delivers the wrong thing.
 */
describe("plan change on an existing subscriber", () => {
  it("refuses a second checkout, which would create a SECOND charge", async () => {
    await db
      .insert(orgPlans)
      .values({ organizationId: orgId, plan: "pro", stripeSubscriptionId: "sub_live" })
      .onConflictDoUpdate({
        target: orgPlans.organizationId,
        set: { plan: "pro", stripeSubscriptionId: "sub_live" },
      });

    const res = await app.request(
      `/v1/orgs/${orgId}/billing/checkout`,
      json({ plan: "scale" }, cookie),
    );
    // Without this, a customer on Pro who clicks "Upgrade to Scale" starts paying
    // 49 AND 249: two live subscriptions in Stripe at the same time.
    expect(res.status).toBe(409);
    expect((await res.json()) as { error: string }).toEqual({ error: "already_subscribed" });
  });

  it("follows the subscription PRICE, not the checkout's frozen metadata", async () => {
    const res = await app.request(
      "/webhooks/stripe",
      signedWebhook({
        id: "evt_3",
        created: 1770000180,
        object: "event",
        type: "customer.subscription.updated",
        data: {
          object: {
            object: "subscription",
            status: "active",
            // The metadata still says "pro" because it was written at checkout and
            // never changed again. Someone who switched plan through the Stripe
            // portal is already paying for Scale.
            metadata: { organizationId: orgId, plan: "pro" },
            items: { data: [{ price: { id: "price_scale_test" } }] },
          },
        },
      }),
    );
    expect(res.status).toBe(200);

    const [row] = await db.select().from(orgPlans).where(eq(orgPlans.organizationId, orgId));
    expect(row).toMatchObject({ plan: "scale", status: "active" });
  });

  it("ignores a price that is not ours instead of downgrading the customer", async () => {
    const res = await app.request(
      "/webhooks/stripe",
      signedWebhook({
        id: "evt_4",
        created: 1770000240,
        object: "event",
        type: "customer.subscription.updated",
        data: {
          object: {
            object: "subscription",
            status: "active",
            metadata: { organizationId: orgId },
            items: { data: [{ price: { id: "price_de_outro_produto" } }] },
          },
        },
      }),
    );
    expect(res.status).toBe(200);

    const [row] = await db.select().from(orgPlans).where(eq(orgPlans.organizationId, orgId));
    expect(row).toMatchObject({ plan: "scale" });
  });
});

describe("cancelOrgSubscription", () => {
  it("cancels at Stripe before the plan row is deleted", async () => {
    // The purge deletes orgPlans, which is where the subscription id lives. Without
    // this step the customer deletes their account, everything disappears on our
    // side, and the card keeps being charged with no record of whose charge it is.
    const cancel = vi.fn(async () => ({}));
    const config = {
      stripe: { subscriptions: { cancel } },
    } as unknown as BillingConfig;

    await db
      .insert(orgPlans)
      .values({
        organizationId: "org-with-subscription",
        plan: "pro",
        stripeCustomerId: "cus_1",
        stripeSubscriptionId: "sub_to_cancel",
      })
      .onConflictDoNothing();

    await cancelOrgSubscription(config, db, "org-with-subscription");
    expect(cancel).toHaveBeenCalledWith("sub_to_cancel");
  });

  it("does nothing when the org never subscribed", async () => {
    const cancel = vi.fn(async () => ({}));
    const config = { stripe: { subscriptions: { cancel } } } as unknown as BillingConfig;
    await cancelOrgSubscription(config, db, "org-that-never-paid");
    expect(cancel).not.toHaveBeenCalled();
  });

  it("does not block deletion when Stripe refuses", async () => {
    // Data protection: deleting the account must not fail because the cancellation
    // failed. The error goes to the log with the id, which is what allows a manual
    // cancellation.
    const cancel = vi.fn(async () => {
      throw new Error("No such subscription");
    });
    const config = { stripe: { subscriptions: { cancel } } } as unknown as BillingConfig;

    await db
      .insert(orgPlans)
      .values({
        organizationId: "org-stripe-broken",
        plan: "pro",
        stripeCustomerId: "cus_2",
        stripeSubscriptionId: "sub_already_cancelled",
      })
      .onConflictDoNothing();

    await expect(cancelOrgSubscription(config, db, "org-stripe-broken")).resolves.toBeUndefined();
  });

  it("checkout allows a coupon, otherwise there is no way to test or promote", async () => {
    // Without this the coupon field does not appear at checkout: there is no way to
    // run a promotion, give an early customer a month, or prove the subscription flow
    // without charging someone real.
    const create = vi.fn(async () => ({ url: "https://checkout.test/x" }));
    const config = {
      stripe: { checkout: { sessions: { create } } },
      successUrl: "http://localhost/ok",
      cancelUrl: "http://localhost/no",
      priceIds: { pro: "price_pro", scale: "price_scale" },
    } as unknown as BillingConfig;

    await createCheckoutUrl(config, "org-1", "pro");
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ allow_promotion_codes: true }),
    );
  });
});

describe("Stripe event for an org that was already deleted", () => {
  it("does not resurrect the plan row", async () => {
    // Not hypothetical: deleting the account CANCELS the subscription, Stripe answers
    // with subscription.deleted, and the upsert recreated the row of an org that had
    // just been deleted. Junk generated by our own exit path.
    const ghostOrg = "org-that-was-deleted";
    const res = await app.request(
      "/webhooks/stripe",
      signedWebhook({
        id: "evt_ghost",
        created: 1770000300,
        object: "event",
        type: "customer.subscription.deleted",
        data: {
          object: {
            object: "subscription",
            status: "canceled",
            metadata: { organizationId: ghostOrg },
          },
        },
      }),
    );

    // 200 on purpose: returning an error would make Stripe retry the event forever,
    // for something that is never going to come into existence.
    expect(res.status).toBe(200);
    const rows = await db
      .select()
      .from(orgPlans)
      .where(eq(orgPlans.organizationId, ghostOrg));
    expect(rows).toHaveLength(0);
  });
});

describe("Stripe event delivered out of order", () => {
  it("does not let an old redelivery resurrect a cancelled plan", async () => {
    // Stripe promises no ordering and redelivers what failed for up to 3 days. Our
    // API being down during a deploy is enough: the plan change fails, the
    // cancellation that came AFTER goes through, and the redelivered change arrives
    // an hour later. With no timestamp it reactivates Scale for someone who already
    // left, and in the other direction drops a paying customer to free, which makes
    // retention start counting down to delete an active customer's data.
    const planChange = {
      id: "evt_order_1",
      created: 1_780_000_000,
      object: "event",
      type: "customer.subscription.updated",
      data: {
        object: {
          object: "subscription",
          status: "active",
          metadata: { organizationId: orgId },
          items: { data: [{ price: { id: "price_scale_test" } }] },
        },
      },
    };
    const cancellation = {
      id: "evt_order_2",
      // One minute AFTER the change, but delivered before it.
      created: 1_780_000_060,
      object: "event",
      type: "customer.subscription.deleted",
      data: {
        object: {
          object: "subscription",
          status: "canceled",
          metadata: { organizationId: orgId },
        },
      },
    };

    expect((await app.request("/webhooks/stripe", signedWebhook(cancellation))).status).toBe(200);
    expect((await app.request("/webhooks/stripe", signedWebhook(planChange))).status).toBe(200);

    const [row] = await db.select().from(orgPlans).where(eq(orgPlans.organizationId, orgId));
    // The cancellation is the NEWER event: it is the one that counts.
    expect(row).toMatchObject({ plan: "free", status: "canceled" });
  });

  it("applies an in-order event normally", async () => {
    // The guard must not become an "ignore everything": the normal path, where each
    // event is newer than the last, still decides the plan.
    const res = await app.request(
      "/webhooks/stripe",
      signedWebhook({
        id: "evt_order_3",
        created: 1_780_000_120,
        object: "event",
        type: "customer.subscription.updated",
        data: {
          object: {
            object: "subscription",
            status: "active",
            metadata: { organizationId: orgId },
            items: { data: [{ price: { id: "price_pro_test" } }] },
          },
        },
      }),
    );
    expect(res.status).toBe(200);

    const [row] = await db.select().from(orgPlans).where(eq(orgPlans.organizationId, orgId));
    expect(row).toMatchObject({ plan: "pro", status: "active" });
  });
});

describe("who may touch the subscription", () => {
  let memberCookie: string;

  beforeAll(async () => {
    // An ordinary invitee, role "member": the intern, the two-week freelancer. They
    // BELONG to the organization, which was the only thing the API checked before.
    const signUp = await app.request(
      "/api/auth/sign-up/email",
      json({ name: "intern", email: "intern@kostlens.test", password: "very-strong-password-123" }),
    );
    memberCookie = signUp.headers.get("set-cookie")!.split(";")[0]!;

    const [updated] = await db
      .select({ id: user.id })
      .from(user)
      .where(eq(user.email, "intern@kostlens.test"));
    await db.insert(member).values({
      id: randomUUID(),
      organizationId: orgId,
      userId: updated!.id,
      role: "member",
      createdAt: new Date(),
    });
  });

  it("a plain member does NOT open the portal, where the company's subscription is cancelled", async () => {
    // The Stripe portal allows cancelling, changing the card and downloading every
    // invoice. Leaving that in the hands of any invitee hands them the switch that
    // turns off the product for the whole company.
    const res = await app.request(`/v1/orgs/${orgId}/billing/portal`, json({}, memberCookie));
    expect(res.status).toBe(404); // 404 and not 403: whoever cannot, does not find out
  });

  it("a plain member does NOT start a subscription", async () => {
    const res = await app.request(
      `/v1/orgs/${orgId}/billing/checkout`,
      json({ plan: "pro" }, memberCookie),
    );
    expect(res.status).toBe(404);
  });

  it("but a plain member READS the plan, since the sidebar shows it to everyone", async () => {
    // The opposite has to hold too: if reading required a role, the sidebar footer
    // would break for half the team. Knowing which plan the company is on is no
    // secret; CHANGING it is what needs a role.
    const res = await app.request(`/v1/orgs/${orgId}/billing`, { headers: { cookie: memberCookie } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { plan: string };
    expect(typeof body.plan).toBe("string");
  });

  it("the owner can still do everything", async () => {
    const res = await app.request(`/v1/orgs/${orgId}/billing/portal`, json({}, cookie));
    // A 404 would be a wrongful block; anything else means it got past authorisation
    // (503 with no Stripe configured, 400 with no customer, and so on).
    expect(res.status).not.toBe(404);
  });
});

describe("repeated cancellation event", () => {
  it("a REDELIVERY must not wipe the retention grace period", async () => {
    // Stripe redelivers events for up to 3 days, and on a cancellation it usually
    // sends subscription.updated (status canceled) AND subscription.deleted, and both
    // become "free" here. On the second pass the plan was ALREADY free, free to free
    // is not a drop, and the previous version wiped the grace period. Five minutes
    // later the purge cut 395 days down to 7: the customer lost over a year of
    // history because of a repeated delivery.
    const org = "org-repeated-cancellation";
    await db.insert(organization).values({
      id: org,
      name: "repeated",
      slug: "repeated",
      createdAt: new Date(),
    });
    await db.insert(orgPlans).values({ organizationId: org, plan: "scale", status: "active" });

    const cancellation = (id: string, created: number) => ({
      id,
      created,
      object: "event",
      type: "customer.subscription.deleted",
      data: {
        object: { object: "subscription", status: "canceled", metadata: { organizationId: org } },
      },
    });

    // Primeira entrega: scale -> free. Carencia gravada.
    await app.request("/webhooks/stripe", signedWebhook(cancellation("evt_dup_1", 1_790_000_000)));
    const [afterFirst] = await db
      .select()
      .from(orgPlans)
      .where(eq(orgPlans.organizationId, org));
    expect(afterFirst).toMatchObject({ plan: "free", previousPlan: "scale" });
    expect(afterFirst!.downgradedAt).not.toBeNull();

    // A redelivery: the SAME timestamp, which is what the ordering guard cannot catch.
    await app.request("/webhooks/stripe", signedWebhook(cancellation("evt_dup_1", 1_790_000_000)));
    const [afterSecond] = await db
      .select()
      .from(orgPlans)
      .where(eq(orgPlans.organizationId, org));
    expect(afterSecond).toMatchObject({ plan: "free", previousPlan: "scale" });
    expect(afterSecond!.downgradedAt).not.toBeNull();
  });

  it("upgrading STILL clears the grace period", async () => {
    // The other side: the fix must not become "never clears". Someone who starts
    // paying again no longer needs the extended window, and leaving the marker there
    // would make a future drop be measured from the wrong date.
    const org = "org-voltou-a-pagar";
    await db.insert(organization).values({
      id: org,
      name: "voltou",
      slug: "voltou",
      createdAt: new Date(),
    });
    await db.insert(orgPlans).values({
      organizationId: org,
      plan: "free",
      status: "canceled",
      previousPlan: "scale",
      downgradedAt: new Date("2026-07-01T00:00:00Z"),
    });

    await app.request(
      "/webhooks/stripe",
      signedWebhook({
        id: "evt_voltou",
        created: 1_790_000_100,
        object: "event",
        type: "checkout.session.completed",
        data: {
          object: {
            object: "checkout.session",
            customer: "cus_v",
            subscription: "sub_v",
            metadata: { organizationId: org, plan: "pro" },
          },
        },
      }),
    );

    const [row] = await db.select().from(orgPlans).where(eq(orgPlans.organizationId, org));
    expect(row).toMatchObject({ plan: "pro", previousPlan: null });
    expect(row!.downgradedAt).toBeNull();
  });
});
