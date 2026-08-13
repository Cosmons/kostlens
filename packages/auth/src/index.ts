import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware, getSessionFromCtx, isAPIError } from "better-auth/api";
import { getCurrentAuthContext } from "@better-auth/core/context";
import { and, eq, sql } from "drizzle-orm";
import { PLANS, isPlanId } from "@kostlens/shared";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { organization as organizationPlugin } from "better-auth/plugins";
import {
  account,
  invitation,
  member,
  orgPlans,
  organization,
  purgeOrg,
  recordAudit,
  purgeUserOrgs,
  session,
  user,
  verification,
  type Db,
} from "@kostlens/db";

/**
 * Who is performing the action, in the hooks that do not say.
 *
 * The team hooks hand over who the action HAPPENED TO (the removed member, the
 * one whose role changed) and never who did it, so removing a person and
 * changing a role were landing in the log with no author. That is bad in
 * precisely the two most sensitive actions a team has: taking away someone's
 * access, and promoting someone to owner.
 *
 * better-auth runs each request inside an async context
 * (`runWithEndpointContext`), and the hooks run inside the endpoint, so the
 * context is still in force when they execute: the caller's session can be read
 * without a generic hook and without global state of our own. The storage lives
 * on better-auth's own global object, so it does not depend on the package
 * resolving from a single place.
 *
 * Returns an empty author instead of throwing when there is no request around
 * it (a script calling the server API, for instance). Losing the author of one
 * line is acceptable; bringing down a member removal because of logging it is
 * not. Same choice recordAudit already makes.
 */
async function callerFromRequest(): Promise<{ actorUserId?: string; actorEmail: string }> {
  try {
    const ctx = await getCurrentAuthContext();
    const caller = ctx.context.session?.user;
    return caller ? { actorUserId: caller.id, actorEmail: caller.email } : { actorEmail: "" };
  } catch {
    return { actorEmail: "" };
  }
}

export interface CreateAuthOptions {
  secret: string;
  baseURL?: string;
  /** Extra origins allowed to hit auth endpoints (e.g. the Vite dev server). */
  trustedOrigins?: string[];
  /** Google OAuth credentials. Absent = "Continue with Google" stays off. */
  google?: { clientId: string; clientSecret: string };
  /**
   * E-mail sender for "forgot password". Absent = the reset route stays off
   * (same env-gated pattern as billing/Google, lighting up with Resend).
   */
  sendResetPassword?: (input: {
    email: string;
    name: string;
    url: string;
    token: string;
  }) => Promise<void>;
  /** Verifies e-mail ownership. Absent = verification stays off (env-gated). */
  sendVerificationEmail?: (input: { email: string; url: string }) => Promise<void>;
  /**
   * Sends team invitations. Absent = invitations still work, the inviter
   * just copies the link from the dashboard instead.
   */
  sendInvitationEmail?: (input: {
    email: string;
    organizationName: string;
    inviterName: string;
    url: string;
  }) => Promise<void>;
  /** Public origin of the dashboard, used to build invitation links. */
  appOrigin?: string;
  /**
   * Called right BEFORE the organization is deleted, with its id.
   *
   * It exists so billing can cancel the subscription while the id is still in
   * the database: the purge deletes the row holding the subscription id, and
   * without this hook the customer deletes their account and the card keeps
   * being charged with no record left behind. A callback because this package
   * does not know about Stripe, and should not.
   */
  onBeforeOrgPurge?: (organizationId: string) => Promise<void>;
}

/**
 * Better Auth factory. Sessions + email/password + organizations.
 * Injecting Db keeps it testable against PGlite, same as everything else.
 */
