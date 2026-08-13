import "dotenv/config";
import { serve } from "@hono/node-server";
import Stripe from "stripe";
import { createDb } from "@kostlens/db";
import { createAuth } from "@kostlens/auth";
import { renderEmail } from "@kostlens/shared";
import { createApp } from "./app.js";
import { cancelOrgSubscription, type BillingConfig } from "./billing.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}
const secret = process.env.BETTER_AUTH_SECRET;
if (!secret) {
  console.error("BETTER_AUTH_SECRET is required");
  process.exit(1);
}

const db = createDb(databaseUrl);
// Google OAuth turns on by env alone, same pattern as billing.
const google =
  process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET
    ? { clientId: process.env.GOOGLE_CLIENT_ID, clientSecret: process.env.GOOGLE_CLIENT_SECRET }
    : undefined;

// "Forgot password" turns on with Resend (email delivery), same pattern.
const resendKey = process.env.RESEND_API_KEY;
// Not a noreply address on purpose: a customer who answers "the link didn't
// work" must reach a human, and providers score senders that refuse replies
// worse. It reads transactional without pretending to be a support desk.
const resendFrom = process.env.RESEND_FROM ?? "KostLens <account@kostlens.com>";
const sendResetPassword = resendKey
  ? async ({ email, name, url }: { email: string; name: string; url: string; token: string }) => {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { authorization: `Bearer ${resendKey}`, "content-type": "application/json" },
        // HTML **and** text. The old comment here argued for text-only on delivery
        // grounds, and the concern was right. That is why the text version still goes
        // along, which is what the filters reward. What changed: with no branding at
        // all, an email asking you to click a link is indistinguishable from
        // phishing, and the RIGHT person does the right thing, which is not to click.
        // The branding here is drawn in HTML, never a remote image (see renderEmail).
        // The expiry below is pinned in createAuth.
        body: JSON.stringify({
          from: resendFrom,
          to: [email],
          subject: "Reset your KostLens password",
          ...renderEmail({
            heading: "Reset your password",
            paragraphs: [
              `Hi ${name || "there"},`,
              "Someone asked to reset the password for your KostLens account. Choose a new one with the button below.",
              "The link expires in 1 hour.",
            ],
            action: { label: "Choose a new password", url },
            footnote: "If this wasn't you, ignore this email. Your password stays as it is.",
          }),
        }),
      });
      if (!res.ok) throw new Error(`resend HTTP ${res.status}`);
    }
  : undefined;

// Email verification: sent at signup (it does NOT block signing in) and required
// when changing email. Delivery errors are swallowed on purpose: a Resend failure
// must never block a signup.
const sendVerificationEmail = resendKey
  ? async ({ email, url }: { email: string; url: string }) => {
      try {
        const res = await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: { authorization: `Bearer ${resendKey}`, "content-type": "application/json" },
          body: JSON.stringify({
            from: resendFrom,
            to: [email],
            subject: "Confirm your KostLens email",
            ...renderEmail({
              heading: "Confirm your email",
              paragraphs: ["Confirm this address to secure your KostLens account."],
              action: { label: "Confirm email", url },
              footnote: "If this wasn't you, you can ignore this email.",
            }),
          }),
        });
        if (!res.ok) console.error(`verification email: resend HTTP ${res.status}`);
      } catch (err) {
        console.error("verification email failed:", err);
      }
    }
  : undefined;

/**
 * Team invitations by email.
 *
 * This was the one transactional email that was never wired: password reset and
 * address confirmation both went out, and the invitation did not. The dashboard
 * covered for it by showing the link to copy, with a caption promising email
 * "once email is configured", so nothing looked broken from the inside.
 *
 * From the OUTSIDE it was the paid plan's main feature half-built. Inviting a
 * colleague is the moment someone stops evaluating alone and brings the team in,
 * which is the moment the account becomes a sale, and it required the inviter to
 * copy a URL into Slack and explain what it was. The link stays on screen, since
 * an invitation that lands in spam still needs a way through.
 *
 * Errors are swallowed like the verification email's: Resend being down must not
 * turn into a failed invitation, because the record is already created and the
 * link already works.
 */
