import { Hono, type Context, type Next } from "hono";
import { bodyLimit } from "hono/body-limit";
import { RateLimiter } from "@kostlens/ingest";
import { PLANS, isPlanId, retentionDaysFor, retentionFloorDay } from "@kostlens/shared";
import type { PgColumn } from "drizzle-orm/pg-core";
import { randomBytes, createHash } from "node:crypto";
import { and, desc, eq, gt, gte, ilike, isNull, lt, lte, or, sql } from "drizzle-orm";
import {
  alerts,
  apiKeys,
  auditLog,
  budgets,
  deploys,
  events as eventsTable,
  importedUsageDaily,
  jobRuns,
  member,
  modelPrices,
  organization,
  orgPlans,
  projects,
  subscriptions,
  usageDaily,
  monthCloses,
  user,
  userDaily,
  findPriceAt,
  PostgresEventStore,
  purgeProjects,
  rebuildRollups,
  recordAudit,
  type Db,
} from "@kostlens/db";
import { parseUsageCsv } from "./csv-import.js";
import type { Auth } from "@kostlens/auth";
import { calculateCostUsd, tokenizerRatioFor } from "@kostlens/shared";
import { daysInMonthUtc, projectMonthUsd, roundUsd } from "./projection.js";
import {
  applyStripeEvent,
  createCheckoutUrl,
  createPortalUrl,
  isPaidPlan,
  type BillingConfig,
} from "./billing.js";
import {
  encryptSecret,
  maskKey,
  recordSyncOutcome,
  syncConnection,
  verifyAdminKey,
} from "@kostlens/connectors";
import { providerConnections } from "@kostlens/db";

type Env = { Variables: { userId: string; userEmail: string } };

/**
 * Refuses a label that looks like a credential.
 *
 * It really happened: on a screen full of key fields it is easy to paste the key
 * into the wrong one. The label is stored in PLAIN TEXT. It exists to be read in
 * a list, so a secret sitting there is exposed to anyone with database access and
 * its owner never finds out. Cheap to refuse, expensive to discover later.
 */
/** Validated before the uuid cast: a malformed cursor is a 400, never a Postgres 500. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Above this the admin screen uses the ESTIMATE instead of counting for real.
 *
 * `count(*)` on the `events` table is a full scan, measured at 964 ms with 10
 * million rows, and the cost is linear. The mistake I had made was sizing this by
 * ONE customer's ceiling (65 million): the table holds everyone's events added
 * together. A dozen high-volume accounts already pass half a billion rows, and
 * then the screen locks up for nearly a minute while holding one of the pool's
 * ten connections.
 *
 * Below the threshold an exact count costs less than half a second, and early on
 * it is worth more: every event is visible to the naked eye and a rounded number
 * lies. Above it, the estimate autovacuum already maintains for free is worth
 * more: instant, off by a little, and the response says it is approximate instead
 * of faking precision.
 */
const EXACT_EVENT_COUNT_BELOW = 5_000_000;

/**
 * Neutralises LIKE wildcards in whatever the person typed.
 *
 * Without this, a `%` in a search field matches everything and `_` matches any
 * character. The filter would start returning rows that do not contain the text
 * being searched for, with no sign that the search had been reinterpreted.
 */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

const CREDENTIAL_PREFIXES = [
  /^sk-/i, // OpenAI, Anthropic
  /^ghp_|^github_pat_/i, // GitHub
  /^kl_live_/i, // our own
  /^AIza|^AQ\./, // Google
  /^xox[baprs]-/i, // Slack
  /^key_[A-Za-z0-9]{16,}/i, // Cursor
];

function looksLikeSecret(text: string): boolean {
  const t = text.trim();
  if (t.length < 20) return false;
  if (CREDENTIAL_PREFIXES.some((re) => re.test(t))) return true;

  /**
   * Outside the known prefixes, it only refuses what LOOKS random: 32+ characters
   * mixing upper case, lower case and digits, with no space and no hyphen.
   *
   * The hyphen is what separates this case from a legitimate label. The first
   * version of this rule looked only at length and refused
   * "staging-checkout-api-billing-service", forty characters of a perfectly
   * normal name. Blocking the action of someone who did nothing wrong is worse
   * than the risk the rule is trying to cover.
   */
  if (t.length < 32 || /[\s-]/.test(t)) return false;
  return /[a-z]/.test(t) && /[A-Z]/.test(t) && /[0-9]/.test(t);
}

export interface CreateAppOptions {
  db: Db;
  auth: Auth;
  /** E-mails with access to /admin/* (lowercase). Empty = admin disabled. */
  adminEmails?: string[];
  /** Stripe wiring. Null/undefined = billing disabled (503 on checkout). */
  billing?: BillingConfig | null;
  /** Layer 1 (admin-key connections). Null = disabled (503). */
  connections?: { masterKey: string; fetchFn?: typeof fetch } | null;
  /** Feature discovery flags surfaced to the login screen (booleans only). */
  features?: { googleAuth?: boolean; passwordReset?: boolean; emailVerification?: boolean };
  /** Browser origin allowed to make cookie-authenticated writes. */
  appOrigin?: string;
}

/**
 * Dashboard API. Every /v1 route requires a session, and every
 * project-scoped route re-checks membership (project → organization →
 * member). Missing access returns 404, never 403: no resource enumeration.
 * The Krayli IDOR lesson, applied as a rule instead of a patch.
 */