export function createAuth(db: Db, options: CreateAuthOptions) {
  /**
   * Is there room for one more person in this organization?
   *
   * One function for the three hooks that fill a team, because three copies
   * became three rules: that is how the cap ended up enforced on a path the
   * screen does not use and not enforced on the two it does.
   *
   * `countPending` exists because inviting and accepting count different
   * things. On an invite, an open invitation takes a seat (otherwise ten
   * invitations in the same afternoon all get through). On an accept it does
   * not: the invitation being accepted is one of the pending ones and would
   * block itself.
   */
  async function assertSeatAvailable(
    organizationId: string,
    { countPending }: { countPending: boolean },
  ): Promise<void> {
    const [row] = await db
      .select({ plan: orgPlans.plan })
      .from(orgPlans)
      .where(eq(orgPlans.organizationId, organizationId))
      .limit(1);
    const plan = row && isPlanId(row.plan) ? row.plan : "free";
    const limit = PLANS[plan].maxMembers;
    if (limit === Infinity) return;

    const [taken] = await db
      .select({ n: sql<string>`count(*)` })
      .from(member)
      .where(eq(member.organizationId, organizationId));
    let seats = Number(taken?.n ?? 0);

    if (countPending) {
      const [pending] = await db
        .select({ n: sql<string>`count(*)` })
        .from(invitation)
        .where(
          and(eq(invitation.organizationId, organizationId), eq(invitation.status, "pending")),
        );
      seats += Number(pending?.n ?? 0);
    }

    if (seats >= limit) {
      throw new APIError("PAYMENT_REQUIRED", {
        message:
          limit === 1
            ? "The Free plan is for one person. Upgrade to invite your team."
            : `This plan includes ${limit} people. Upgrade to invite more.`,
      });
    }
  }

  return betterAuth({
    database: drizzleAdapter(db, {
      provider: "pg",
      schema: { user, session, account, verification, organization, member, invitation },
    }),
    secret: options.secret,
    baseURL: options.baseURL ?? "http://localhost:8788",
    trustedOrigins: options.trustedOrigins,
    /**
     * 30 days, rolling with every day of use.
     *
     * The library default is 7 days, which is a bank's number: for a cost
     * dashboard, being signed out every week is pure friction. Nobody moves
     * money here, they read numbers. Stripe, Vercel and GitHub keep the login
     * for weeks for the same reason.
     *
     * A one-day `updateAge` makes the session ROLL: every day the person uses
     * it pushes the expiry forward. Whoever uses it is never signed out;
     * whoever disappeared for 30 days is. Without that, 30 days would be a
     * fixed deadline and the person would take the hit in the middle of closing
     * a month, which is exactly when they need the screen most.
     *
     * What offsets the longer window already exists: the list of active sessions
     * with "sign out every other session", and a password change dropping the
     * rest (`revokeOtherSessions` in Account.tsx). The window is a timer; that
     * list is the emergency button. They are different things and both stay.
     */
    session: {
      expiresIn: 60 * 60 * 24 * 30,
      updateAge: 60 * 60 * 24,
    },
    emailAndPassword: {
      enabled: true,
      // The reset email tells the user "expires in 1 hour". This is the same
      // number the library would default to, written down so the copy and the
      // token can never drift apart on a dependency bump.
      resetPasswordTokenExpiresIn: 3600,
      sendResetPassword: options.sendResetPassword
        ? async ({ user, url, token }) => {
            await options.sendResetPassword!({ email: user.email, name: user.name, url, token });
          }
        : undefined,
    },
    emailVerification: options.sendVerificationEmail
      ? {
          // Sent at signup, but it does NOT block signing in (no friction): it
          // only confirms the address. Google arrives verified by Google itself.
          sendOnSignUp: true,
          autoSignInAfterVerification: true,
          sendVerificationEmail: async ({ user, url }) => {
            await options.sendVerificationEmail!({ email: user.email, url });
          },
        }
      : undefined,
    socialProviders: options.google ? { google: options.google } : undefined,
    // Anti brute-force: strict on credential attacks, loose on session reads
    // (the SPA calls get-session often). Memory storage, single instance.
    rateLimit: {
      enabled: true,
      window: 60,
      max: 120,
      customRules: {
        "/sign-in/email": { window: 60, max: 10 },
        "/sign-up/email": { window: 60, max: 20 },
        "/change-password": { window: 60, max: 10 },
        "/change-email": { window: 60, max: 10 },
        "/delete-user": { window: 60, max: 10 },
      },
    },
    user: {
      changeEmail: {
        enabled: true,
        // With verification on (Resend), changing an email requires confirming
        // the new address, which closes "change it to an email I do not
        // control". Without Resend (dev/test) the change goes through directly,
        // since there is no way to send the link.
        updateEmailWithoutVerification: !options.sendVerificationEmail,
        sendChangeEmailVerification: options.sendVerificationEmail
          ? async ({ newEmail, url }: { newEmail: string; url: string }) => {
              await options.sendVerificationEmail!({ email: newEmail, url });
            }
          : undefined,
      },
      deleteUser: {
        enabled: true,
        // Data protection: organizations where this user was the last member go
        // entirely (projects, events, keys, rollups) BEFORE the user row drops.
        beforeDelete: async (deletingUser) => {
          await purgeUserOrgs(db, deletingUser.id, options.onBeforeOrgPurge);
        },
      },
    },
    /**
     * Leaving the organization on your own, which passes through no hook at all.
     *
     * The plugin deletes the member directly on the leave route and does not
     * call afterRemoveMember, so this was the one team exit invisible to the
     * log: a person with access left by themselves and no line was left behind.
     * In an investigation that is a real hole, because the question "who had
     * access in March?" is answered by the list of joins and exits.
     *
     * This is the generic hook rather than the organization one because it is
     * the only place that sees this route. It reads the session through the
     * public path (getSessionFromCtx) instead of relying on the context having
     * been filled in by the endpoint middleware: leaving is a rare action, one
     * extra read costs nothing, and the author is the entire information on this
     * line.
     */
    hooks: {
      after: createAuthMiddleware(async (ctx) => {
        if (ctx.path !== "/organization/leave") return;
        // A blocked attempt (the only owner cannot leave) is not an exit:
        // recording the error as if it were would fill the log with things that
        // did not happen.
        if (isAPIError(ctx.context.returned)) return;

        const session = await getSessionFromCtx(ctx);
        const organizationId = (ctx.body as { organizationId?: string } | undefined)?.organizationId;
        if (!session?.user || !organizationId) return;

        await recordAudit(db, {
          organizationId,
          actorUserId: session.user.id,
          actorEmail: session.user.email,
          action: "member.left",
          target: session.user.email,
        });
      }),
    },
    plugins: [
      organizationPlugin({
        /**
         * Invitations work with or without email. `sendInvitationEmail` only
         * fires once a mail provider is wired; until then the dashboard
         * shows the invite link to copy by hand, so a team can onboard
         * today instead of waiting on an env var.
         */
        sendInvitationEmail: options.sendInvitationEmail
          ? async ({ email, invitation: inv, organization: org, inviter }) => {
              await options.sendInvitationEmail!({
                email,
                organizationName: org.name,
                inviterName: inviter.user.name || inviter.user.email,
                url: `${options.appOrigin ?? ""}/accept-invite?id=${inv.id}`,
              });
            }
          : undefined,
        organizationHooks: {
          /**
           * The plan's people cap, on all THREE paths that fill a team.
           *
           * The second person is the line between an individual and a company,
           * and it is what the product charges for (see PLANS): there is no
           * middle ground between one person and two, and anyone who needs
           * someone else looking with them is a team.
           *
           * This used to live only in `beforeAddMember`, and the cap did not
           * work. That hook runs on `/organization/add-member` and on creating
           * the organization, and NOT on the invite or the accept, which is
           * where the product's only screen goes. The invitation went out with a
           * 200 and the person got in: on the free plan a whole team fitted.
           * Nothing turned red, and a green test still claimed this was how it
           * should be.
           *
           * Now it is all three, and each covers a case the others cannot see:
           *
           * - `beforeCreateInvitation` is where it can be EXPLAINED, which is
           *   why it is the one that matters. Letting the invitation go out and
           *   failing when the other person clicks puts the error in front of
           *   someone who cannot fix it, after they already created an account.
           * - `beforeAcceptInvitation` closes the window between inviting and
           *   accepting. A legitimate invitation from when there was room must
           *   not get in after a downgrade, and two invitations from the same
           *   afternoon must not both be accepted in the same minute.
           * - `beforeAddMember` covers direct addition, which our screen does
           *   not use but the API exposes.
           */
          beforeCreateInvitation: async ({ organization: org }) => {
            // Counts open invitations along with members: without that, ten
            // invitations fired off in the same afternoon would all pass,
            // because none of them is a member yet.
            await assertSeatAvailable(org.id, { countPending: true });
          },
          beforeAcceptInvitation: async ({ organization: org }) => {
            // Here open invitations are NOT counted: the one being accepted is
            // one of them, and it would block itself.
            await assertSeatAvailable(org.id, { countPending: false });
          },
          beforeAddMember: async ({ organization: org }) => {
            await assertSeatAvailable(org.id, { countPending: false });
          },
          /**
           * Who joined and who left the team, in the activity log.
           *
           * "Who let this person into our account?" is the first security
           * question any company asks, and until now the log did not answer it:
           * it covered projects, keys, rates and budgets, and the team slipped
           * past precisely because it lives in the plugin rather than in our API.
           *
           * The INVITE is the line that matters, not the accept: the invite is
           * where someone on the inside decides to grant access. The accept goes
           * in too, because it marks when the access actually came to exist.
           */
          afterCreateInvitation: async ({ invitation: inv, inviter, organization: org }) => {
            await recordAudit(db, {
              organizationId: org.id,
              actorUserId: inviter.id,
              actorEmail: inviter.email,
              action: "member.invited",
              target: inv.email,
              details: { role: inv.role },
            });
          },
          afterAcceptInvitation: async ({ member: joined, user: who, organization: org }) => {
            await recordAudit(db, {
              organizationId: org.id,
              actorUserId: who.id,
              actorEmail: who.email,
              action: "member.joined",
              target: who.email,
              details: { role: joined.role },
            });
          },
          /**
           * Taking away someone's access and promoting someone to owner: the two
           * most sensitive team actions, and the two where the hook does not say
           * who did it. The author comes from the request's session (see
           * callerFromRequest).
           */
          afterRemoveMember: async ({ user: removed, organization: org }) => {
            await recordAudit(db, {
              organizationId: org.id,
              ...(await callerFromRequest()),
              action: "member.removed",
              target: removed.email,
            });
          },
          afterUpdateMemberRole: async ({ member: updated, previousRole, user: who, organization: org }) => {
            await recordAudit(db, {
              organizationId: org.id,
              ...(await callerFromRequest()),
              action: "member.role_changed",
              target: who.email,
              // The PREVIOUS role is what makes the line readable: "from member
              // to owner" is privilege escalation, "is now owner" says nothing.
              details: { from: previousRole, to: updated.role },
            });
          },
          // The plugin only cascades member/invitation. Everything else keys
          // off organization_id as plain text with no FK. Without this the
          // org's projects, rollups and (worst) its still-valid API keys
          // survive, and data keeps flowing into a tenant nobody can see.
          beforeDeleteOrganization: async ({ organization: org }) => {
            // Same reason as beforeDelete: cancel the subscription while its id
            // is still in the database. After the purge it is too late.
            await options.onBeforeOrgPurge?.(org.id);
            await purgeOrg(db, org.id);
          },
        },
      }),
    ],
  });
}

export type Auth = ReturnType<typeof createAuth>;