const sendInvitationEmail = resendKey
  ? async ({
      email,
      organizationName,
      inviterName,
      url,
    }: {
      email: string;
      organizationName: string;
      inviterName: string;
      url: string;
    }) => {
      try {
        const res = await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: { authorization: `Bearer ${resendKey}`, "content-type": "application/json" },
          body: JSON.stringify({
            from: resendFrom,
            to: [email],
            // The organization in the subject, because the recipient may have
            // no idea what KostLens is and every idea what their company is.
            subject: `${inviterName || "Someone"} invited you to ${organizationName} on KostLens`,
            ...renderEmail({
              heading: `Join ${organizationName}`,
              paragraphs: [
                `${inviterName || "A teammate"} invited you to ${organizationName} on KostLens, where the team tracks what its AI costs.`,
                "You will see spend per customer, per feature and per model, across every provider the team uses.",
              ],
              action: { label: "Accept the invitation", url },
              footnote:
                "Sign in with this email address, or create an account with it. If you were not expecting this, ignore the email and nothing happens.",
            }),
          }),
        });
        if (!res.ok) console.error(`invitation email: resend HTTP ${res.status}`);
      } catch (err) {
        console.error("invitation email failed:", err);
      }
    }
  : undefined;

// Billing turns on by env alone. No code changes when the account arrives.
// Assembled BEFORE auth: deleting an account has to cancel the subscription, and
// for that auth receives a callback that only exists if billing exists.
let billing: BillingConfig | null = null;
const {
  STRIPE_SECRET_KEY,
  STRIPE_WEBHOOK_SECRET,
  STRIPE_PRICE_PRO,
  STRIPE_PRICE_SCALE,
  BILLING_SUCCESS_URL,
  BILLING_CANCEL_URL,
} = process.env;
if (STRIPE_SECRET_KEY && STRIPE_WEBHOOK_SECRET && STRIPE_PRICE_PRO && STRIPE_PRICE_SCALE) {
  billing = {
    stripe: new Stripe(STRIPE_SECRET_KEY),
    webhookSecret: STRIPE_WEBHOOK_SECRET,
    successUrl: BILLING_SUCCESS_URL ?? "http://localhost:5173/billing/success",
    cancelUrl: BILLING_CANCEL_URL ?? "http://localhost:5173/billing/cancel",
    priceIds: { pro: STRIPE_PRICE_PRO, scale: STRIPE_PRICE_SCALE },
  };
}

const auth = createAuth(db, {
  secret,
  baseURL: process.env.BETTER_AUTH_URL,
  google,
  sendResetPassword,
  sendVerificationEmail,
  sendInvitationEmail,
  // Where the accept-invitation link points. Without it the email would carry a
  // localhost URL in production, which is the kind of bug that only shows up in
  // somebody else's inbox.
  appOrigin: process.env.BETTER_AUTH_URL,
  // Cancel in Stripe before the subscription id is deleted along with the org.
  // Without this, deleting the account deletes everything on our side and the card
  // keeps being charged, with no record left to work out whose charge it is.
  onBeforeOrgPurge: billing
    ? (organizationId) => cancelOrgSubscription(billing!, db, organizationId)
    : undefined,
});
const adminEmails = (process.env.ADMIN_EMAILS ?? "")
  .split(",")
  .map((e) => e.trim())
  .filter(Boolean);

const connections = process.env.CONNECTIONS_MASTER_KEY
  ? { masterKey: process.env.CONNECTIONS_MASTER_KEY }
  : null;

const app = createApp({
  db,
  auth,
  adminEmails,
  billing,
  connections,
  features: {
    googleAuth: Boolean(google),
    passwordReset: Boolean(sendResetPassword),
    emailVerification: Boolean(sendVerificationEmail),
  },
  appOrigin: process.env.BETTER_AUTH_URL,
});

const port = Number(process.env.PORT ?? 8788);
serve({ fetch: app.fetch, port }, (info) => {
  console.log(`kostlens api listening on :${info.port}`);
});