export function createApp({
  db,
  auth,
  adminEmails = [],
  billing = null,
  connections = null,
  features = {},
  appOrigin = "https://app.kostlens.com",
}: CreateAppOptions) {
  const app = new Hono<Env>();
  const admins = new Set(adminEmails.map((e) => e.toLowerCase()));
  // The Vite dev server is same-origin in production but cross-origin locally.
  const allowedOrigins = new Set([appOrigin, "http://localhost:5173"]);
  const dashboardLimiter = new RateLimiter(600);

  // Stripe webhook: unauthenticated by design, verified by signature.
  // Mounted outside /v1 so the session middleware never touches it.
  app.post("/webhooks/stripe", async (c) => {
    if (!billing) return c.json({ error: "billing_disabled" }, 503);
    const signature = c.req.header("stripe-signature");
    if (!signature) return c.json({ error: "missing_signature" }, 400);
    const raw = await c.req.text();
    try {
      const event = billing.stripe.webhooks.constructEvent(
        raw,
        signature,
        billing.webhookSecret,
      );
      await applyStripeEvent(db, event, billing.priceIds);
      return c.json({ received: true });
    } catch {
      return c.json({ error: "invalid_signature" }, 400);
    }
  });

  app.get("/health", (c) => c.json({ ok: true }));

  // Better Auth owns everything under /api/auth (sign-up, sign-in, orgs...).
  app.on(["GET", "POST"], "/api/auth/*", (c) => auth.handler(c.req.raw));

  // Public (registered BEFORE the session middleware): the login screen asks
  // which sign-in methods exist. Booleans only, never config values.
  app.get("/v1/auth/providers", (c) =>
    c.json({
      google: !!features.googleAuth,
      passwordReset: !!features.passwordReset,
      emailVerification: !!features.emailVerification,
    }),
  );

  /**
   * Cross-site write guard. These routes authenticate with a cookie, and
   * Better Auth's own origin check only covers /api/auth/*. sameSite=lax
   * treats every *.kostlens.com origin as same-site, so the static landing
   * (or any subdomain) could POST here on a logged-in user's behalf.
   * A missing Origin (curl, server-to-server) is allowed: those aren't
   * browser-driven and carry no ambient cookie.
   */
  const guardOrigin = async (c: Context<Env>, next: Next) => {
    if (c.req.method === "GET" || c.req.method === "HEAD") return next();
    const origin = c.req.header("origin");
    if (origin && !allowedOrigins.has(origin)) {
      return c.json({ error: "forbidden_origin" }, 403);
    }
    return next();
  };

  // Body cap (defence in depth, on top of Caddy's 2MB): closes the "unlimited
  // body" case if the API ends up exposed without the proxy. Outside /webhooks
  // (Stripe reads the raw body) and /api/auth (Better Auth's territory).
  const limitBody = bodyLimit({
    maxSize: 1024 * 1024,
    onError: (c) => c.json({ error: "payload_too_large" }, 413),
  });
  // File import is the dashboard's only large body: a whole team's usage export
  // does not fit in 1MB. The cap here matches Caddy's (2MB), and above that the
  // response asks for one month at a time instead of truncating silently.
  app.use(
    "/v1/projects/:id/import",
    bodyLimit({
      maxSize: 2 * 1024 * 1024,
      onError: (c) =>
        c.json(
          { error: "payload_too_large", detail: "The file is over 2 MB. Export one month at a time." },
          413,
        ),
    }),
  );
  app.use("/v1/*", limitBody);
  app.use("/admin/*", limitBody);
  app.use("/v1/*", guardOrigin);
  app.use("/admin/*", guardOrigin);

  app.use("/v1/*", async (c, next) => {
    const sessionData = await auth.api.getSession({ headers: c.req.raw.headers });
    if (!sessionData) return c.json({ error: "unauthorized" }, 401);
    c.set("userId", sessionData.user.id);
    c.set("userEmail", sessionData.user.email);

    // Per-user ceiling: a logged-in script shouldn't be able to hammer the
    // single Postgres box. Generous enough that the SPA never notices.
    if (!dashboardLimiter.allow(sessionData.user.id)) {
      return c.json({ error: "rate_limited" }, 429);
    }
    await next();
  });

  // Lightweight "who am I" for the SPA: drives the conditional Admin nav.
  // Never leaks the allowlist, just whether THIS user is on it.
  app.get("/v1/me", (c) =>
    c.json({ isAdmin: admins.has((c.get("userEmail") ?? "").toLowerCase()) }),
  );

  // ---------- Admin (internal) ----------
  // Allowlist by e-mail; non-admins get 404 so the area's existence is
  // never revealed. Powers: platform stats, price-table management (no
  // more code edits to add a model) and manual plan overrides (pre-Stripe).

  app.use("/admin/*", async (c, next) => {
    const sessionData = await auth.api.getSession({ headers: c.req.raw.headers });
    if (!sessionData || !admins.has(sessionData.user.email.toLowerCase())) {
      return c.json({ error: "not_found" }, 404);
    }
    await next();
  });

  /**
   * How many events are stored. Exact while that is cheap, estimated after. See
   * EXACT_EVENT_COUNT_BELOW.
   */
  const countEventsFast = async (): Promise<{ n: number; approximate: boolean }> => {
    const { rows } = (await db.execute(sql`
      SELECT coalesce(reltuples, -1)::bigint AS n
        FROM pg_class WHERE oid = 'events'::regclass
    `)) as unknown as { rows: { n: string | number }[] };
    const estimate = Number(rows[0]?.n ?? -1);

    // -1 = a table never analysed (freshly created). Counting for real is the only
    // way to get a number, and on a table in that state it is instant.
    if (estimate < 0 || estimate < EXACT_EVENT_COUNT_BELOW) {
      const [exact] = await db.select({ n: sql<string>`count(*)` }).from(eventsTable);
      return { n: Number(exact?.n ?? 0), approximate: false };
    }
    return { n: estimate, approximate: true };
  };

  app.get("/admin/stats", async (c) => {
    // In parallel: these are independent queries and the screen was waiting for
    // the sum of all their times, one after another, for no reason at all.
    const [[users], [orgs], [projs], evts, [cost]] = await Promise.all([
      db.select({ n: sql<string>`count(*)` }).from(user),
      db.select({ n: sql<string>`count(*)` }).from(organization),
      db.select({ n: sql<string>`count(*)` }).from(projects),
      countEventsFast(),
      db.select({ usd: sql<string>`coalesce(sum(${usageDaily.costUsd}), 0)` }).from(usageDaily),
    ]);
    // The health number that matters: every one of these is a customer
    // looking at $0 for a call that cost them money.
    const [unpriced] = await db
      .select({ n: sql<string>`count(*)` })
      .from(eventsTable)
      .where(eq(eventsTable.priceUnknown, true));
    const unpricedModels = await db
      .select({
        provider: eventsTable.provider,
        model: eventsTable.model,
        events: sql<string>`count(*)`,
      })
      .from(eventsTable)
      .where(eq(eventsTable.priceUnknown, true))
      .groupBy(eventsTable.provider, eventsTable.model)
      .orderBy(desc(sql`count(*)`))
      .limit(20);

    // Distribution by plan. Counted from organization (inner join) rather than
    // from org_plans directly, so orphaned override rows with no real
    // organization are left out. Free is whatever remains, so the three always
    // add up to the total number of organizations.
    const planRows = await db
      .select({ plan: orgPlans.plan, n: sql<string>`count(*)` })
      .from(organization)
      .innerJoin(orgPlans, eq(orgPlans.organizationId, organization.id))
      .groupBy(orgPlans.plan);
    const planN = (p: string) => Number(planRows.find((r) => r.plan === p)?.n ?? 0);
    const proCount = planN("pro");
    const scaleCount = planN("scale");

    // Signup feed, read only: who came in most recently. Replaces the useful half
    // of the old orgs table (the other half was the override, which is gone). No
    // editable plan here: this screen only observes.
    const recentOrgs = await db
      .select({
        id: organization.id,
        name: organization.name,
        plan: sql<string>`coalesce(${orgPlans.plan}, 'free')`,
        source: orgPlans.source,
        createdAt: organization.createdAt,
      })
      .from(organization)
      .leftJoin(orgPlans, eq(orgPlans.organizationId, organization.id))
      .orderBy(desc(organization.createdAt))
      .limit(10);

    /**
     * Signups per day for the last 30 days, and where they came from.
     *
     * The only number that decides anything: a visitor who does not sign up
     * never pays. It is here and not in an analytics tool because it is already
     * in the database, and because the privacy policy rules out the page-side
     * script that would answer it worse.
     *
     * generate_series and not a GROUP BY on its own, so a day with no signups
     * comes back as a zero instead of disappearing. A missing day in a series
     * reads as "no data", and the two are opposite answers.
     */
    const signupSeries = await db
      .execute(
        sql`select to_char(d.day, 'YYYY-MM-DD') as day,
                   count(o.id)::int as n
              from generate_series(
                     (current_date - interval '29 days')::date, current_date, interval '1 day'
                   ) as d(day)
              left join "organization" o on o.created_at::date = d.day
             group by d.day
             order by d.day`,
      )
      .then((r) => r.rows as { day: string; n: number }[])
      .catch(() => []);

    /** Which links actually bring people who sign up. NULL means no ?from= at all. */
    const sources = await db
      .execute(
        sql`select coalesce(nullif(source, ''), 'direct') as source, count(*)::int as n
              from org_plans
             group by 1 order by n desc limit 10`,
      )
      .then((r) => r.rows as { source: string; n: number }[])
      .catch(() => []);

    /**
     * Are the background jobs still alive?
     *
     * Everything else on this screen describes data that arrived. This describes
     * the machinery that keeps it true, and it is the only part that can fail
     * without producing a single visible symptom: the price sync stopping does
     * not blank a screen or error a request, it just quietly freezes the catalog
     * while every cost in the product drifts.
     *
     * Read straight from the heartbeat table rather than from a monitoring
     * service, for the same reason the signup count is: it is already here, and
     * an operator who has to open a second tool checks it once and never again.
     */
    const jobs = await db
      .select()
      .from(jobRuns)
      .orderBy(jobRuns.name)
      .catch(() => []);

    /**
     * The size of the database and of the three tables that grow.
     *
     * `events` has per-plan retention and levels off on its own. The other two are
     * kept forever, on purpose: they are what makes the charts and the monthly
     * totals outlive the per-call detail ageing out.
     *
     * The one that deserves an eye is `user_daily`: its grain is (project, day,
     * end customer), so its size does not depend on us, it depends on how many
     * customers OUR customer has. `usage_daily` is (project, day, provider, model,
     * feature): dozens of rows a day, never thousands.
     *
     * This is here because growth is silent: without a number on screen, the day
     * it passes what is acceptable arrives as a slow query, not as a warning. If
     * `pg_database_size` is unavailable (a database without permission), the panel
     * shows zero instead of breaking.
     */
    const storage = await db
      .execute(
        sql`select
              pg_database_size(current_database())::bigint as db,
              pg_total_relation_size('events')::bigint as events,
              pg_total_relation_size('usage_daily')::bigint as usage_daily,
              pg_total_relation_size('user_daily')::bigint as user_daily`,
      )
      .then((r) => (r.rows[0] ?? null) as Record<string, string | number> | null)
      .catch(() => null);

    return c.json({
      users: Number(users?.n ?? 0),
      organizations: Number(orgs?.n ?? 0),
      signupsPerDay: signupSeries,
      signupSources: sources,
      jobs: jobs.map((j) => ({
        name: j.name,
        lastSuccessAt: j.lastSuccessAt?.toISOString() ?? null,
        lastFailureAt: j.lastFailureAt?.toISOString() ?? null,
        lastError: j.lastError,
        consecutiveFailures: j.consecutiveFailures,
      })),
      projects: Number(projs?.n ?? 0),
      events: evts.n,
      storageBytes: {
        database: Number(storage?.db ?? 0),
        events: Number(storage?.events ?? 0),
        usageDaily: Number(storage?.usage_daily ?? 0),
        userDaily: Number(storage?.user_daily ?? 0),
      },
      /** true = it came from the planner's estimate; the screen shows "≈". */
      eventsApproximate: evts.approximate,
      trackedCostUsd: Number(cost?.usd ?? 0),
      unpricedEvents: Number(unpriced?.n ?? 0),
      unpricedModels: unpricedModels.map((u) => ({
        provider: u.provider,
        model: u.model,
        events: Number(u.events),
      })),
      planCounts: {
        free: Number(orgs?.n ?? 0) - proCount - scaleCount,
        pro: proCount,
        scale: scaleCount,
      },
      recentOrgs,
    });
  });

  app.get("/admin/prices", async (c) => {
    const rows = await db
      .select()
      .from(modelPrices)
      // Shared catalog only. Customers' negotiated rates are theirs, and
      // the admin screen is not the place to browse them.
      .where(isNull(modelPrices.projectId))
      .orderBy(modelPrices.provider, modelPrices.model, desc(modelPrices.effectiveFrom));
    return c.json({ prices: rows });
  });

  /**
   * Manual catalog write. Deliberately has no UI: it is the escape hatch
   * for when a public source publishes a number that is wrong for
   * EVERYONE, which the settling delay can only slow down, not prevent.
   * Routine maintenance is the sync's job and needs nobody.
   */
  app.post("/admin/prices", async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      provider?: string;
      model?: string;
      inputPerMTok?: number;
      outputPerMTok?: number;
      cachedInputPerMTok?: number;
      longContextThreshold?: number;
      longInputPerMTok?: number;
      longOutputPerMTok?: number;
      longCachedInputPerMTok?: number;
      effectiveFrom?: string;
      effectiveTo?: string;
    } | null;
    if (
      !body?.provider ||
      !body.model ||
      typeof body.inputPerMTok !== "number" ||
      typeof body.outputPerMTok !== "number"
    ) {
      return c.json({ error: "invalid_payload" }, 400);
    }
    const effectiveFrom = body.effectiveFrom ? new Date(body.effectiveFrom) : new Date();
    if (Number.isNaN(effectiveFrom.getTime())) return c.json({ error: "invalid_payload" }, 400);

    const [row] = await db
      .insert(modelPrices)
      .values({
        provider: body.provider,
        model: body.model,
        inputPerMTok: body.inputPerMTok.toFixed(6),
        outputPerMTok: body.outputPerMTok.toFixed(6),
        cachedInputPerMTok:
          typeof body.cachedInputPerMTok === "number" ? body.cachedInputPerMTok.toFixed(6) : null,
        longContextThreshold:
          typeof body.longContextThreshold === "number"
            ? Math.round(body.longContextThreshold)
            : null,
        longInputPerMTok:
          typeof body.longInputPerMTok === "number" ? body.longInputPerMTok.toFixed(6) : null,
        longOutputPerMTok:
          typeof body.longOutputPerMTok === "number" ? body.longOutputPerMTok.toFixed(6) : null,
        longCachedInputPerMTok:
          typeof body.longCachedInputPerMTok === "number"
            ? body.longCachedInputPerMTok.toFixed(6)
            : null,
        effectiveFrom,
        effectiveTo: body.effectiveTo ? new Date(body.effectiveTo) : null,
      })
      .returning();
    // priceUnknown events for this model are picked up by the backfill job.
    return c.json({ price: row }, 201);
  });

  /**
   * The API has exactly ONE project id: the twelve-character `public_id`.
   *
   * The UUID is still the primary key and never leaves the database. Both forms
   * were accepted for a while, so as not to break a saved link. But no saved link
   * existed: nothing outside the dashboard builds a project URL (not the SDK, not
   * MCP, not CI, not the alert email), and the product has no customers. Keeping
   * the second format would mean carrying forever a path no real request walks,
   * and a path nobody walks is where behaviour diverges without anyone seeing.
   *
   * Doing this now costs ten lines of test. After launch it would cost a migration
   * and a deprecation period, because by then the old format would be in someone
   * else's hands.
   */
  const projectMatches = (value: string) => eq(projects.publicId, value);

  /** Membership gate: returns the project only when userId can access it. */
  async function accessibleProject(userId: string, projectId: string) {
    const rows = await db
      .select({
        id: projects.id,
        publicId: projects.publicId,
        name: projects.name,
        organizationId: projects.organizationId,
      })
      .from(projects)
      .innerJoin(member, eq(member.organizationId, projects.organizationId))
      .where(and(projectMatches(projectId), eq(member.userId, userId)))
      .limit(1);
    return rows[0] ?? null;
  }

  /**
   * The project, but only for someone who can DESTROY things inside it.
   *
   * Creating is free for any member; destroying and changing the truth require a
   * role. The three actions that go through here all fail silently, which is why
   * the line is drawn where it is: removing a connection stops the import with no
   * error at all, revoking a key brings down a colleague's pipeline, and a
   * negotiated rate changes the cost the whole company sees without breaking
   * anything.
   *
   * One query, with the role alongside. 404 and not 403: whoever cannot do it does
   * not learn that it exists.
   */
  async function manageableProject(userId: string, projectId: string) {
    const rows = await db
      .select({
        id: projects.id,
        publicId: projects.publicId,
        name: projects.name,
        organizationId: projects.organizationId,
        role: member.role,
      })
      .from(projects)
      .innerJoin(member, eq(member.organizationId, projects.organizationId))
      .where(and(projectMatches(projectId), eq(member.userId, userId)))
      .limit(1);
    const row = rows[0];
    if (!row) return null;
    return row.role === "owner" || row.role === "admin" ? row : null;
  }

  /**
   * The organization's plan limits, with Free as the default.
   *
   * With no row in `org_plans` the organization is free: that is the state of
   * someone who just signed up, so absence has to mean the most restrictive plan.
   * Reading it the other way, "no record, no limit", would hand the whole product
   * to anyone who never went through checkout.
   */
  async function planLimits(organizationId: string) {
    const [row] = await db
      .select({ plan: orgPlans.plan })
      .from(orgPlans)
      .where(eq(orgPlans.organizationId, organizationId))
      .limit(1);
    return PLANS[row && isPlanId(row.plan) ? row.plan : "free"];
  }

  /**
   * The oldest day this project may READ, or `null` for no limit.
   *
   * The daily aggregations are never deleted, on purpose: whoever subscribes gets
   * their whole history back immediately, without resending anything. So what
   * separates the plans cannot be what exists in the database, it has to be how
   * far the query can see. Without this floor a free account opens last month
   * normally and "7 days of history" becomes text the product does not honour;
   * along with it, Scale's promise of comparing against the previous year stops
   * being worth money, because everybody already has it.
   *
   * It goes through the SAME maths as the service that deletes
   * (`retentionDaysFor`), including the downgrade grace period: during it the data
   * stays visible, otherwise the grace period would be half a promise, keeping
   * what the person cannot see.
   *
   * A project with no organization (local development seed) has no limit.
   */
  async function retentionFloor(
    organizationId: string | null,
    now = new Date(),
  ): Promise<string | null> {
    if (!organizationId) return null;
    const [row] = await db
      .select({
        plan: orgPlans.plan,
        previousPlan: orgPlans.previousPlan,
        downgradedAt: orgPlans.downgradedAt,
      })
      .from(orgPlans)
      .where(eq(orgPlans.organizationId, organizationId))
      .limit(1);
    const plan = row && isPlanId(row.plan) ? row.plan : "free";
    const days = retentionDaysFor(plan, row?.previousPlan ?? null, row?.downgradedAt ?? null, now);
    return retentionFloorDay(days, now);
  }

  /** The floor as a `date` column filter, ready to drop into an `and(...)`. */
  function notBefore(column: PgColumn, floor: string | null) {
    return floor ? gte(column, floor) : undefined;
  }

  /**
   * Who is performing the action, in the shape the log expects.
   *
   * The email comes from the session rather than from a query: the log keeps the
   * address as it was at the time, not today's, precisely so it keeps answering
   * after the account is deleted.
   */
  function actor(c: Context) {
    return {
      actorUserId: c.get("userId") as string | undefined,
      actorEmail: (c.get("userEmail") as string | undefined) ?? "",
    };
  }

  /**
   * Is there already a project with this name in this organization?
   *
   * A repeated name is not a tidiness question, it is a safety one. Deleting a
   * project requires TYPING its name, and that lock exists precisely because
   * sibling projects have similar names: the person has already decided to delete
   * one, what they do not double-check is WHICH. With two projects called "krayli"
   * in the same list, typing "krayli" confirms either of them: the protection
   * disappears and nobody notices, because the dialog is still there, looking
   * fine, asking for the name.
   *
   * Case-insensitive: "Krayli" and "krayli" in the sidebar switcher are the same
   * word to whoever reads them, and it is the reading the lock protects.
   *
   * `ignore` is so a rename does not clash with the project's own name.
   */
  async function nameTaken(organizationId: string, name: string, ignore?: string) {
    const rows = await db
      .select({ id: projects.id })
      .from(projects)
      .where(
        and(
          eq(projects.organizationId, organizationId),
          sql`lower(${projects.name}) = lower(${name})`,
        ),
      );
    return rows.some((r) => r.id !== ignore);
  }

  /**
   * Who may TOUCH the subscription: owner and admin, never a member.
   *
   * The three billing endpoints only checked whether the person belonged to the
   * organization, which meant any invitee could open the Stripe portal and cancel
   * the subscription, change the card and download the invoices. Reading the plan
   * stays free: the sidebar shows "Pro" to everyone and that is no secret. What
   * needs a role is changing it.
   */
  async function canBill(userId: string, organizationId: string): Promise<boolean> {
    const rows = await db
      .select({ role: member.role })
      .from(member)
      .where(and(eq(member.userId, userId), eq(member.organizationId, organizationId)))
      .limit(1);
    const role = rows[0]?.role;
    return role === "owner" || role === "admin";
  }

  // ---------- Projects & keys management ----------

  app.get("/v1/projects", async (c) => {
    const rows = await db
      .select({
        // The outward `id` is the public one. The UUID is a join key between
        // tables, of no interest to anyone outside, and returning it would only
        // create a second identifier for the same thing.
        id: projects.publicId,
        name: projects.name,
        organizationId: projects.organizationId,
        // The organization's NAME, not just its id. Whoever accepts an invitation
        // starts seeing projects from two companies in the same list, and
        // "prod-app" on its own does not say whose it is. Without this the sidebar
        // switcher would force people to guess which account they are about to
        // touch.
        organizationName: organization.name,
        // The organization's unique slug, so the switcher can tell two companies
        // with the same name apart. "Acme" exists by the hundred and banning it is
        // not an option; what cannot happen is someone seeing two identical groups
        // and having to guess which account they are about to touch.
        organizationSlug: organization.slug,
        // The caller's role in THIS project. Without it the screen shows "Revoke"
        // and "Save rate" to a member, the click comes back 404 and the person
        // concludes the product is broken, when the API only did what it should. A
        // button that exists and does not work is worse than an absent one.
        role: member.role,
        createdAt: projects.createdAt,
      })
      .from(projects)
      .innerJoin(member, eq(member.organizationId, projects.organizationId))
      .innerJoin(organization, eq(organization.id, projects.organizationId))
      .where(eq(member.userId, c.get("userId")))
      .orderBy(projects.createdAt);
    return c.json({ projects: rows });
  });

  app.post("/v1/projects", async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      name?: string;
      organizationId?: string;
      source?: string;
    } | null;
    if (!body?.name || !body.organizationId) return c.json({ error: "invalid_payload" }, 400);

    const membership = await db
      .select({ id: member.id })
      .from(member)
      .where(and(eq(member.userId, c.get("userId")), eq(member.organizationId, body.organizationId)))
      .limit(1);
    if (membership.length === 0) return c.json({ error: "not_found" }, 404);

    /**
     * The plan's project cap.
     *
     * A second project is a BUSINESS need: separating production from staging, or
     * one client from another. No individual needs that, and it is why the free
     * plan's line is drawn here rather than by volume (see PLANS).
     */
    const limit = await planLimits(body.organizationId);
    const owned = await db
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.organizationId, body.organizationId));
    if (owned.length >= limit.maxProjects) {
      return c.json(
        {
          error: "plan_limit",
          detail: `The ${limit.name} plan includes ${limit.maxProjects} project. Upgrade to add more.`,
        },
        402,
      );
    }

    const name = body.name.trim().slice(0, 200);
    if (!name) return c.json({ error: "invalid_payload" }, 400);
    if (await nameTaken(body.organizationId, name)) {
      return c.json(
        {
          error: "name_taken",
          detail: `This organization already has a project called "${name}". Pick another name.`,
        },
        409,
      );
    }

    const [project] = await db
      .insert(projects)
      .values({ name, organizationId: body.organizationId })
      // Hand-picked columns rather than a bare `.returning()`: the full return
      // handed back the UUID as `id`, an identifier the API itself does not accept
      // back on any route.
      .returning({
        id: projects.publicId,
        rowId: projects.id,
        name: projects.name,
        organizationId: projects.organizationId,
      });
    /**
     * Where the account came from, recorded once and never overwritten.
     *
     * onConflictDoNothing is the whole rule: a second project must not rewrite
     * the origin of an account that already exists, and someone arriving later
     * through another link did not change where they first came from.
     *
     * Trimmed and capped because it arrives from a query string a stranger
     * controls, and it is only ever read by us, in the admin screen.
     */
    if (typeof body.source === "string" && body.source.trim()) {
      await db
        .insert(orgPlans)
        .values({ organizationId: body.organizationId, source: body.source.trim().slice(0, 60) })
        .onConflictDoNothing();
    }
    await recordAudit(db, {
      ...actor(c),
      organizationId: body.organizationId,
      projectId: project!.rowId,
      action: "project.created",
      target: name,
    });
    const { rowId: _rowId, ...created } = project!;
    return c.json({ project: created }, 201);
  });

  app.post("/v1/projects/:id/keys", async (c) => {
    const project = await accessibleProject(c.get("userId"), c.req.param("id"));
    if (!project) return c.json({ error: "not_found" }, 404);

    const body = (await c.req.json().catch(() => ({}))) as { label?: string };

    /**
     * The label is required.
     *
     * It used to be optional, with the predictable result: a list of "unnamed",
     * "unnamed", "unnamed". The cost does not show up on the day of creation, it
     * shows up the day someone needs to REVOKE one of them. With no name the
     * choice is a guess, and the wrong guess brings down the service that was
     * still using the other one. Not to mention that revoking is the answer to a
     * leak, which is the moment when a mistake costs the most.
     *
     * One more field at creation is cheap; guessing under pressure is not.
     */
    const label = (body.label ?? "").trim();
    if (!label) {
      return c.json(
        {
          error: "label_required",
          detail:
            "Give the key a name you will recognise later, like \"production\" or \"ci\". You need it to know which key to revoke.",
        },
        400,
      );
    }
    if (looksLikeSecret(body.label ?? "")) {
      return c.json(
        {
          error: "label_looks_like_a_secret",
          detail:
            "That label looks like a credential. Labels are stored as plain text and shown in lists, so use a name like \"production\" instead.",
        },
        400,
      );
    }
    // Plaintext is returned exactly once; only the hash is stored.
    const plaintext = `kl_live_${randomBytes(24).toString("hex")}`;
    const keyHash = createHash("sha256").update(plaintext, "utf8").digest("hex");

    const [key] = await db
      .insert(apiKeys)
      .values({ projectId: project.id, keyHash, label: label.slice(0, 100) })
      .returning({ id: apiKeys.id, label: apiKeys.label, createdAt: apiKeys.createdAt });

    // The label only. The plaintext key goes out once in the response and is never
    // written anywhere, least of all in a record made to be read later.
    await recordAudit(db, {
      ...actor(c),
      organizationId: project.organizationId!,
      projectId: project.id,
      action: "key.created",
      target: key!.label,
    });

    return c.json({ key: { ...key, plaintext } }, 201);
  });

  app.get("/v1/projects/:id/keys", async (c) => {
    const project = await accessibleProject(c.get("userId"), c.req.param("id"));
    if (!project) return c.json({ error: "not_found" }, 404);

    const rows = await db
      .select({
        id: apiKeys.id,
        label: apiKeys.label,
        createdAt: apiKeys.createdAt,
        revokedAt: apiKeys.revokedAt,
      })
      .from(apiKeys)
      .where(eq(apiKeys.projectId, project.id))
      .orderBy(apiKeys.createdAt);
    return c.json({ keys: rows });
  });

  /**
   * Renaming a key, which is the only field of it that can ever change.
   *
   * Worth an endpoint of its own because the alternative is destructive. A key
   * labelled "test" that quietly became the production ingest cannot be fixed
   * by revoking and recreating: that means rotating the secret everywhere it is
   * pasted (a CI variable, a server's environment, a teammate's shell), and the
   * data stops arriving until the last one is found. So a stale label survives,
   * and the screen that answers "where is this spend coming from?" answers it
   * wrong.
   *
   * The row itself is never deleted or re-pointed: `events.api_key_id`
   * references it, and the label is what explains an already-invoiced month.
   * Renaming rewrites that explanation for the past too, which is exactly why
   * it is audited.
   */
  app.patch("/v1/projects/:id/keys/:keyId", async (c) => {
    const project = await manageableProject(c.get("userId"), c.req.param("id"));
    if (!project) return c.json({ error: "not_found" }, 404);

    const body = (await c.req.json().catch(() => null)) as { label?: string } | null;
    const label = body?.label?.trim();
    if (!label || label.length > 80) return c.json({ error: "invalid_payload" }, 400);

    const [updated] = await db
      .update(apiKeys)
      .set({ label })
      .where(and(eq(apiKeys.id, c.req.param("keyId")), eq(apiKeys.projectId, project.id)))
      .returning({ id: apiKeys.id, label: apiKeys.label });
    if (!updated) return c.json({ error: "not_found" }, 404);

    await recordAudit(db, {
      ...actor(c),
      organizationId: project.organizationId!,
      projectId: project.id,
      action: "key.renamed",
      target: updated.label,
    });
    return c.json({ key: updated });
  });

  /**
   * Renaming the project.
   *
   * It was missing, and the gap was visible: renaming the ORGANIZATION already
   * existed, in the same Settings page, right below. So the company's name could
   * be fixed but not the project's, which is the name at the top of every screen
   * and in the sidebar switcher. A "gdffdg" typed in a hurry during onboarding
   * stayed there forever.
   *
   * It requires a role for the same reason renaming the organization does: it is
   * the label the whole team navigates by, and nobody is told it changed.
   */
  app.patch("/v1/projects/:id", async (c) => {
    const project = await manageableProject(c.get("userId"), c.req.param("id"));
    if (!project) return c.json({ error: "not_found" }, 404);

    const body = (await c.req.json().catch(() => null)) as { name?: string } | null;
    const name = body?.name?.trim().slice(0, 200);
    if (!name) return c.json({ error: "invalid_payload" }, 400);
    if (project.organizationId && (await nameTaken(project.organizationId, name, project.id))) {
      return c.json(
        {
          error: "name_taken",
          detail: `This organization already has a project called "${name}". Pick another name.`,
        },
        409,
      );
    }

    const [updated] = await db
      .update(projects)
      .set({ name })
      .where(eq(projects.id, project.id))
      .returning({ id: projects.publicId, name: projects.name });
    await recordAudit(db, {
      ...actor(c),
      organizationId: project.organizationId!,
      projectId: project.id,
      action: "project.renamed",
      target: name,
      details: { from: project.name, to: name },
    });
    return c.json({ project: updated });
  });

  /**
   * Deleting a project, with everything inside it.
   *
   * Creating existed and deleting did not. A test project stayed in the sidebar
   * forever, and the only way out was deleting the ENTIRE ACCOUNT: an answer
   * absurdly larger than the question.
   *
   * Two guards:
   *
   * 1. A role. This deletes events, keys, connections, the budget and the
   *    negotiated rates. It is the most destructive action inside a project.
   *
   * 2. A role again, and that is all. The LAST-project guard is gone from here.
   *
   *    It existed for a real reason: with no project at all, the root route sends
   *    the person to onboarding, and onboarding used to create a NEW
   *    ORGANIZATION, so deleting the only project abandoned the company with its
   *    subscription, team and log inside. Except the advice it gave, "create
   *    another one first", is impossible on Free, which allows ONE project:
   *    whoever pointed the SDK at the wrong app was stuck with it forever, and the
   *    way out on offer was deleting the ACCOUNT. An answer absurdly larger than
   *    the question, again.
   *
   *    The fix was at the cause: onboarding now reuses the organization that
   *    already exists (see `Onboarding.tsx`). With that, deleting the only project
   *    became the normal way to start clean, and the company stays standing.
   */
  app.delete("/v1/projects/:id", async (c) => {
    const project = await manageableProject(c.get("userId"), c.req.param("id"));
    if (!project) return c.json({ error: "not_found" }, 404);

    // `organizationId` is nullable in the schema (a local seed project is born
    // with no org). This path is genuinely unreachable: `manageableProject` joins
    // `member` BY organizationId, and null never matches. But the type allows it,
    // and the alternative would be a `!` hiding the assumption. If that ever stops
    // being true, 404 is the right answer: there is no organization whose siblings
    // to count.
    if (!project.organizationId) return c.json({ error: "not_found" }, 404);

    await db.transaction(async (tx) => {
      await purgeProjects(tx, [project.id]);
    });
    // After the purge, on purpose: `purgeProjects` does NOT delete the log (see
    // the comment there), and this is the most sought-after line it keeps. The name
    // is written down because in a month it is the only thing left of the project.
    await recordAudit(db, {
      ...actor(c),
      organizationId: project.organizationId,
      projectId: project.id,
      action: "project.deleted",
      target: project.name,
    });
    return c.json({ ok: true });
  });

  /**
   * Removing usage that should never have arrived.
   *
   * Until this existed the only way out of a mistake was deleting the whole
   * project, which takes the CORRECT data with it, and on Free is not even an
   * escape: that plan allows one project, so the person's only remaining move
   * was a second account.
   *
   * The two mistakes are ordinary and both happen on day one, which is the
   * worst possible day for the answer to be "start over":
   *
   *   - the wrong CSV, or the right CSV into the wrong project
   *   - the OpenTelemetry variables pointed at another project's key, which is
   *     one copy-paste away when someone is setting up two projects at once
   *
   * `source` is what keeps this from being a blunt instrument. Deleting a date
   * range wholesale would take the good data sitting in the same days, and the
   * mistakes above always have a distinct origin: an import carries
   * `tags.source = 'import'`, and everything else arrived through a specific
   * API key. So the person removes what one source put there and keeps the rest.
   *
   * GET counts, DELETE removes. Same discipline as the CSV preview: nobody
   * should have to guess how much a destructive button is about to take, and a
   * count is the only honest way to say it.
   */
  const usageRemovalScope = (c: Context) => {
    const from = c.req.query("from") ?? "";
    const to = c.req.query("to") ?? "";
    const source = c.req.query("source") ?? "all";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to) {
      return null;
    }
    // Half-open on ts, so the (project, ts) index carries the query instead of
    // a per-row date() forcing a scan of everything the project ever received.
    const end = new Date(`${to}T00:00:00.000Z`);
    end.setUTCDate(end.getUTCDate() + 1);
    return { from, to, source, start: new Date(`${from}T00:00:00.000Z`), end };
  };

  const usageRemovalWhere = (projectUuid: string, scope: { source: string; start: Date; end: Date }) => {
    const parts = [
      eq(eventsTable.projectId, projectUuid),
      gte(eventsTable.ts, scope.start),
      lt(eventsTable.ts, scope.end),
    ];
    if (scope.source === "import") {
      // An import is the only usage with no key behind it: it was done by a
      // person, at the keyboard, not by a running service.
      parts.push(sql`${eventsTable.tags}->>'source' = 'import'`);
    } else if (scope.source.startsWith("key:")) {
      parts.push(eq(eventsTable.apiKeyId, scope.source.slice(4)));
    }
    return and(...parts);
  };

  app.get("/v1/projects/:id/usage-removal", async (c) => {
    const project = await manageableProject(c.get("userId"), c.req.param("id"));
    if (!project) return c.json({ error: "not_found" }, 404);
    const scope = usageRemovalScope(c);
    if (!scope) return c.json({ error: "invalid_range" }, 400);

    const [row] = await db
      .select({
        events: sql<number>`count(*)::int`,
        costUsd: sql<string>`coalesce(sum(${eventsTable.costUsd}), 0)`,
      })
      .from(eventsTable)
      .where(usageRemovalWhere(project.id, scope));

    return c.json({
      from: scope.from,
      to: scope.to,
      source: scope.source,
      events: row?.events ?? 0,
      costUsd: roundUsd(Number(row?.costUsd ?? 0)),
    });
  });

  app.delete("/v1/projects/:id/usage", async (c) => {
    const project = await manageableProject(c.get("userId"), c.req.param("id"));
    if (!project) return c.json({ error: "not_found" }, 404);
    if (!project.organizationId) return c.json({ error: "not_found" }, 404);
    const scope = usageRemovalScope(c);
    if (!scope) return c.json({ error: "invalid_range" }, 400);

    const deleted = await db
      .delete(eventsTable)
      .where(usageRemovalWhere(project.id, scope))
      .returning({ id: eventsTable.id });

    /**
     * The rollups come from the raw events, so they have to be recomputed or
     * the screen keeps showing spend whose events are gone. Rebuilding is
     * always right here and deleting the rollup rows would not be: the same
     * days usually hold data from sources nobody asked to remove.
     */
    await rebuildRollups(db, project.id, scope.from, scope.to);

    await recordAudit(db, {
      ...actor(c),
      organizationId: project.organizationId,
      projectId: project.id,
      action: "usage.removed",
      target: project.name,
      details: {
        from: scope.from,
        to: scope.to,
        source: scope.source,
        events: deleted.length,
      },
    });

    return c.json({ removed: deleted.length, from: scope.from, to: scope.to });
  });

  // Revoking brings down the service of whoever was still using the key, and it is
  // the answer to a leak, the moment when a mistake costs the most. CREATING a key
  // stays free for a member just above: it is the step that makes the product useful.
  app.post("/v1/projects/:id/keys/:keyId/revoke", async (c) => {
    const project = await manageableProject(c.get("userId"), c.req.param("id"));
    if (!project) return c.json({ error: "not_found" }, 404);

    const [updated] = await db
      .update(apiKeys)
      .set({ revokedAt: new Date() })
      .where(and(eq(apiKeys.id, c.req.param("keyId")), eq(apiKeys.projectId, project.id)))
      .returning({ id: apiKeys.id, label: apiKeys.label, revokedAt: apiKeys.revokedAt });
    if (!updated) return c.json({ error: "not_found" }, 404);
    await recordAudit(db, {
      ...actor(c),
      organizationId: project.organizationId!,
      projectId: project.id,
      action: "key.revoked",
      target: updated.label,
    });
    return c.json({ key: { id: updated.id, revokedAt: updated.revokedAt } });
  });

  // ---------- Provider connections (Camada 1: admin keys) ----------

  /**
   * Hands the history of DELETED connections to the one just created.
   *
   * THE BUG THIS FIXES, measured on 07/08/2026 against the live database: a
   * removed connection keeps its imported rows on purpose, so the customer does
   * not lose months of provider-side history over a revoked key. But the
   * reconcile screen sums `imported_usage_daily` by PROVIDER with no filter on
   * the connection still existing, and the primary key starts at the
   * connection. So "my admin key was revoked, let me reconnect", which is the
   * most ordinary thing a person does here, imported the same days again under
   * a new id and the provider's column DOUBLED. $0.00039030 became $0.00078060
   * on the one screen whose entire job is to be trusted against an invoice.
   *
   * Adopting rather than deleting, because both halves have to hold: the
   * history survives a disconnect, and reconnecting does not double it. The new
   * connection then re-imports its window and upserts straight over the days it
   * covers, while anything older simply carries on.
   *
   * SUMMED, not picked, when two orphan sets collide on the same day and model.
   * That happens after disconnecting twice, and the honest provider-side total
   * for that day is the sum of what both organizations reported. Keeping one
   * would silently drop the other.
   *
   * NOT applied to connections that still exist. Two live connections to the
   * same provider is a real setup (two organizations under one project) and
   * their usage genuinely adds up.
   */
  async function adoptOrphanedImports(
    database: Db,
    projectId: string,
    provider: string,
    connectionId: string,
  ) {
    const orphaned = sql`
      ${importedUsageDaily.projectId} = ${projectId}
      and ${importedUsageDaily.provider} = ${provider}
      and not exists (
        select 1 from ${providerConnections}
        where ${providerConnections.id} = ${importedUsageDaily.connectionId}
      )
    `;
    await database.transaction(async (tx) => {
      await tx.execute(sql`
        insert into ${importedUsageDaily}
          (connection_id, project_id, day, provider, model, end_user_id,
           input_tokens, output_tokens, cached_tokens, cache_write_tokens,
           cost_usd, price_unknown, billed_usd)
        select ${connectionId}, project_id, day, provider, model, end_user_id,
               sum(input_tokens), sum(output_tokens), sum(cached_tokens),
               sum(cache_write_tokens), sum(cost_usd), bool_or(price_unknown),
               sum(billed_usd)
        from ${importedUsageDaily}
        where ${orphaned}
        group by project_id, day, provider, model, end_user_id
        on conflict do nothing
      `);
      // The rows just written belong to a connection that EXISTS, so they do
      // not match `orphaned` and survive this.
      await tx.execute(sql`delete from ${importedUsageDaily} where ${orphaned}`);
    });
  }

  app.post("/v1/projects/:id/connections", async (c) => {
    const project = await accessibleProject(c.get("userId"), c.req.param("id"));
    if (!project) return c.json({ error: "not_found" }, 404);
    if (!connections) return c.json({ error: "connections_disabled" }, 503);

    const body = (await c.req.json().catch(() => null)) as {
      provider?: string;
      adminKey?: string;
      label?: string;
      /** GitHub needs the org in the URL; the others ignore it. */
      externalAccountId?: string;
    } | null;
    if (
      !body?.provider ||
      // `cursor` needs an Enterprise plan + Team Admin on their side; without
      // it their API answers 401/403 and the sync surfaces the failure
      // instead of quietly importing nothing.
      !["openai", "anthropic", "claude_code", "cursor", "github"].includes(body.provider) ||
      !body.adminKey ||
      body.adminKey.length < 10
    ) {
      return c.json({ error: "invalid_payload" }, 400);
    }
    // Rejected here rather than at sync time: a connection saved without the
    // org looks fine in the list and only fails hours later, in a job whose
    // error the customer never sees.
    const externalAccountId = (body.externalAccountId ?? "").trim().slice(0, 120);
    if (body.provider === "github" && !externalAccountId) {
      return c.json({ error: "missing_organization" }, 400);
    }
    // The risk is higher here than on the keys screen: the key field and the label
    // field sit side by side in the same form. The key itself is encrypted; the
    // label is not.
    if (looksLikeSecret(body.label ?? "") || looksLikeSecret(externalAccountId)) {
      return c.json(
        {
          error: "label_looks_like_a_secret",
          detail:
            "That looks like a credential in the label or organization field. Only the admin key itself is encrypted, so put the key in the key field and use a plain name here.",
        },
        400,
      );
    }

    // Asked BEFORE saving. A key that does not work used to be accepted, sit in
    // the list looking identical to a working one, and fail hours later inside
    // a job whose error nobody sees. Only an authentication answer refuses:
    // a provider outage must not stop someone saving a good key.
    const verdict = await verifyAdminKey(body.provider, body.adminKey, {
      fetchFn: connections.fetchFn,
      externalAccountId,
    });
    if (!verdict.ok) {
      return c.json({ error: "key_rejected", detail: verdict.reason }, 422);
    }

    const [row] = await db
      .insert(providerConnections)
      .values({
        projectId: project.id,
        provider: body.provider,
        encryptedKey: encryptSecret(body.adminKey, connections.masterKey),
        externalAccountId,
        label: (body.label ?? "").slice(0, 100),
      })
      .returning({
        id: providerConnections.id,
        provider: providerConnections.provider,
        label: providerConnections.label,
        createdAt: providerConnections.createdAt,
      });
    await adoptOrphanedImports(db, project.id, body.provider, row!.id);
    // The key goes into the log MASKED, for the same reason it comes back masked in
    // the response: you can tell which credential it is without the log becoming a
    // second place one can leak from.
    await recordAudit(db, {
      ...actor(c),
      organizationId: project.organizationId!,
      projectId: project.id,
      action: "connection.created",
      target: row!.label || row!.provider,
      details: { provider: row!.provider, key: maskKey(body.adminKey) },
    });
    // The plaintext never comes back, only a recognizable tail.
    return c.json({ connection: { ...row, maskedKey: maskKey(body.adminKey) } }, 201);
  });

  app.get("/v1/projects/:id/connections", async (c) => {
    const project = await accessibleProject(c.get("userId"), c.req.param("id"));
    if (!project) return c.json({ error: "not_found" }, 404);

    const rows = await db
      .select({
        id: providerConnections.id,
        provider: providerConnections.provider,
        label: providerConnections.label,
        status: providerConnections.status,
        lastSyncedAt: providerConnections.lastSyncedAt,
        // Without this the email alert is the only clue, and the screen keeps
        // showing an "active" connection whose number stopped moving.
        lastError: providerConnections.lastError,
        createdAt: providerConnections.createdAt,
      })
      .from(providerConnections)
      .where(eq(providerConnections.projectId, project.id))
      .orderBy(providerConnections.createdAt);
    return c.json({ connections: rows });
  });

  // Removing a connection STOPS the import without telling anyone: there is no
  // error, the number just stops growing, and the discovery comes weeks later.
  // Creating a connection stays free for a member.
  app.delete("/v1/projects/:id/connections/:connId", async (c) => {
    const project = await manageableProject(c.get("userId"), c.req.param("id"));
    if (!project) return c.json({ error: "not_found" }, 404);

    const deleted = await db
      .delete(providerConnections)
      .where(
        and(
          eq(providerConnections.id, c.req.param("connId")),
          eq(providerConnections.projectId, project.id),
        ),
      )
      .returning({
        id: providerConnections.id,
        provider: providerConnections.provider,
        label: providerConnections.label,
      });
    if (deleted.length === 0) return c.json({ error: "not_found" }, 404);
    await recordAudit(db, {
      ...actor(c),
      organizationId: project.organizationId!,
      projectId: project.id,
      action: "connection.deleted",
      target: deleted[0]!.label || deleted[0]!.provider,
      details: { provider: deleted[0]!.provider },
    });
    return c.json({ deleted: true });
  });

  /**
   * Imports the usage file a provider's console exports.
   *
   * This is the door that covers whatever has neither an API nor OpenTelemetry:
   * Windsurf, Devin, Replit, Trae, ChatGPT Enterprise and whatever comes next. One
   * door, not one integration per tool: the parser reads the header and works out
   * the columns, so each vendor's format stops being our problem.
   *
   * The data comes in as a normal event, through the same path as the SDK and OTLP,
   * so it shows up in cost per person, per feature and on the chart with no new
   * code on the other side.
   */
  app.post("/v1/projects/:id/import", async (c) => {
    const project = await accessibleProject(c.get("userId"), c.req.param("id"));
    if (!project) return c.json({ error: "not_found" }, 404);

    const body = (await c.req.json().catch(() => null)) as {
      csv?: string;
      provider?: string;
      label?: string;
      /** Points at the column by hand when the header is not recognisable. */
      columns?: Record<string, string>;
      /** Only parses and reports what it found, writing nothing. */
      dryRun?: boolean;
    } | null;
    if (!body?.csv || typeof body.csv !== "string") {
      return c.json({ error: "invalid_payload", detail: "Send the file contents as `csv`." }, 400);
    }

    const parsed = parseUsageCsv(body.csv, {
      projectId: project.id,
      provider: (body.provider ?? "other").toLowerCase(),
      label: body.label,
      columns: body.columns,
    });
    if (parsed.errors.length > 0) {
      // 422 and not 502/500: this is a file that cannot be read, and the person
      // needs to see WHICH column is missing to fix the export.
      return c.json({ error: "unreadable_file", detail: parsed.errors.join(" · "), mapping: parsed.mapping }, 422);
    }

    // Priced from the catalog, EXCEPT when the file carries the charged amount: a
    // reseller charges with its own margin and its invoice is the truth. Same rule
    // that already applies to Cursor and Copilot.
    const memo = new Map<string, Awaited<ReturnType<typeof findPriceAt>>>();
    const priced = [];
    let priceUnknown = 0;
    let totalUsd = 0;
    for (const { vendorCostUsd, ...event } of parsed.events) {
      if (vendorCostUsd !== undefined) {
        priced.push({ ...event, costUsd: vendorCostUsd, priceUnknown: false });
        totalUsd += vendorCostUsd;
        continue;
      }
      const key = `${event.provider}|${event.model}|${event.ts.toISOString().slice(0, 10)}`;
      let rates = memo.get(key);
      if (rates === undefined) {
        rates = await findPriceAt(db, event.provider, event.model, event.ts, project.id);
        memo.set(key, rates);
      }
      if (rates) {
        const costUsd = calculateCostUsd(event, rates);
        priced.push({ ...event, costUsd, priceUnknown: false });
        totalUsd += costUsd;
      } else {
        priceUnknown += 1;
        priced.push({ ...event, costUsd: 0, priceUnknown: true });
      }
    }

    if (body.dryRun) {
      return c.json({
        dryRun: true,
        mapping: parsed.mapping,
        rowsRead: parsed.rowsRead,
        rowsSkipped: parsed.rowsSkipped,
        groups: priced.length,
        totalUsd: roundUsd(totalUsd),
        priceUnknown,
        issues: parsed.issues,
      });
    }

    const store = new PostgresEventStore(db);
    const result = await store.insertBatch(project.id, null, priced);
    // Importing a file ADDS spend to a closed month, and the total changes without
    // anyone having touched the customer's code. `dryRun` does not get logged: it
    // writes nothing.
    await recordAudit(db, {
      ...actor(c),
      organizationId: project.organizationId!,
      projectId: project.id,
      action: "usage.imported",
      target: project.name,
      details: { rows: result.inserted, totalUsd: roundUsd(totalUsd) },
    });
    return c.json({
      mapping: parsed.mapping,
      rowsRead: parsed.rowsRead,
      rowsSkipped: parsed.rowsSkipped,
      inserted: result.inserted,
      // Re-importing the same period lands here instead of doubling the bill.
      duplicates: result.duplicates,
      totalUsd: roundUsd(totalUsd),
      priceUnknown,
      issues: parsed.issues,
    });
  });

  app.post("/v1/projects/:id/connections/:connId/sync", async (c) => {
    const project = await accessibleProject(c.get("userId"), c.req.param("id"));
    if (!project) return c.json({ error: "not_found" }, 404);
    if (!connections) return c.json({ error: "connections_disabled" }, 503);

    const [connection] = await db
      .select({ id: providerConnections.id })
      .from(providerConnections)
      .where(
        and(
          eq(providerConnections.id, c.req.param("connId")),
          eq(providerConnections.projectId, project.id),
        ),
      );
    if (!connection) return c.json({ error: "not_found" }, 404);

    try {
      const result = await syncConnection(db, connection.id, {
        masterKey: connections.masterKey,
        fetchFn: connections.fetchFn,
      });
      // Same bookkeeping the scheduled job does: a manual sync that WORKS after
      // a run of failures has to clear the error, or the row keeps accusing a
      // credential that was already fixed.
      await recordSyncOutcome(db, connection.id, {});
      return c.json(result);
    } catch (err) {
      /**
       * Write the failure down before answering.
       *
       * Found on 05/08/2026 by revoking a working key on purpose: the button
       * ran the sync, the provider answered 401, the reason appeared in red at
       * the top of Settings, and the row underneath still said `active` with
       * `failure_count 0` and no error. Reloading the page hid the only
       * evidence, and the screen went back to claiming a dead connection was
       * healthy. Only the scheduled job used to record anything.
       */
      await recordSyncOutcome(db, connection.id, { error: err });
      // 422, not 502: Cloudflare replaces the body of a 5xx from the origin with
      // its own error page, and a customer who typed the wrong key saw "error code:
      // 502" instead of the reason. A 4xx arrives whole.
      //
      // And the reason travels with it. The connectors only throw "<Provider> usage
      // API: HTTP <status>", with no key and no response body, so it can be shown
      // without leaking a secret.
      const raw = err instanceof Error ? err.message : "";
      const name = err instanceof Error ? err.name : "";
      // A timeout arrives as "TimeoutError"/"AbortError", which says nothing to
      // anyone. The person needs to know it was not their key.
      const timedOut = name === "TimeoutError" || name === "AbortError";
      const detail = timedOut
        ? "The provider did not answer in time. It is slow or down right now - your key is fine, and the scheduled sync retries on its own."
        : /HTTP (401|403)/.test(raw)
          ? `${raw}. The admin key was rejected - check that it is an admin/owner key and still valid.`
          : /HTTP 429/.test(raw)
            ? `${raw}. The provider is rate-limiting; the scheduled sync will retry.`
            : raw || "The provider did not answer.";
      return c.json({ error: "sync_failed", detail }, 422);
    }
  });

  /**
   * Who changed what, inside the organization.
   *
   * Owner or admin, not any member: the same bar as the billing portal, because the
   * list shows who did what inside the company.
   *
   * The free plan does not open this screen, and that is not pettiness: it is a
   * ONE-person plan, so every line would name whoever is reading it. Attribution
   * only means something once more than one hand is on the product.
   *
   * The window is the SAME as the rest of the history (`retentionFloor`), not a rule
   * of its own. A second notion of "how far back can I see" would be one more
   * question for the customer to answer with no gain, and it is why Scale's 13
   * months apply here too: an audit trail is retrospective by nature, and a whole
   * year is what allows comparing against the previous close.
   */
  app.get("/v1/orgs/:orgId/audit", async (c) => {
    const organizationId = c.req.param("orgId");
    if (!(await canBill(c.get("userId"), organizationId)))
      return c.json({ error: "not_found" }, 404);

    const [planRow] = await db
      .select({ plan: orgPlans.plan })
      .from(orgPlans)
      .where(eq(orgPlans.organizationId, organizationId))
      .limit(1);
    const plan = planRow && isPlanId(planRow.plan) ? planRow.plan : "free";
    if (plan === "free") {
      return c.json(
        {
          error: "plan_limit",
          plan,
          detail:
            "The activity log needs a paid plan. On Free the account has a single person, so every line would name the person reading it.",
        },
        402,
      );
    }

    const floor = await retentionFloor(organizationId);
    const filters = [eq(auditLog.organizationId, organizationId)];
    if (floor) filters.push(gte(auditLog.ts, new Date(`${floor}T00:00:00Z`)));

    const rows = await db
      .select({
        id: auditLog.id,
        projectId: auditLog.projectId,
        actorEmail: auditLog.actorEmail,
        action: auditLog.action,
        target: auditLog.target,
        details: auditLog.details,
        ts: auditLog.ts,
      })
      .from(auditLog)
      .where(and(...filters))
      .orderBy(desc(auditLog.ts))
      .limit(200);

    return c.json({ plan, retentionFloor: floor, entries: rows });
  });

  // ---------- Billing (checkout) ----------

  app.post("/v1/orgs/:orgId/billing/checkout", async (c) => {
    const organizationId = c.req.param("orgId");
    if (!(await canBill(c.get("userId"), organizationId)))
      return c.json({ error: "not_found" }, 404);

    if (!billing) return c.json({ error: "billing_disabled" }, 503);

    const body = (await c.req.json().catch(() => null)) as { plan?: string } | null;
    if (!body?.plan || !isPaidPlan(body.plan)) return c.json({ error: "invalid_plan" }, 400);

    // Checkout is only for the FIRST subscription. Anyone who already has one and
    // comes through here again gets a SECOND subscription in Stripe and pays for
    // both: a customer on Pro clicking "Upgrade to Scale" would end up paying
    // 49 + 249 a month. Changing plan goes through the portal, which alters the
    // price of the existing subscription instead of creating another.
    const [existing] = await db
      .select({ subscriptionId: orgPlans.stripeSubscriptionId })
      .from(orgPlans)
      .where(eq(orgPlans.organizationId, organizationId))
      .limit(1);
    if (existing?.subscriptionId) return c.json({ error: "already_subscribed" }, 409);

    const url = await createCheckoutUrl(billing, organizationId, body.plan);
    // 422 and not 502 for the same reason as the sync: Cloudflare replaces the body
    // of a 5xx from the origin, and here the price of the error is a lost
    // subscription with the customer staring at an error page that is not ours.
    if (!url)
      return c.json(
        { error: "checkout_failed", detail: "Stripe did not return a checkout page. Try again." },
        422,
      );
    return c.json({ url });
  });

  /** What the dashboard needs to draw the Plan card. */
  app.get("/v1/orgs/:orgId/billing", async (c) => {
    const organizationId = c.req.param("orgId");
    const membership = await db
      .select({ id: member.id })
      .from(member)
      .where(and(eq(member.userId, c.get("userId")), eq(member.organizationId, organizationId)))
      .limit(1);
    if (membership.length === 0) return c.json({ error: "not_found" }, 404);

    const [row] = await db
      .select({
        plan: orgPlans.plan,
        status: orgPlans.status,
        hasCustomer: sql<boolean>`${orgPlans.stripeCustomerId} is not null`,
        hasSubscription: sql<boolean>`${orgPlans.stripeSubscriptionId} is not null`,
      })
      .from(orgPlans)
      .where(eq(orgPlans.organizationId, organizationId))
      .limit(1);

    return c.json({
      plan: row?.plan ?? "free",
      status: row?.status ?? "active",
      // Two different "no": billing is not configured at all (nothing to
      // show anyone), versus this org never subscribed (nothing to manage
      // yet, but it can still check out).
      billingEnabled: billing !== null,
      canManage: billing !== null && Boolean(row?.hasCustomer),
      // Decides where the upgrade button goes. With a live subscription, a second
      // checkout would create a second charge: the change has to go through the
      // portal, which alters the existing subscription.
      hasSubscription: billing !== null && Boolean(row?.hasSubscription),
    });
  });

  /** Hands the customer to Stripe for every change to their subscription. */
  app.post("/v1/orgs/:orgId/billing/portal", async (c) => {
    const organizationId = c.req.param("orgId");
    if (!(await canBill(c.get("userId"), organizationId)))
      // 404 rather than 403 so it does not confirm the organization exists to
      // someone probing. `detail` is what the screen shows, because a bare
      // "not_found" on a button the person just pressed reads as a broken
      // product rather than as a permission they do not have.
      return c.json(
        {
          error: "not_found",
          detail: "Only an owner or an admin can open billing for this organization.",
        },
        404,
      );

    if (!billing) return c.json({ error: "billing_disabled" }, 503);

    const [row] = await db
      .select({ stripeCustomerId: orgPlans.stripeCustomerId })
      .from(orgPlans)
      .where(eq(orgPlans.organizationId, organizationId))
      .limit(1);
    if (!row?.stripeCustomerId)
      return c.json(
        {
          error: "no_subscription",
          detail: "There is no subscription on this organization yet. Pick a plan to start one.",
        },
        409,
      );

    /**
     * A stored customer id that Stripe does not recognise.
     *
     * This threw an uncaught 500 and it is not an exotic state: switching the
     * account from test keys to live keys leaves every id written under the old
     * mode pointing at nothing, and a customer deleted in the Stripe dashboard
     * does the same. Both are things a founder does on purpose while setting
     * up, and the product answered with a red "HTTP 500" that says nothing
     * about what happened or what to do.
     *
     * The dead id is CLEARED rather than kept. Leaving it means every future
     * press of the button hits the same wall, and the checkout path skips
     * creating a customer whenever one is already stored, so the account would
     * be permanently unable to subscribe again. Clearing it costs nothing: a
     * customer id Stripe does not know is not worth preserving.
     */
    let url: string | null;
    try {
      url = await createPortalUrl(billing, row.stripeCustomerId, `${appOrigin}/settings`);
    } catch (error) {
      const missing =
        typeof error === "object" && error !== null && "code" in error
          ? (error as { code?: string }).code === "resource_missing"
          : false;
      if (!missing) throw error;

      await db
        .update(orgPlans)
        .set({ stripeCustomerId: null, stripeSubscriptionId: null })
        .where(eq(orgPlans.organizationId, organizationId));
      return c.json(
        {
          error: "stripe_customer_missing",
          detail:
            "This organization's billing record no longer exists at Stripe, so it has been cleared. Pick a plan to start a new subscription.",
        },
        409,
      );
    }

    if (!url)
      return c.json(
        { error: "portal_failed", detail: "Stripe did not return the billing portal. Try again." },
        422,
      );
    return c.json({ url });
  });

  // ---------- Budget & alert history ----------

  /**
   * Where THIS project's budget and anomaly alerts are delivered. Per
   * project on purpose: one shared destination would mail every tenant's
   * project names and spend to the same inbox.
   */
  // ---------- Project price overrides ----------
  //
  // "The rate I actually pay." Enterprise contracts, committed-use
  // discounts and the handful of models no public source prices all land
  // here. A row written here beats the shared catalog for this project and
  // nobody else's, and it is versioned exactly like the catalog is, so the
  // number on an old invoice never moves.

  app.get("/v1/projects/:id/prices", async (c) => {
    const project = await accessibleProject(c.get("userId"), c.req.param("id"));
    if (!project) return c.json({ error: "not_found" }, 404);

    const rows = await db
      .select()
      .from(modelPrices)
      .where(and(eq(modelPrices.projectId, project.id), isNull(modelPrices.effectiveTo)))
      .orderBy(modelPrices.provider, modelPrices.model);
    return c.json({
      prices: rows.map((r) => ({
        provider: r.provider,
        model: r.model,
        inputPerMTok: Number(r.inputPerMTok),
        outputPerMTok: Number(r.outputPerMTok),
        cachedInputPerMTok: r.cachedInputPerMTok === null ? null : Number(r.cachedInputPerMTok),
        effectiveFrom: r.effectiveFrom,
      })),
    });
  });

  // A negotiated rate changes the cost the WHOLE company sees. It breaks nothing:
  // it just starts showing a number different from the real one, which is the most
  // expensive defect this product can have. So it needs a role, and reading stays free.
  app.put("/v1/projects/:id/prices", async (c) => {
    const project = await manageableProject(c.get("userId"), c.req.param("id"));
    if (!project) return c.json({ error: "not_found" }, 404);

    const body = (await c.req.json().catch(() => null)) as {
      provider?: string;
      model?: string;
      inputPerMTok?: number;
      outputPerMTok?: number;
      cachedInputPerMTok?: number | null;
    } | null;

    const provider = body?.provider?.trim().toLowerCase() ?? "";
    const model = body?.model?.trim() ?? "";
    const input = body?.inputPerMTok;
    const output = body?.outputPerMTok;
    const cached = body?.cachedInputPerMTok;
    if (
      !provider ||
      !model ||
      provider.length > 64 ||
      model.length > 200 ||
      typeof input !== "number" ||
      typeof output !== "number" ||
      !Number.isFinite(input) ||
      !Number.isFinite(output) ||
      input < 0 ||
      output < 0 ||
      // Six decimals is what the column stores; a bigger number is a typo
      // (someone entering per-token instead of per-million), and a typo here
      // is a wrong invoice.
      input > 100_000 ||
      output > 100_000
    ) {
      return c.json({ error: "invalid_payload" }, 400);
    }
    if (
      cached !== undefined &&
      cached !== null &&
      (!Number.isFinite(cached) || cached < 0 || cached > 100_000)
    ) {
      return c.json({ error: "invalid_payload" }, 400);
    }

    const now = new Date();
    // Close the open row and insert a new one, in one transaction. The same
    // rule the catalog follows. Editing in place would rewrite what last
    // month's calls cost, which is the one thing a cost tool may never do.
    await db.transaction(async (tx) => {
      await tx
        .update(modelPrices)
        .set({ effectiveTo: now })
        .where(
          and(
            eq(modelPrices.projectId, project.id),
            eq(modelPrices.provider, provider),
            eq(modelPrices.model, model),
            isNull(modelPrices.effectiveTo),
          ),
        );
      await tx.insert(modelPrices).values({
        projectId: project.id,
        provider,
        model,
        inputPerMTok: input.toFixed(6),
        outputPerMTok: output.toFixed(6),
        cachedInputPerMTok:
          typeof cached === "number" ? cached.toFixed(6) : null,
        effectiveFrom: now,
      });
    });
    // The most important line in the whole log. A negotiated rate changes the cost
    // the entire company reads, without breaking anything and without appearing
    // anywhere on screen. The numbers travel with it: "it changed" does not answer
    // the question, "from 3.00 to 0.30" does.
    await recordAudit(db, {
      ...actor(c),
      organizationId: project.organizationId!,
      projectId: project.id,
      action: "price.overridden",
      target: `${provider}/${model}`,
      details: { inputPerMTok: input, outputPerMTok: output, cachedInputPerMTok: cached ?? null },
    });
    return c.json({ ok: true }, 201);
  });

  // Deleting the rate returns the model to the public catalog, the same change in
  // truth as saving one, in the opposite direction.
  app.delete("/v1/projects/:id/prices", async (c) => {
    const project = await manageableProject(c.get("userId"), c.req.param("id"));
    if (!project) return c.json({ error: "not_found" }, 404);

    const provider = c.req.query("provider")?.trim().toLowerCase() ?? "";
    const model = c.req.query("model")?.trim() ?? "";
    if (!provider || !model) return c.json({ error: "invalid_payload" }, 400);

    // Closed, not deleted: history keeps repricing at the rate that was
    // real, and the catalog takes over from now on.
    await db
      .update(modelPrices)
      .set({ effectiveTo: new Date() })
      .where(
        and(
          eq(modelPrices.projectId, project.id),
          eq(modelPrices.provider, provider),
          eq(modelPrices.model, model),
          isNull(modelPrices.effectiveTo),
        ),
      );
    await recordAudit(db, {
      ...actor(c),
      organizationId: project.organizationId!,
      projectId: project.id,
      action: "price.override_removed",
      target: `${provider}/${model}`,
    });
    return c.json({ ok: true });
  });

  app.get("/v1/projects/:id/notifications", async (c) => {
    const project = await accessibleProject(c.get("userId"), c.req.param("id"));
    if (!project) return c.json({ error: "not_found" }, 404);

    const [row] = await db
      .select({
        alertEmail: projects.alertEmail,
        financeEmail: projects.financeEmail,
        slackWebhookUrl: projects.slackWebhookUrl,
      })
      .from(projects)
      .where(eq(projects.id, project.id));
    return c.json({
      alertEmail: row?.alertEmail ?? null,
      financeEmail: row?.financeEmail ?? null,
      // The webhook is a secret: report whether one is set, never its value.
      slackWebhookSet: Boolean(row?.slackWebhookUrl),
    });
  });

  app.put("/v1/projects/:id/notifications", async (c) => {
    // The worst of the three to leave open, and the one that looks least like it.
    // Changing the destination changes no number at all: it changes WHO finds out. A
    // loosened cap would still show up on the budget screen; an alert pointed at
    // another address shows up nowhere, and what disappears is exactly the message
    // that existed to say something had gone off plan.
    const project = await manageableProject(c.get("userId"), c.req.param("id"));
    if (!project) return c.json({ error: "not_found" }, 404);

    const body = (await c.req.json().catch(() => null)) as {
      alertEmail?: string | null;
      financeEmail?: string | null;
      slackWebhookUrl?: string | null;
    } | null;
    if (!body) return c.json({ error: "invalid_payload" }, 400);

    const email = body.alertEmail?.trim() ?? "";
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return c.json({ error: "invalid_email" }, 400);
    }
    // Same shape of address, same validation, and a distinct error code: the
    // screen has two fields now, and "invalid_email" alone would put the
    // message under whichever one the code happens to render it against.
    const finance = body.financeEmail?.trim() ?? "";
    if (finance && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(finance)) {
      return c.json({ error: "invalid_finance_email" }, 400);
    }
    const webhook = body.slackWebhookUrl?.trim() ?? "";
    if (webhook && !webhook.startsWith("https://hooks.slack.com/")) {
      return c.json({ error: "invalid_webhook" }, 400);
    }

    // undefined = leave as is; "" = clear it.
    const patch: {
      alertEmail?: string | null;
      financeEmail?: string | null;
      slackWebhookUrl?: string | null;
    } = {};
    if (body.alertEmail !== undefined) patch.alertEmail = email || null;
    if (body.financeEmail !== undefined) patch.financeEmail = finance || null;
    if (body.slackWebhookUrl !== undefined) patch.slackWebhookUrl = webhook || null;
    if (Object.keys(patch).length > 0) {
      await db.update(projects).set(patch).where(eq(projects.id, project.id));
      // The webhook is a secret and does not go in: the log says it started or
      // stopped existing, which is what changes where the alert goes.
      await recordAudit(db, {
        ...actor(c),
        organizationId: project.organizationId!,
        projectId: project.id,
        action: "notifications.changed",
        target: project.name,
        details: {
          ...(patch.alertEmail !== undefined ? { alertEmail: patch.alertEmail } : {}),
          ...(patch.financeEmail !== undefined ? { financeEmail: patch.financeEmail } : {}),
          ...(patch.slackWebhookUrl !== undefined
            ? { slackWebhook: patch.slackWebhookUrl ? "set" : "removed" }
            : {}),
        },
      });
    }
    return c.json({ ok: true });
  });

  /**
   * Flat subscriptions declared for this project.
   *
   * Reading is open to any member, like the budget: knowing what the team pays
   * for its seats is not a privilege. Writing needs a role, because the number
   * changes how every other figure on the Overview should be read.
   */
  app.get("/v1/projects/:id/subscriptions", async (c) => {
    const project = await accessibleProject(c.get("userId"), c.req.param("id"));
    if (!project) return c.json({ error: "not_found" }, 404);

    const rows = await db
      .select()
      .from(subscriptions)
      .where(eq(subscriptions.projectId, project.id))
      .orderBy(subscriptions.createdAt);
    return c.json({
      subscriptions: rows.map((r) => ({
        id: r.id,
        label: r.label,
        seats: r.seats,
        monthlyUsdPerSeat: Number(r.monthlyUsdPerSeat),
      })),
    });
  });

  app.post("/v1/projects/:id/subscriptions", async (c) => {
    const project = await manageableProject(c.get("userId"), c.req.param("id"));
    if (!project) return c.json({ error: "not_found" }, 404);

    const body = (await c.req.json().catch(() => null)) as {
      label?: string;
      seats?: number;
      monthlyUsdPerSeat?: number;
    } | null;
    const label = body?.label?.trim().slice(0, 80);
    const seats = body?.seats;
    const price = body?.monthlyUsdPerSeat;
    if (!label || typeof seats !== "number" || typeof price !== "number") {
      return c.json({ error: "invalid_payload" }, 400);
    }
    // Zero seats or a zero price are not errors to reject with a code: they are
    // a person typing while they think. A negative one is nonsense, and a
    // subscription of ten thousand seats is a typo that would swamp every ratio
    // on the screen.
    if (!Number.isInteger(seats) || seats < 1 || seats > 10_000) {
      return c.json(
        { error: "invalid_payload", detail: "Seats must be a whole number between 1 and 10,000." },
        400,
      );
    }
    if (!Number.isFinite(price) || price < 0 || price > 1_000_000) {
      return c.json(
        { error: "invalid_payload", detail: "The monthly price per seat looks wrong." },
        400,
      );
    }

    const [created] = await db
      .insert(subscriptions)
      .values({ projectId: project.id, label, seats, monthlyUsdPerSeat: price.toFixed(2) })
      .returning();
    await recordAudit(db, {
      ...actor(c),
      organizationId: project.organizationId!,
      projectId: project.id,
      action: "subscription.added",
      target: label,
      details: { seats, monthlyUsdPerSeat: price },
    });
    return c.json({
      subscription: {
        id: created!.id,
        label: created!.label,
        seats: created!.seats,
        monthlyUsdPerSeat: Number(created!.monthlyUsdPerSeat),
      },
    });
  });

  app.delete("/v1/projects/:id/subscriptions/:subId", async (c) => {
    const project = await manageableProject(c.get("userId"), c.req.param("id"));
    if (!project) return c.json({ error: "not_found" }, 404);

    // Scoped by project as well as by id: without it, an id from ANOTHER
    // project would delete a row the caller has no business touching.
    const [removed] = await db
      .delete(subscriptions)
      .where(
        and(
          eq(subscriptions.id, c.req.param("subId")),
          eq(subscriptions.projectId, project.id),
        ),
      )
      .returning({ label: subscriptions.label });
    if (!removed) return c.json({ error: "not_found" }, 404);

    await recordAudit(db, {
      ...actor(c),
      organizationId: project.organizationId!,
      projectId: project.id,
      action: "subscription.removed",
      target: removed.label,
    });
    return c.json({ ok: true });
  });

  app.get("/v1/projects/:id/budget", async (c) => {
    const project = await accessibleProject(c.get("userId"), c.req.param("id"));
    if (!project) return c.json({ error: "not_found" }, 404);

    const [row] = await db.select().from(budgets).where(eq(budgets.projectId, project.id));

    /**
     * What this project actually spent over the last 30 days.
     *
     * Sent so the screen can show it BESIDE the empty budget field. Someone
     * setting their first budget has no idea what number to type, and the
     * consequence of guessing is not neutral: too low and the alert cries wolf
     * until they mute it, too high and it never fires and they find out on the
     * invoice.
     *
     * A FACT, never a suggestion. We do not know their business, and a number
     * we propose becomes an anchor: somebody about to type 500 sees "we suggest
     * 2,000" and concludes they are spending little. In a product whose whole
     * claim is that its numbers are trustworthy, a guess dressed as guidance
     * costs more than it helps. Their own spend is theirs, and they decide.
     */
    const [recent] = await db
      .select({ costUsd: sql<string>`coalesce(sum(${usageDaily.costUsd}), 0)` })
      .from(usageDaily)
      .where(
        and(
          eq(usageDaily.projectId, project.id),
          gte(
            usageDaily.day,
            new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
          ),
          // The plan's window applies: a free account must not learn its
          // 30-day total through a door the dashboard keeps shut.
          notBefore(usageDaily.day, await retentionFloor(project.organizationId)),
        ),
      );

    return c.json({
      budget: row ? { monthlyLimitUsd: Number(row.monthlyLimitUsd) } : null,
      last30DaysUsd: roundUsd(Number(recent?.costUsd ?? 0)),
    });
  });

  app.put("/v1/projects/:id/budget", async (c) => {
    // A role, not just membership: raising the cap from 500 to 50,000 disarms the
    // alert without breaking anything and without appearing on any screen, which is
    // the same reason a negotiated rate already required a role. READING the cap
    // stays free: knowing when someone gets warned is not a privilege.
    const project = await manageableProject(c.get("userId"), c.req.param("id"));
    if (!project) return c.json({ error: "not_found" }, 404);

    const body = (await c.req.json().catch(() => null)) as { monthlyLimitUsd?: number } | null;
    const limit = body?.monthlyLimitUsd;
    if (typeof limit !== "number" || !Number.isFinite(limit) || limit <= 0) {
      return c.json({ error: "invalid_payload" }, 400);
    }

    await db
      .insert(budgets)
      .values({ projectId: project.id, monthlyLimitUsd: limit.toFixed(2) })
      .onConflictDoUpdate({
        target: budgets.projectId,
        set: { monthlyLimitUsd: limit.toFixed(2), updatedAt: new Date() },
      });
    // Loosening the budget SWITCHES OFF the alert that existed to warn, and it
    // breaks nothing and shows up nowhere. The classic case for this log.
    await recordAudit(db, {
      ...actor(c),
      organizationId: project.organizationId!,
      projectId: project.id,
      action: "budget.set",
      target: project.name,
      details: { monthlyLimitUsd: Number(limit.toFixed(2)) },
    });
    return c.json({ budget: { monthlyLimitUsd: Number(limit.toFixed(2)) } });
  });

  app.delete("/v1/projects/:id/budget", async (c) => {
    // Deleting the cap is the definitive version of loosening it.
    const project = await manageableProject(c.get("userId"), c.req.param("id"));
    if (!project) return c.json({ error: "not_found" }, 404);

    await db.delete(budgets).where(eq(budgets.projectId, project.id));
    await recordAudit(db, {
      ...actor(c),
      organizationId: project.organizationId!,
      projectId: project.id,
      action: "budget.removed",
      target: project.name,
    });
    return c.json({ budget: null });
  });

  app.get("/v1/projects/:id/alerts", async (c) => {
    const project = await accessibleProject(c.get("userId"), c.req.param("id"));
    if (!project) return c.json({ error: "not_found" }, 404);

    const rows = await db
      .select({
        id: alerts.id,
        kind: alerts.kind,
        title: alerts.title,
        body: alerts.body,
        sentAt: alerts.sentAt,
      })
      .from(alerts)
      .where(eq(alerts.projectId, project.id))
      .orderBy(desc(alerts.sentAt))
      .limit(100);
    return c.json({ alerts: rows });
  });

  // ---------- Query endpoints (all membership-gated) ----------

  app.get("/v1/projects/:id/overview", async (c) => {
    const project = await accessibleProject(c.get("userId"), c.req.param("id"));
    if (!project) return c.json({ error: "not_found" }, 404);
    const projectId = project.id;

    const now = new Date();
    const defaultMonth = now.toISOString().slice(0, 7);
    const month = c.req.query("month") ?? defaultMonth;
    if (!/^\d{4}-\d{2}$/.test(month)) return c.json({ error: "invalid_month" }, 400);

    const [yearStr, monthStr] = month.split("-") as [string, string];
    const daysInMonth = daysInMonthUtc(Number(yearStr), Number(monthStr));
    const from = `${month}-01`;
    const to = `${month}-${String(daysInMonth).padStart(2, "0")}`;
    const floor = await retentionFloor(project.organizationId, now);
    const monthFilter = and(
      eq(usageDaily.projectId, projectId),
      gte(usageDaily.day, from),
      lte(usageDaily.day, to),
      notBefore(usageDaily.day, floor),
    );

    const byDay = await db
      .select({
        day: usageDaily.day,
        costUsd: sql<string>`sum(${usageDaily.costUsd})`,
        events: sql<string>`sum(${usageDaily.events})`,
        errors: sql<string>`sum(${usageDaily.errors})`,
      })
      .from(usageDaily)
      .where(monthFilter)
      .groupBy(usageDaily.day)
      .orderBy(usageDaily.day);

    const topModels = await db
      .select({
        provider: usageDaily.provider,
        model: usageDaily.model,
        costUsd: sql<string>`sum(${usageDaily.costUsd})`,
      })
      .from(usageDaily)
      .where(monthFilter)
      .groupBy(usageDaily.provider, usageDaily.model)
      .orderBy(desc(sql`sum(${usageDaily.costUsd})`))
      .limit(5);

    const topFeatures = await db
      .select({
        feature: usageDaily.feature,
        costUsd: sql<string>`sum(${usageDaily.costUsd})`,
      })
      .from(usageDaily)
      .where(monthFilter)
      .groupBy(usageDaily.feature)
      .orderBy(desc(sql`sum(${usageDaily.costUsd})`))
      .limit(5);

    // Models we have no price for are stored at $0. Without this the total
    // above is silently UNDERSTATED, the one number the customer trusts.
    // Reads events (not the rollup) because only the event row knows.
    const unpriced = await db
      .select({
        provider: eventsTable.provider,
        model: eventsTable.model,
        events: sql<string>`count(*)`,
      })
      .from(eventsTable)
      .where(
        and(
          eq(eventsTable.projectId, projectId),
          eq(eventsTable.priceUnknown, true),
          gte(eventsTable.ts, new Date(`${floor && floor > from ? floor : from}T00:00:00Z`)),
          lte(eventsTable.ts, new Date(`${to}T23:59:59.999Z`)),
        ),
      )
      .groupBy(eventsTable.provider, eventsTable.model)
      .orderBy(desc(sql`count(*)`))
      .limit(10);

    const monthToDateUsd = byDay.reduce((sum, d) => sum + Number(d.costUsd), 0);
    const isCurrentMonth = month === defaultMonth;
    const daysElapsed = isCurrentMonth ? now.getUTCDate() : daysInMonth;
    /**
     * Everything except today, which is the only day still being written to.
     * The projection averages over finished days so a half-lived day cannot
     * drag the estimate down; see projection.ts.
     */
    const today = `${month}-${String(now.getUTCDate()).padStart(2, "0")}`;
    const completedDaysUsd = byDay
      .filter((d) => !isCurrentMonth || d.day < today)
      .reduce((sum, d) => sum + Number(d.costUsd), 0);
    const projection = projectMonthUsd(
      monthToDateUsd,
      completedDaysUsd,
      daysElapsed,
      daysInMonth,
    );

    /**
     * When an event last ARRIVED, which is a different question from when the
     * screen last loaded, and the more useful of the two.
     *
     * "Updated 12s ago" only says the browser asked again. It stays reassuring
     * while an SDK has been silent since Tuesday, and silence is this product's
     * quietest failure: nothing errors, the chart simply stops growing and the
     * customer reads a flat line as a cheap week. Saying "last event 6h ago"
     * puts that on screen without anyone having to suspect it first.
     *
     * Not scoped to the selected month: the question is about the integration,
     * not about the period being read.
     */
    const [lastEvent] = await db
      .select({ ts: sql<string | null>`max(${eventsTable.ts})` })
      .from(eventsTable)
      .where(eq(eventsTable.projectId, projectId));

    /**
     * The same stretch of the PREVIOUS month, so the headline number means
     * something.
     *
     * "$1,240 this month" answers nothing on its own: nobody knows whether that
     * is a calm month or a fire without the number beside it. This was the one
     * thing every cost dashboard has that this one did not, and its absence is
     * what made the screen read as a report rather than as an answer.
     *
     * TRUNCATED TO THE SAME DAY, which is the whole difficulty. Comparing 12
     * days against a full 31-day month invents a 60% drop on the 12th of every
     * month, and the alarm would be entirely an artifact of the calendar. So the
     * comparison stops at the same day number.
     *
     * And it stops at the last day the SHORTER month has: from 31 March,
     * "the same day of February" does not exist, and asking Postgres for
     * 2026-02-31 is an error rather than an empty result.
     */
    /**
     * Spend over the same stretch of some earlier month.
     *
     * One function for both comparisons, because they differ only in which
     * month they anchor on and every trap they can fall into is shared. Written
     * twice, the year-over-year copy would have been the one that forgot the
     * short-month clamp, since February only bites once a year.
     *
     * Returns null when the month is outside the plan's window, which is NOT
     * the same as zero: zero says they spent nothing, null says we are not
     * allowed to look. Rendering null as zero would invent a "+100%" caused
     * entirely by a plan limit.
     */
    const spendOverSameDays = async (monthsBack: number, wholeMonth = false) => {
      const anchor = new Date(Date.UTC(Number(yearStr), Number(monthStr) - 1, 1));
      anchor.setUTCMonth(anchor.getUTCMonth() - monthsBack);
      const key = anchor.toISOString().slice(0, 7);
      const days = daysInMonthUtc(anchor.getUTCFullYear(), anchor.getUTCMonth() + 1);
      const through = wholeMonth ? days : Math.min(daysElapsed, days);
      const last = `${key}-${String(through).padStart(2, "0")}`;
      if (floor && last < floor) return { month: key, days: through, usd: null };

      const [row] = await db
        .select({ costUsd: sql<string>`coalesce(sum(${usageDaily.costUsd}), 0)` })
        .from(usageDaily)
        .where(
          and(
            eq(usageDaily.projectId, projectId),
            gte(usageDaily.day, `${key}-01`),
            lte(usageDaily.day, last),
            notBefore(usageDaily.day, floor),
          ),
        );
      return { month: key, days: through, usd: roundUsd(Number(row?.costUsd ?? 0)) };
    };

    const prev = await spendOverSameDays(1);
    /**
     * The same month a YEAR ago: what the Scale plan has been promising on the
     * pricing page while the product did not have it.
     *
     * There is no plan check here and there does not need to be one. The
     * retention floor already decides it: a 90-day window cannot reach twelve
     * months back, so Pro returns null on its own and Scale's 395 days return a
     * number. The gate is the one that already exists, which is why 395 is 365
     * plus a month rather than exactly a year.
     *
     * It answers a different question from the month-over-month figure, and
     * that is why both are here. Last month tells you whether something changed
     * recently. Last year tells you whether the business grew into the spend or
     * the spend ran away from the business, and it is the only view that sees
     * past a seasonal December or a quiet January.
     */
    const yearAgo = await spendOverSameDays(12);
    /**
     * The previous month IN FULL, which is what the screen falls back to during
     * the first days of a month.
     *
     * On 1 August the same-days comparison is 1 August against 1 July, and one
     * day against one day is noise. Worse, when that single day happened to be
     * quiet the screen said "nothing recorded last month to compare with" while
     * the month it was talking about had spent $444. A true statement about one
     * day, phrased as a claim about the month, is simply a false sentence.
     *
     * So the early days get a fact instead of a ratio: what last month came to
     * in total. It is the number someone actually wants on the 1st, and it
     * cannot be misread as a trend.
     */
    const prevFull = await spendOverSameDays(1, true);
    const previousUsd = prev.usd;

    /**
     * Flat subscriptions declared for this project.
     *
     * Travels with the Overview so the screen can put the two numbers side by
     * side instead of presenting one as the other: what the seats COST, which
     * is money, next to what their usage would have cost at per-token rates,
     * which is not.
     */
    const subs = await db
      .select()
      .from(subscriptions)
      .where(eq(subscriptions.projectId, projectId));
    const subscriptionMonthlyUsd = roundUsd(
      subs.reduce((sum, s) => sum + s.seats * Number(s.monthlyUsdPerSeat), 0),
    );

    return c.json({
      month,
      /**
       * Same days of the previous month, and how many days that covers.
       *
       * `previousDays` travels because the screen has to be able to say what it
       * compared. A percentage with no stated basis is the kind of number people
       * quote in meetings and then cannot defend.
       *
       * Null when the previous month falls outside the plan's window: showing
       * "0" there would invent a month of zero spend and turn a plan limit into
       * a fake 100% increase.
       */
      previousUsd,
      previousDays: prev.days,
      /** Last month's whole total, and which month. Used when the ratio is not
       *  meaningful yet, so the screen still says something true. */
      previousFullUsd: prevFull.usd,
      previousMonth: prev.month,
      /**
       * The same days twelve months back. Null on any plan whose window does
       * not reach that far, which is every plan except Scale.
       */
      yearAgoUsd: yearAgo.usd,
      yearAgoMonth: yearAgo.month,
      /**
       * What the declared seats cost per month, and how many there are. Zero
       * seats means nothing was declared, and the screen stays silent rather
       * than showing a card full of zeros.
       */
      subscriptionMonthlyUsd,
      subscriptionSeats: subs.reduce((n, s) => n + s.seats, 0),
      // The floor travels in the response so the screen can SAY the month is
      // outside the plan's window. Without it an empty chart looks like a defect,
      // and the person concludes the product lost their data instead of
      // understanding there is a plan that covers that period.
      retentionFloor: floor,
      monthToDateUsd: roundUsd(monthToDateUsd),
      /**
       * Two fields, never a null. `projectedUsd` stays a number so a browser
       * still running yesterday's bundle keeps rendering; `projectedReady`
       * is the new information, and a client that does not know the field
       * simply behaves as it did before. Responses only grow.
       */
      projectedUsd: projection.usd,
      projectedReady: projection.ready,
      events: byDay.reduce((sum, d) => sum + Number(d.events), 0),
      errors: byDay.reduce((sum, d) => sum + Number(d.errors), 0),
      byDay: byDay.map((d) => ({
        day: d.day,
        costUsd: Number(d.costUsd),
        events: Number(d.events),
        errors: Number(d.errors),
      })),
      topModels: topModels.map((m) => ({ ...m, costUsd: Number(m.costUsd) })),
      topFeatures: topFeatures.map((f) => ({
        feature: f.feature === "" ? null : f.feature,
        costUsd: Number(f.costUsd),
      })),
      unpricedModels: unpriced.map((u) => ({
        provider: u.provider,
        model: u.model,
        events: Number(u.events),
      })),
      // Null on a project that never received anything, which the screen already
      // covers with the cold start. Never invented as "now".
      lastEventAt: lastEvent?.ts ?? null,
    });
  });

  /**
   * Usage imported from a connected provider/tool account.
   *
   * Deliberately its OWN endpoint instead of being folded into /overview:
   * a customer can run the SDK and an account connection at the same time,
   * over the same models. Summing both would bill the same tokens twice, and
   * a total that is wrong is the one thing this product may never ship. So
   * imported spend is reported separately and labelled as imported.
   */
  app.get("/v1/projects/:id/imported", async (c) => {
    const project = await accessibleProject(c.get("userId"), c.req.param("id"));
    if (!project) return c.json({ error: "not_found" }, 404);

    const month = c.req.query("month") ?? new Date().toISOString().slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(month)) return c.json({ error: "invalid_month" }, 400);
    const [yearStr, monthStr] = month.split("-") as [string, string];
    const lastDay = daysInMonthUtc(Number(yearStr), Number(monthStr));
    const monthFilter = and(
      eq(importedUsageDaily.projectId, project.id),
      gte(importedUsageDaily.day, `${month}-01`),
      lte(importedUsageDaily.day, `${month}-${String(lastDay).padStart(2, "0")}`),
      notBefore(importedUsageDaily.day, await retentionFloor(project.organizationId)),
    );

    const [byDay, byModel, byPerson] = await Promise.all([
      db
        .select({
          day: importedUsageDaily.day,
          costUsd: sql<string>`sum(${importedUsageDaily.costUsd})`,
        })
        .from(importedUsageDaily)
        .where(monthFilter)
        .groupBy(importedUsageDaily.day)
        .orderBy(importedUsageDaily.day),
      db
        .select({
          provider: importedUsageDaily.provider,
          model: importedUsageDaily.model,
          costUsd: sql<string>`sum(${importedUsageDaily.costUsd})`,
          inputTokens: sql<string>`sum(${importedUsageDaily.inputTokens})`,
          outputTokens: sql<string>`sum(${importedUsageDaily.outputTokens})`,
          priceUnknown: sql<boolean>`bool_or(${importedUsageDaily.priceUnknown})`,
        })
        .from(importedUsageDaily)
        .where(monthFilter)
        .groupBy(importedUsageDaily.provider, importedUsageDaily.model)
        .orderBy(desc(sql`sum(${importedUsageDaily.costUsd})`))
        .limit(50),
      // The dimension seat tools exist to answer: who consumed it. Sources
      // that only report the org roll up under "" and are filtered out.
      db
        .select({
          endUserId: importedUsageDaily.endUserId,
          costUsd: sql<string>`sum(${importedUsageDaily.costUsd})`,
        })
        .from(importedUsageDaily)
        .where(and(monthFilter, sql`${importedUsageDaily.endUserId} <> ''`))
        .groupBy(importedUsageDaily.endUserId)
        .orderBy(desc(sql`sum(${importedUsageDaily.costUsd})`))
        .limit(100),
    ]);

    return c.json({
      month,
      totalUsd: roundUsd(byDay.reduce((sum, d) => sum + Number(d.costUsd), 0)),
      byDay: byDay.map((d) => ({ day: d.day, costUsd: Number(d.costUsd) })),
      byModel: byModel.map((m) => ({
        provider: m.provider,
        model: m.model,
        costUsd: Number(m.costUsd),
        inputTokens: Number(m.inputTokens),
        outputTokens: Number(m.outputTokens),
        priceUnknown: Boolean(m.priceUnknown),
      })),
      byPerson: byPerson.map((p) => ({ endUserId: p.endUserId, costUsd: Number(p.costUsd) })),
      /**
       * How many of the connections that produced this are still here.
       *
       * The card above this number is titled "imported from connected
       * accounts", and removing a connection keeps its rows on purpose, so the
       * screen could say "connected accounts" with the Settings page one click
       * away saying "no connections yet". In a product whose whole claim is
       * that you can tell where a number came from, that contradiction is not a
       * wording nit.
       *
       * Zero does NOT mean the number is wrong. It means nothing is refreshing
       * it any more, which is a different warning and the one worth printing.
       */
      liveConnections: (
        await db
          .select({ id: providerConnections.id })
          .from(providerConnections)
          .where(eq(providerConnections.projectId, project.id))
      ).length,
    });
  });

  /**
   * The gap between what WE counted and what the PROVIDER reports, per provider.
   *
   * Cost tools are judged on one question in the first minute: does your total
   * match what I was billed. The honest answer is usually "close, not equal",
   * because provider usage endpoints lag, aggregate and round differently from
   * billing. Showing that gap ourselves is the whole point. Hiding it means the
   * person with the card finds it on their own, and then stops believing every
   * other number on the screen.
   *
   * Two things this deliberately does NOT claim:
   *
   * - It is not the invoice. We reconcile against the provider's USAGE API,
   *   which cannot see a negotiated discount or an applied credit. The invoice
   *   may differ from both numbers, and the screen says so.
   * - It does not guess WHY. It reports what it can rule out (unpriced calls,
   *   periods that do not overlap) and names what it structurally cannot see.
   *   A cause invented to look thorough is worse than an admitted unknown.
   */
  app.get("/v1/projects/:id/reconcile", async (c) => {
    const project = await accessibleProject(c.get("userId"), c.req.param("id"));
    if (!project) return c.json({ error: "not_found" }, 404);

    const month = c.req.query("month") ?? new Date().toISOString().slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(month)) return c.json({ error: "invalid_month" }, 400);
    const [yearStr, monthStr] = month.split("-") as [string, string];
    const lastDay = daysInMonthUtc(Number(yearStr), Number(monthStr));
    const from = `${month}-01`;
    const to = `${month}-${String(lastDay).padStart(2, "0")}`;
    const floor = await retentionFloor(project.organizationId);

    const [tracked, reported, conns] = await Promise.all([
      // What the SDK saw, priced by our catalog.
      db
        .select({
          provider: usageDaily.provider,
          costUsd: sql<string>`sum(${usageDaily.costUsd})`,
          days: sql<string>`count(distinct ${usageDaily.day})`,
          events: sql<string>`sum(${usageDaily.events})`,
          unpriced: sql<string>`sum(${usageDaily.unpricedEvents})`,
        })
        .from(usageDaily)
        .where(
          and(
            eq(usageDaily.projectId, project.id),
            gte(usageDaily.day, from),
            lte(usageDaily.day, to),
            notBefore(usageDaily.day, floor),
          ),
        )
        .groupBy(usageDaily.provider),
      // What the provider's own usage API says for the same days.
      db
        .select({
          provider: importedUsageDaily.provider,
          costUsd: sql<string>`sum(${importedUsageDaily.costUsd})`,
          days: sql<string>`count(distinct ${importedUsageDaily.day})`,
          unpriced: sql<string>`count(*) filter (where ${importedUsageDaily.priceUnknown})`,
          /**
           * What the provider says it charged, and how much of the period it
           * covers. NULL sums to NULL in Postgres, so a provider that reports
           * no cost at all comes back as null rather than as a confident zero.
           *
           * `billedRows` is what stops a PARTIAL answer from reading as a
           * complete one: the cost report settles slower than the usage report,
           * so today's tokens routinely arrive before today's money. Showing a
           * total billed over five days next to a total counted over six is a
           * gap that is entirely our own reporting lag.
           */
          billedUsd: sql<string | null>`sum(${importedUsageDaily.billedUsd})`,
          billedRows: sql<string>`count(${importedUsageDaily.billedUsd})`,
          rows: sql<string>`count(*)`,
        })
        .from(importedUsageDaily)
        .where(
          and(
            eq(importedUsageDaily.projectId, project.id),
            gte(importedUsageDaily.day, from),
            lte(importedUsageDaily.day, to),
            notBefore(importedUsageDaily.day, floor),
          ),
        )
        .groupBy(importedUsageDaily.provider),
      db
        .select({
          provider: providerConnections.provider,
          lastSyncedAt: providerConnections.lastSyncedAt,
          status: providerConnections.status,
        })
        .from(providerConnections)
        .where(eq(providerConnections.projectId, project.id)),
    ]);

    const byProvider = new Map<
      string,
      { trackedUsd: number; reportedUsd: number; events: number; unpricedTracked: number;
        unpricedReported: number; daysTracked: number; daysReported: number;
        billedUsd: number | null; billedRows: number; reportedRows: number }
    >();
    const slot = (p: string) => {
      const existing = byProvider.get(p);
      if (existing) return existing;
      const fresh = {
        trackedUsd: 0, reportedUsd: 0, events: 0, unpricedTracked: 0,
        unpricedReported: 0, daysTracked: 0, daysReported: 0,
        billedUsd: null as number | null, billedRows: 0, reportedRows: 0,
      };
      byProvider.set(p, fresh);
      return fresh;
    };
    for (const t of tracked) {
      const s = slot(t.provider);
      s.trackedUsd = Number(t.costUsd);
      s.events = Number(t.events);
      s.unpricedTracked = Number(t.unpriced);
      s.daysTracked = Number(t.days);
    }
    for (const r of reported) {
      /**
       * Claude Code lands on the ANTHROPIC side, and getting this wrong
       * invented a discrepancy out of thin air.
       *
       * The two halves label it differently, each correctly for its own job.
       * Telemetry normalises `claude_code.*` metrics to `anthropic`, because
       * the invoice they land on is Anthropic's. The connector keeps
       * `claude_code` apart, because the organisation's API report and the
       * per-developer Claude Code report are two different documents and
       * merging them would count the same tokens twice.
       *
       * So a company running the API in its app AND Claude Code in its editors
       * has both inside our `anthropic` bucket, while only the API arrives
       * labelled `anthropic` from their side. Comparing those two would show a
       * large positive gap that means nothing, on exactly the account that uses
       * the product most. Folding it back in is what makes the two sides
       * describe the same thing.
       */
      const s = slot(r.provider === "claude_code" ? "anthropic" : r.provider);
      s.reportedUsd += Number(r.costUsd);
      s.unpricedReported += Number(r.unpriced);
      s.daysReported = Math.max(s.daysReported, Number(r.days));
      s.reportedRows += Number(r.rows);
      if (r.billedUsd !== null) {
        s.billedUsd = (s.billedUsd ?? 0) + Number(r.billedUsd);
        s.billedRows += Number(r.billedRows);
      }
    }

    /**
     * Claude Code rides on the Anthropic connection but reports as its own
     * provider, so its sync timestamp answers for both.
     */
    const syncedAt = (provider: string) =>
      conns.find((k) => k.provider === provider || (provider === "claude_code" && k.provider === "anthropic"))
        ?.lastSyncedAt ?? null;

    const providers = [...byProvider.entries()]
      // Only where BOTH sides exist is there anything to reconcile. One side
      // alone is not a gap, it is a provider nobody connected.
      .filter(([, v]) => v.trackedUsd > 0 && v.reportedUsd > 0)
      .map(([provider, v]) => {
        const delta = roundUsd(v.trackedUsd - v.reportedUsd);
        return {
          provider,
          trackedUsd: roundUsd(v.trackedUsd),
          reportedUsd: roundUsd(v.reportedUsd),
          deltaUsd: delta,
          /**
           * Of the PROVIDER's number, which is the one nearer the invoice.
           *
           * Two decimals, not the eight roundUsd gives money. This is a
           * percentage: "-3.33333333%" reads as a measurement nobody made.
           */
          deltaPct:
            v.reportedUsd > 0 ? Math.round((delta / v.reportedUsd) * 100 * 100) / 100 : 0,
          lastSyncedAt: syncedAt(provider)?.toISOString() ?? null,
          /** Facts the screen turns into "ruled out" or "found". */
          unpricedEvents: v.unpricedTracked,
          unpricedImportedRows: v.unpricedReported,
          daysTracked: v.daysTracked,
          daysReported: v.daysReported,
          events: v.events,
          /**
           * What the provider says it CHARGED, when it publishes that apart
           * from the token counts. Null everywhere else, and null is the
           * honest answer: the two figures above are both priced by our own
           * catalog, so neither of them can ever disagree with us about a RATE.
           * This one can, which is the only reason it is here.
           *
           * Additive, never replacing anything: an older bundle keeps reading
           * the two columns it already knows.
           */
          billedUsd: v.billedUsd === null ? null : roundUsd(v.billedUsd),
          /**
           * The gap the customer actually asked about, and the reason the
           * screen exists: our number against theirs.
           */
          billedDeltaUsd: v.billedUsd === null ? null : roundUsd(v.trackedUsd - v.billedUsd),
          /**
           * True when the cost report covers every row the usage report does.
           *
           * False means the bill is still settling and the gap is partly our
           * own lag, which the screen has to say instead of letting somebody
           * read it as a discrepancy.
           */
          billedComplete: v.billedUsd === null ? null : v.billedRows >= v.reportedRows,
        };
      })
      .sort((a, b) => Math.abs(b.deltaUsd) - Math.abs(a.deltaUsd));

    return c.json({ month, providers });
  });

  /**
   * The same gap, month by month. One delta is a curiosity; a trend is a control.
   *
   * NOT GATED AS A FEATURE, and that is deliberate. The pricing page promises
   * "paid plans buy capacity and history, not features", so putting a lock on
   * this would break the one promise that page makes. It is limited by the
   * plan's retention window instead, which is the thing the plan actually sells:
   * Free reads 7 days, Pro 90, Scale 395. Closing a year needs thirteen months,
   * and thirteen months is what Scale is.
   *
   * The daily rollups it reads are kept forever on every plan (see plans.ts), so
   * upgrading does not just start collecting: the history is already there and
   * appears the moment the window widens.
   */
  app.get("/v1/projects/:id/reconcile/history", async (c) => {
    const project = await accessibleProject(c.get("userId"), c.req.param("id"));
    if (!project) return c.json({ error: "not_found" }, 404);

    const floor = await retentionFloor(project.organizationId);
    // The current month is still moving on both sides, so it is not a closed
    // comparison and would read as a gap that keeps changing by itself.
    const firstOfThisMonth = `${new Date().toISOString().slice(0, 7)}-01`;

    // to_char and not substring: `day` reads as a YYYY-MM-DD string in
    // TypeScript but the column underneath is a real Postgres `date`, and
    // substring() on a date is a type error at query time, not at build time.
    // Two expressions rather than one helper because the column types are
    // table-specific and generic-ing over them costs more reading than typing.
    const trackedMonth = sql<string>`to_char(${usageDaily.day}, 'YYYY-MM')`;
    const reportedMonth = sql<string>`to_char(${importedUsageDaily.day}, 'YYYY-MM')`;

    const [tracked, reported] = await Promise.all([
      db
        .select({
          month: trackedMonth,
          provider: usageDaily.provider,
          costUsd: sql<string>`sum(${usageDaily.costUsd})`,
        })
        .from(usageDaily)
        .where(
          and(
            eq(usageDaily.projectId, project.id),
            lt(usageDaily.day, firstOfThisMonth),
            notBefore(usageDaily.day, floor),
          ),
        )
        .groupBy(trackedMonth, usageDaily.provider),
      db
        .select({
          month: reportedMonth,
          provider: importedUsageDaily.provider,
          costUsd: sql<string>`sum(${importedUsageDaily.costUsd})`,
        })
        .from(importedUsageDaily)
        .where(
          and(
            eq(importedUsageDaily.projectId, project.id),
            lt(importedUsageDaily.day, firstOfThisMonth),
            notBefore(importedUsageDaily.day, floor),
          ),
        )
        .groupBy(reportedMonth, importedUsageDaily.provider),
    ]);

    const key = (month: string, provider: string) => `${month}|${provider}`;
    const rows = new Map<string, { month: string; provider: string; tracked: number; reported: number }>();
    const slot = (month: string, provider: string) => {
      const k = key(month, provider);
      const found = rows.get(k);
      if (found) return found;
      const fresh = { month, provider, tracked: 0, reported: 0 };
      rows.set(k, fresh);
      return fresh;
    };
    for (const t of tracked) slot(t.month, t.provider).tracked += Number(t.costUsd);
    // Claude Code lands on Anthropic's invoice; see the reconcile endpoint above.
    for (const r of reported) {
      slot(r.month, r.provider === "claude_code" ? "anthropic" : r.provider).reported += Number(
        r.costUsd,
      );
    }

    const months = [...rows.values()]
      .filter((r) => r.tracked > 0 && r.reported > 0)
      .map((r) => ({
        month: r.month,
        provider: r.provider,
        trackedUsd: roundUsd(r.tracked),
        reportedUsd: roundUsd(r.reported),
        deltaUsd: roundUsd(r.tracked - r.reported),
        deltaPct:
          r.reported > 0 ? Math.round(((r.tracked - r.reported) / r.reported) * 100 * 100) / 100 : 0,
      }))
      .sort((a, b) => (a.month === b.month ? a.provider.localeCompare(b.provider) : a.month.localeCompare(b.month)));

    const closes = await db
      .select()
      .from(monthCloses)
      .where(eq(monthCloses.projectId, project.id));
    const closedBy = new Map(closes.map((k) => [`${k.month}|${k.provider}`, k]));

    return c.json({
      retentionFloor: floor,
      months: months.map((m) => {
        const signed = closedBy.get(`${m.month}|${m.provider}`);
        if (!signed) return { ...m, closed: null };
        const closedDelta = Number(signed.deltaUsd);
        return {
          ...m,
          /**
           * What the numbers were at sign-off, and how far they have moved
           * since. NOT a freeze: the figures above keep being repriced, which
           * is a promise this product makes on purpose. What the person needs
           * is to be told when the thing they already booked has changed.
           */
          closed: {
            trackedUsd: Number(signed.trackedUsd),
            reportedUsd: Number(signed.reportedUsd),
            deltaUsd: closedDelta,
            closedAt: signed.closedAt.toISOString(),
            closedBy: signed.closedBy,
            movedSinceUsd: roundUsd(m.trackedUsd - Number(signed.trackedUsd)),
          },
        };
      }),
    });
  });

  /**
   * Signs off a closed month: writes down what it read today.
   *
   * Deliberately overwrites an existing sign-off rather than refusing. A month
   * re-closed after a correction is the normal accounting motion, and the
   * activity log below is what keeps the history of who closed it and when.
   * Refusing would leave the person with a stale figure and no way forward.
   */
  app.post("/v1/projects/:id/reconcile/close", async (c) => {
    const project = await manageableProject(c.get("userId"), c.req.param("id"));
    if (!project) return c.json({ error: "not_found" }, 404);

    const body = (await c.req.json().catch(() => null)) as { month?: string } | null;
    const month = body?.month ?? "";
    if (!/^\d{4}-\d{2}$/.test(month)) return c.json({ error: "invalid_month" }, 400);
    // A month that has not ended is still arriving on both sides. Signing off
    // on a figure that changes by itself is worse than not signing off at all.
    if (month >= new Date().toISOString().slice(0, 7)) {
      return c.json(
        { error: "month_not_closed", detail: "That month has not ended yet, so its figures are still moving." },
        400,
      );
    }

    const [yearStr, monthStr] = month.split("-") as [string, string];
    const lastDay = daysInMonthUtc(Number(yearStr), Number(monthStr));
    const from = `${month}-01`;
    const to = `${month}-${String(lastDay).padStart(2, "0")}`;

    const [tracked, reported] = await Promise.all([
      db
        .select({
          provider: usageDaily.provider,
          costUsd: sql<string>`sum(${usageDaily.costUsd})`,
        })
        .from(usageDaily)
        .where(
          and(
            eq(usageDaily.projectId, project.id),
            gte(usageDaily.day, from),
            lte(usageDaily.day, to),
          ),
        )
        .groupBy(usageDaily.provider),
      db
        .select({
          provider: importedUsageDaily.provider,
          costUsd: sql<string>`sum(${importedUsageDaily.costUsd})`,
        })
        .from(importedUsageDaily)
        .where(
          and(
            eq(importedUsageDaily.projectId, project.id),
            gte(importedUsageDaily.day, from),
            lte(importedUsageDaily.day, to),
          ),
        )
        .groupBy(importedUsageDaily.provider),
    ]);

    const totals = new Map<string, { ours: number; theirs: number }>();
    const slot = (p: string) => {
      const found = totals.get(p);
      if (found) return found;
      const fresh = { ours: 0, theirs: 0 };
      totals.set(p, fresh);
      return fresh;
    };
    for (const t of tracked) slot(t.provider).ours += Number(t.costUsd);
    for (const r of reported) {
      slot(r.provider === "claude_code" ? "anthropic" : r.provider).theirs += Number(r.costUsd);
    }

    const rows = [...totals.entries()]
      .filter(([, v]) => v.ours > 0 && v.theirs > 0)
      .map(([provider, v]) => ({
        projectId: project.id,
        month,
        provider,
        trackedUsd: String(roundUsd(v.ours)),
        reportedUsd: String(roundUsd(v.theirs)),
        deltaUsd: String(roundUsd(v.ours - v.theirs)),
        closedBy: c.get("userEmail"),
        closedAt: new Date(),
      }));
    if (rows.length === 0) {
      return c.json(
        { error: "nothing_to_close", detail: "That month has no provider to reconcile against." },
        400,
      );
    }

    await db
      .insert(monthCloses)
      .values(rows)
      .onConflictDoUpdate({
        target: [monthCloses.projectId, monthCloses.month, monthCloses.provider],
        set: {
          trackedUsd: sql`excluded.tracked_usd`,
          reportedUsd: sql`excluded.reported_usd`,
          deltaUsd: sql`excluded.delta_usd`,
          closedAt: sql`excluded.closed_at`,
          closedBy: sql`excluded.closed_by`,
        },
      });

    await recordAudit(db, {
      actorEmail: c.get("userEmail"),
      organizationId: project.organizationId!,
      projectId: project.id,
      action: "month.closed",
      target: month,
      details: { providers: rows.length },
    });

    return c.json({ month, closed: rows.length });
  });

  /** Daily spend split by provider. Feeds the stacked Overview chart. */
  app.get("/v1/projects/:id/daily", async (c) => {
    const project = await accessibleProject(c.get("userId"), c.req.param("id"));
    if (!project) return c.json({ error: "not_found" }, 404);

    const month = c.req.query("month") ?? new Date().toISOString().slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(month)) return c.json({ error: "invalid_month" }, 400);
    const [yearStr, monthStr] = month.split("-") as [string, string];
    // Real last day: "-31" would be an invalid date in 30-day months.
    const lastDay = daysInMonthUtc(Number(yearStr), Number(monthStr));

    const rows = await db
      .select({
        day: usageDaily.day,
        provider: usageDaily.provider,
        costUsd: sql<string>`sum(${usageDaily.costUsd})`,
      })
      .from(usageDaily)
      .where(
        and(
          eq(usageDaily.projectId, project.id),
          gte(usageDaily.day, `${month}-01`),
          lte(usageDaily.day, `${month}-${String(lastDay).padStart(2, "0")}`),
          notBefore(usageDaily.day, await retentionFloor(project.organizationId)),
        ),
      )
      .groupBy(usageDaily.day, usageDaily.provider)
      .orderBy(usageDaily.day);

    return c.json({
      month,
      rows: rows.map((r) => ({ day: r.day, provider: r.provider, costUsd: Number(r.costUsd) })),
    });
  });

  app.get("/v1/projects/:id/breakdown", async (c) => {
    const project = await accessibleProject(c.get("userId"), c.req.param("id"));
    if (!project) return c.json({ error: "not_found" }, 404);

    const by = c.req.query("by") ?? "model";
    const dimensions = {
      model: usageDaily.model,
      provider: usageDaily.provider,
      feature: usageDaily.feature,
      day: usageDaily.day,
    } as const;
    const dimension = dimensions[by as keyof typeof dimensions];
    if (!dimension) return c.json({ error: "invalid_dimension" }, 400);

    const filters = [eq(usageDaily.projectId, project.id)];
    const from = c.req.query("from");
    const to = c.req.query("to");
    if (from) filters.push(gte(usageDaily.day, from));
    if (to) filters.push(lte(usageDaily.day, to));
    const floor = await retentionFloor(project.organizationId);
    if (floor) filters.push(gte(usageDaily.day, floor));

    const rows = await db
      .select({
        key: dimension,
        costUsd: sql<string>`sum(${usageDaily.costUsd})`,
        events: sql<string>`sum(${usageDaily.events})`,
        inputTokens: sql<string>`sum(${usageDaily.inputTokens})`,
        outputTokens: sql<string>`sum(${usageDaily.outputTokens})`,
        // Without this the sum lies silently: a model outside the catalog comes in
        // at zero cost and disappears INSIDE the total, with no error and no
        // warning. The customer reads a cheap month. A number smaller than the
        // truth is the most expensive defect a cost product can have.
        unpricedEvents: sql<string>`sum(${usageDaily.unpricedEvents})`,
      })
      .from(usageDaily)
      .where(and(...filters))
      .groupBy(dimension)
      .orderBy(desc(sql`sum(${usageDaily.costUsd})`));

    return c.json({
      by,
      rows: rows.map((r) => ({
        key: r.key === "" ? null : r.key,
        costUsd: Number(r.costUsd),
        events: Number(r.events),
        inputTokens: Number(r.inputTokens),
        outputTokens: Number(r.outputTokens),
        unpricedEvents: Number(r.unpricedEvents ?? 0),
      })),
    });
  });

  /** Deploy markers for a month. Annotates the Overview daily chart. */
  app.get("/v1/projects/:id/deploys", async (c) => {
    const project = await accessibleProject(c.get("userId"), c.req.param("id"));
    if (!project) return c.json({ error: "not_found" }, 404);

    const month = c.req.query("month") ?? new Date().toISOString().slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(month)) return c.json({ error: "invalid_month" }, 400);
    const [yearStr, monthStr] = month.split("-") as [string, string];
    const start = new Date(Date.UTC(Number(yearStr), Number(monthStr) - 1, 1));
    const end = new Date(Date.UTC(Number(yearStr), Number(monthStr), 1));

    // A deploy marker annotates the chart. Outside the plan's window there is no
    // chart to annotate, and letting the marker show up on its own would show a free
    // account exactly the period its plan does not cover.
    const floor = await retentionFloor(project.organizationId);
    const floorTs = floor ? new Date(`${floor}T00:00:00Z`) : null;

    const rows = await db
      .select({ id: deploys.id, ts: deploys.ts, sha: deploys.sha, label: deploys.label })
      .from(deploys)
      .where(
        and(
          eq(deploys.projectId, project.id),
          gte(deploys.ts, floorTs && floorTs > start ? floorTs : start),
          lt(deploys.ts, end),
        ),
      )
      .orderBy(deploys.ts)
      .limit(200);

    return c.json({
      month,
      deploys: rows.map((r) => ({ ...r, day: r.ts.toISOString().slice(0, 10) })),
    });
  });

  /**
   * Repricing simulator (cost-only): applies TODAY's catalog prices to the
   * period's real token volumes and answers "what would model X have cost?".
   * Keeps the project's actual cached-token mix (candidate cache rate, or
   * its input rate when it has none). Pure arithmetic: quality, latency
   * and context fit stay a human decision.
   */
  app.get("/v1/projects/:id/simulate", async (c) => {
    const project = await accessibleProject(c.get("userId"), c.req.param("id"));
    if (!project) return c.json({ error: "not_found" }, 404);

    const filters = [eq(usageDaily.projectId, project.id)];
    const from = c.req.query("from");
    const to = c.req.query("to");
    if (from) filters.push(gte(usageDaily.day, from));
    if (to) filters.push(lte(usageDaily.day, to));
    const floor = await retentionFloor(project.organizationId);
    if (floor) filters.push(gte(usageDaily.day, floor));

    const used = await db
      .select({
        provider: usageDaily.provider,
        model: usageDaily.model,
        events: sql<string>`sum(${usageDaily.events})`,
        inputTokens: sql<string>`sum(${usageDaily.inputTokens})`,
        outputTokens: sql<string>`sum(${usageDaily.outputTokens})`,
        cachedTokens: sql<string>`sum(${usageDaily.cachedTokens})`,
        cacheWriteTokens: sql<string>`sum(${usageDaily.cacheWriteTokens})`,
        costUsd: sql<string>`sum(${usageDaily.costUsd})`,
      })
      .from(usageDaily)
      .where(and(...filters))
      .groupBy(usageDaily.provider, usageDaily.model)
      .orderBy(desc(sql`sum(${usageDaily.costUsd})`));

    // Prices effective right now: the shared catalog plus THIS project's own
    // negotiated rates, which win. Simulating a switch at list price when
    // the customer has a contract answers the wrong question.
    //
    // The projectId filter is not optional. Without it the query returned
    // every project's private rates, so one customer's negotiated tariff
    // would price another customer's simulation.
    const now = new Date();
    const priceRows = await db
      .select()
      .from(modelPrices)
      .where(
        and(
          or(isNull(modelPrices.projectId), eq(modelPrices.projectId, project.id)),
          lte(modelPrices.effectiveFrom, now),
          or(isNull(modelPrices.effectiveTo), gt(modelPrices.effectiveTo, now)),
        ),
      )
      // Own rate first, then newest: the first row seen per key wins.
      // Sorting on project_id itself would NOT do it: DESC puts NULLs
      // first in Postgres, which is exactly backwards and would let the
      // list price quietly beat the contract.
      .orderBy(sql`${modelPrices.projectId} is null`, desc(modelPrices.effectiveFrom));
    const catalog = new Map<string, (typeof priceRows)[number]>();
    for (const p of priceRows) {
      const key = `${p.provider}/${p.model}`;
      if (!catalog.has(key)) catalog.set(key, p);
    }

    /**
     * Alternatives only for the model in focus.
     *
     * The screen shows the whole catalog for ONE model at a time, but this computed
     * it for every model in use: a project with twenty models put 45,000 rows in the
     * JSON to draw 2,300. With a focus, the size of the response stops depending on
     * how many models the customer uses.
     *
     * `used` arrives sorted by cost, so with no parameter the focus is the largest
     * spend, the row the screen already opened selected.
     */
    const asked = c.req.query("model");
    const focus = used.some((u) => u.model === asked) ? asked : used[0]?.model;

    const rows = used.map((u) => {
      const usage = {
        inputTokens: Number(u.inputTokens),
        outputTokens: Number(u.outputTokens),
        cachedTokens: Number(u.cachedTokens),
        cacheWriteTokens: Number(u.cacheWriteTokens ?? 0),
      };
      // Same text, different tokenizer: how many tokens the candidate would have
      // made out of what this model actually made.
      const mine = tokenizerRatioFor(u.provider, u.model);
      const ratioFor = (p: { provider: string; model: string }) =>
        tokenizerRatioFor(p.provider, p.model) / mine;
      const head = {
        provider: u.provider,
        model: u.model,
        events: Number(u.events),
        ...usage,
        costUsd: Number(u.costUsd),
      };
      if (u.model !== focus) return { ...head, alternatives: [] };

      return {
        ...head,
        /**
         * The whole catalog, not a slice of it.
         *
         * I already tried cutting here: the 15 cheapest plus 5 just above the
         * current cost. It came out worse, and the screen showed why: the 5 above
         * were aliases of the SAME model on Bedrock, all at +0%, and the 15 below
         * were nano and flash. What disappeared was exactly the middle (Sonnet,
         * Haiku, GPT-5, Gemini Pro), which is where the switch someone would really
         * make lives.
         *
         * No cut-off rule knows which model the person has in mind. The public
         * calculator had already solved this the right way: show everything and give
         * it a search box. This is the same question, so it is the same answer.
         */
        alternatives: [...catalog.values()]
          // A model is no alternative to itself, also via dated ids
          // (claude-sonnet-5-20250929 vs catalog claude-sonnet-5).
          .filter((p) => u.model !== p.model && !u.model.startsWith(`${p.model}-`))
          .map((p) => ({
            provider: p.provider,
            model: p.model,
            // Aggregated period tokens: base rates only, since the long-context
            // tier is a per-call rule and would mis-fire on totals.
            //
            // Input is rescaled by the ratio between the two tokenizers before
            // it is priced. Claude 4.7 and later cut the same text into about
            // 30% more tokens, so pricing the old model's token count at the new
            // model's rate answers a question nobody asked and always errs on
            // the flattering side. Output is left alone: its length is decided
            // by the answer, not by how the prompt was cut.
            simUsd: calculateCostUsd(
              { ...usage, inputTokens: Math.round(usage.inputTokens * ratioFor(p)), cachedTokens: Math.round(usage.cachedTokens * ratioFor(p)) },
              {
                inputPerMTok: Number(p.inputPerMTok),
                outputPerMTok: Number(p.outputPerMTok),
                cachedInputPerMTok:
                  p.cachedInputPerMTok === null ? undefined : Number(p.cachedInputPerMTok),
              },
            ),
          }))
          .sort((a, b) => a.simUsd - b.simUsd),
      };
    });

    return c.json({ rows });
  });

  app.get("/v1/projects/:id/users", async (c) => {
    const project = await accessibleProject(c.get("userId"), c.req.param("id"));
    if (!project) return c.json({ error: "not_found" }, 404);

    /**
     * A ceiling of 5,000 rather than 200, because of the export.
     *
     * The screen is a ranking: 50 rows answer "who costs me the most" and nobody
     * scrolls a thousand customers. The CSV is a different question: it goes to a
     * spreadsheet, to be reconciled against the invoice, and a file that brings 200
     * of 3,000 without saying so is the most expensive defect this product can have:
     * a number smaller than the truth, with no error on screen.
     *
     * 5,000 and not unlimited because the response is JSON in a single request;
     * above that the right answer is an asynchronous export, not a bigger ceiling.
     */
    const limit = Math.min(Number(c.req.query("limit") ?? 50), 5000);
    const filters = [eq(userDaily.projectId, project.id)];
    const from = c.req.query("from");
    const to = c.req.query("to");
    if (from) filters.push(gte(userDaily.day, from));
    if (to) filters.push(lte(userDaily.day, to));
    const floor = await retentionFloor(project.organizationId);
    if (floor) filters.push(gte(userDaily.day, floor));

    const rows = await db
      .select({
        endUserId: userDaily.endUserId,
        costUsd: sql<string>`sum(${userDaily.costUsd})`,
        events: sql<string>`sum(${userDaily.events})`,
      })
      .from(userDaily)
      .where(and(...filters))
      .groupBy(userDaily.endUserId)
      .orderBy(desc(sql`sum(${userDaily.costUsd})`))
      .limit(limit);

    /**
     * How much of the period this ranking actually accounts for.
     *
     * `user_daily` only ever receives an event that arrived WITH an endUserId
     * (see event-store.ts), so every total on this screen is a subset of the
     * project's spend, and until now nothing said by how much. That is the
     * defect described three paragraphs up, on this same screen: a number
     * smaller than the truth, with no error next to it.
     *
     * What falls in the gap is not noise. It is the work nobody triggered by
     * hand: nightly jobs, retries, evaluation runs, backfills. That spend is
     * real and it is usually driven by particular customers, so leaving it out
     * silently makes the expensive accounts read as cheap, which is the exact
     * question this screen exists to answer.
     *
     * Deliberately NOT invented as a synthetic customer row. We do not know who
     * that spend belongs to, and a row called "unattributed" sorted among real
     * customers invites somebody to treat it as one. It is a total beside the
     * ranking, which is what it honestly is.
     */
    const [totals] = await db
      .select({
        costUsd: sql<string>`coalesce(sum(${usageDaily.costUsd}), 0)`,
        events: sql<string>`coalesce(sum(${usageDaily.events}), 0)`,
      })
      .from(usageDaily)
      .where(
        and(
          eq(usageDaily.projectId, project.id),
          ...(from ? [gte(usageDaily.day, from)] : []),
          ...(to ? [lte(usageDaily.day, to)] : []),
          ...(floor ? [gte(usageDaily.day, floor)] : []),
        ),
      );

    // The attributed sum comes from a second query over the same filters and
    // not from adding up `rows`: `rows` is capped by `limit`, so on a project
    // with more customers than the ceiling it would understate the attributed
    // side and overstate the gap, which is the mistake this whole block exists
    // to stop.
    const [attributed] = await db
      .select({ costUsd: sql<string>`coalesce(sum(${userDaily.costUsd}), 0)` })
      .from(userDaily)
      .where(and(...filters));

    const totalUsd = roundUsd(Number(totals?.costUsd ?? 0));
    const attributedUsd = roundUsd(Number(attributed?.costUsd ?? 0));

    /**
     * The SAME measurement over the window immediately BEFORE this one.
     *
     * The level does not catch a regression, the direction does. A box that
     * only appears at 2% stays silent while somebody ships a call path that
     * forgets the id and the gap walks from 0.4% to 1.9%, which is exactly when
     * it is cheapest to fix. Raised by a reader on 11/08/2026, who
     * wanted a permanent row for it instead. A permanent row has the same
     * problem as the floor with the sign flipped: a line printed every day at
     * 0.4% is the line people stop seeing. So what ships is the comparison,
     * which speaks when the number MOVED and is quiet when it did not.
     *
     * BOTH FIELDS NULL whenever there is nothing honest to compare against, and
     * that is the only thing null means here:
     *
     *   - an unbounded period ("all time") has no window before it;
     *   - a previous window reaching past the plan's retention floor reads as
     *     zero spend, and comparing against it would turn a plan limit into an
     *     invented spike, on the plan least able to tell the difference;
     *   - a previous window with no spend at all gives a share of 0/0, and a
     *     project's first month would otherwise report a rise from nothing.
     */
    const MS_PER_DAY = 86_400_000;
    const shiftDay = (day: string, by: number) =>
      new Date(new Date(`${day}T00:00:00Z`).getTime() + by * MS_PER_DAY).toISOString().slice(0, 10);

    let previousTotalUsd: number | null = null;
    let previousUnattributedUsd: number | null = null;
    if (from && to && from <= to) {
      const span =
        Math.round(
          (new Date(`${to}T00:00:00Z`).getTime() - new Date(`${from}T00:00:00Z`).getTime()) /
            MS_PER_DAY,
        ) + 1;
      const previousFrom = shiftDay(from, -span);
      const previousTo = shiftDay(from, -1);
      if (!floor || previousFrom >= floor) {
        const [previousTotals, previousAttributed] = await Promise.all([
          db
            .select({ costUsd: sql<string>`coalesce(sum(${usageDaily.costUsd}), 0)` })
            .from(usageDaily)
            .where(
              and(
                eq(usageDaily.projectId, project.id),
                gte(usageDaily.day, previousFrom),
                lte(usageDaily.day, previousTo),
              ),
            ),
          db
            .select({ costUsd: sql<string>`coalesce(sum(${userDaily.costUsd}), 0)` })
            .from(userDaily)
            .where(
              and(
                eq(userDaily.projectId, project.id),
                gte(userDaily.day, previousFrom),
                lte(userDaily.day, previousTo),
              ),
            ),
        ]);
        const previousTotal = roundUsd(Number(previousTotals[0]?.costUsd ?? 0));
        if (previousTotal > 0) {
          previousTotalUsd = previousTotal;
          previousUnattributedUsd = roundUsd(
            Math.max(0, previousTotal - roundUsd(Number(previousAttributed[0]?.costUsd ?? 0))),
          );
        }
      }
    }

    /**
     * The tag keys carried by the calls that are MISSING from the ranking.
     *
     * "Wherever you cannot reject, you have to reflect." That is a reader's
     * sentence, on Reddit on 10/08/2026, and it names the shape better than the
     * comment that used to be here. The event schema is strict at the top level
     * and refuses an unknown FIELD with a 400, so `inputToken` without the s is
     * a visible error instead of a silent zero. Tags sit one level below under a
     * catchall that accepts any key, and that is CORRECT, because accepting
     * anything is what a custom tag is. You cannot close the catchall. So the
     * rule that falls out is that what you cannot refuse, you have to show back.
     *
     * FILTERED ON `endUserId IS NULL`, and that is the whole design. The first
     * version only spoke when the ranking came back empty, which catches the
     * loud failure: nothing tagged, nothing on screen. The quiet one is worse
     * and it is what this now catches: most calls carry the right key, a few
     * carry `end_user_id`, the screen fills up, nothing looks wrong, and the
     * total is simply short. Same defect as an unattributed gap nobody states.
     *
     * Deliberately NOT "any key other than the one being ranked on", which was
     * the suggestion. `feature` is also not `endUserId` and is perfectly
     * correct, so that rule fires forever on every healthy project and teaches
     * its reader to ignore it. Looking only at the calls absent from the ranking
     * keeps the signal exactly on the symptom.
     *
     * Cheap for the same reason it is precise: `endUserId` is a denormalised
     * column with `events_project_user_idx` on (projectId, endUserId, ts), so
     * this is an index lookup, and the sample is capped.
     *
     * KEYS ONLY, NO COUNTS. Seeing `end_user_id` written on the screen answers
     * the question; how many times it arrived does not, and counting exactly
     * would mean reading the whole period through a set-returning function.
     */
    const startDay = floor && from && floor > from ? floor : (from ?? floor);
    const unattributedSample = await db
      .select({ tags: eventsTable.tags })
      .from(eventsTable)
      .where(
        and(
          eq(eventsTable.projectId, project.id),
          isNull(eventsTable.endUserId),
          ...(startDay ? [gte(eventsTable.ts, new Date(`${startDay}T00:00:00Z`))] : []),
          ...(to ? [lte(eventsTable.ts, new Date(`${to}T23:59:59.999Z`))] : []),
        ),
      )
      .limit(500);
    const tagKeysSeen = [
      ...new Set(unattributedSample.flatMap((e) => Object.keys(e.tags ?? {}))),
    ]
      .sort()
      .slice(0, 12);

    return c.json({
      users: rows.map((r) => ({
        endUserId: r.endUserId,
        costUsd: Number(r.costUsd),
        events: Number(r.events),
      })),
      totalUsd,
      attributedUsd,
      // Never below zero. Both sides are sums of the same events, but they are
      // written by different upserts, and a batch landing between the two
      // queries above can make the second one larger. A negative "unattributed"
      // on screen would look like a bug in the customer's data, not in ours.
      unattributedUsd: roundUsd(Math.max(0, totalUsd - attributedUsd)),
      // Always present, empty when nothing untagged carried a tag: a field that
      // appears and disappears is one the browser has to guard, and the rule
      // here is that a response only ever grows.
      tagKeysSeen,
      // Null and not absent, for the same reason, and typed as nullable from
      // the first day it exists so that "no comparable window" never has to be
      // expressed by removing a field later.
      previousTotalUsd,
      previousUnattributedUsd,
    });
  });

  app.get("/v1/projects/:id/events", async (c) => {
    const project = await accessibleProject(c.get("userId"), c.req.param("id"));
    if (!project) return c.json({ error: "not_found" }, 404);

    const limit = Math.min(Number(c.req.query("limit") ?? 50), 200);
    const filters = [eq(eventsTable.projectId, project.id)];
    const model = c.req.query("model");
    const feature = c.req.query("feature");
    const status = c.req.query("status");
    const endUserId = c.req.query("endUserId");
    /**
     * Model and customer match on a SUBSTRING, case-insensitively.
     *
     * They used to be exact equality, and the screen shows both as search fields
     * with the placeholder "Filter by model...". Typing `claude` in a project made
     * entirely of `claude-opus-5` returned "no requests match these filters": the
     * filter demanded the full id, which nobody memorises and nobody types. A field
     * that looks like a search has to search.
     *
     * `status` stays exact on purpose: it is a closed list in a select, not free
     * text. So does `feature`: the tag comes from the SDK and a link that one day
     * points at it will want the exact one, not the similar ones.
     */
    if (model) filters.push(ilike(eventsTable.model, `%${escapeLike(model)}%`));
    if (feature) filters.push(eq(eventsTable.feature, feature));
    if (status) filters.push(eq(eventsTable.status, status));
    if (endUserId) filters.push(ilike(eventsTable.endUserId, `%${escapeLike(endUserId)}%`));

    // The purge runs every five minutes and works in batches: on the day the window
    // shrinks, the expired event still sits in the database for hours. Reading by the
    // plan, rather than by whatever cleanup happened to leave behind, is what makes
    // the window the same for the customer and for the service.
    const floor = await retentionFloor(project.organizationId);
    if (floor) filters.push(gte(eventsTable.ts, new Date(`${floor}T00:00:00Z`)));

    /**
     * Two orders, and they answer different questions.
     *
     * `recent` (the default) is a JOURNAL: "what just happened", navigated
     * indefinitely with a cursor.
     *
     * `cost` is a RANKING: "which call cost me the most". That is the question the
     * product promises to answer and had no answer for on any screen. You could see
     * the cost of the month, of the model, of the customer, and never of the call.
     *
     * A ranking does not paginate, on purpose. Nobody walks ten thousand expensive
     * calls in order: the answer is in the first few. Paginating a ranking would
     * require a cursor on (cost, id) and would return a tail nobody reads, paying for
     * it in complexity and in scanning.
     */
    const sort = c.req.query("sort") === "cost" ? "cost" : "recent";

    if (sort === "cost") {
      const rows = await db
        .select()
        .from(eventsTable)
        .where(and(...filters))
        .orderBy(desc(eventsTable.costUsd), desc(eventsTable.id))
        .limit(limit);
      return c.json({
        events: rows.map((r) => ({ ...r, costUsd: Number(r.costUsd) })),
        nextCursor: null,
      });
    }

    // The cursor carries ts AND id, because ts alone LOSES ROWS. Events tied at the
    // same instant are not a rare case: a file import writes the whole day at
    // T12:00:00Z, so a day with 300 combinations becomes 300 events with the same
    // `ts` down to the microsecond. With `ts < cursor`, a page full of ties made the
    // next one skip ALL the rest of that instant: the person saw 50 of 300 requests
    // and the rest simply did not exist.
    //
    // The tuple comparison `(ts, id) < (...)` is the exact pair of the ORDER BY
    // below, and it is what Postgres can resolve through the index.
    const cursor = c.req.query("cursor");
    if (cursor) {
      // Old cursors (the ISO alone) stay valid: a dashboard left open at deploy time
      // must not break in the middle of pagination.
      const bar = cursor.indexOf("|");
      const tsPart = bar === -1 ? cursor : cursor.slice(0, bar);
      const idPart = bar === -1 ? "" : cursor.slice(bar + 1);
      const cursorDate = new Date(tsPart);
      if (Number.isNaN(cursorDate.getTime())) return c.json({ error: "invalid_cursor" }, 400);
      if (idPart && !UUID_RE.test(idPart)) return c.json({ error: "invalid_cursor" }, 400);
      filters.push(
        idPart
          ? sql`(${eventsTable.ts}, ${eventsTable.id}) < (${cursorDate}::timestamptz, ${idPart}::uuid)`
          : sql`${eventsTable.ts} < ${cursorDate}`,
      );
    }

    const rows = await db
      .select()
      .from(eventsTable)
      .where(and(...filters))
      .orderBy(desc(eventsTable.ts), desc(eventsTable.id))
      .limit(limit);

    const last = rows[rows.length - 1];
    return c.json({
      events: rows.map((r) => ({ ...r, costUsd: Number(r.costUsd) })),
      nextCursor: rows.length === limit && last ? `${last.ts.toISOString()}|${last.id}` : null,
    });
  });

  return app;
}
