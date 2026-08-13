import {
  boolean,
  bigint,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import type { EventTags } from "@kostlens/shared";

/**
 * Phase 1 schema: projects, keys, prices, events and rollups.
 * Organizations/users arrive with Better Auth in Phase 2 and will own
 * `projects` via a nullable FK added then.
 */

export const projects = pgTable(
  "projects",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /**
     * The id that appears in the URL. Ten characters instead of a 36-character
     * UUID, so a shared link reads as a link and not as a stack trace:
     *
     *   app.kostlens.com/p/k3f9x2m7qd/settings
     *   app.kostlens.com/p/820af007-63fc-4d4c-8f0e-5be1d982033e/settings
     *
     * The UUID stays the primary key. Seven tables point at it, and swapping
     * that out would be a seven-table migration to change how a string looks.
     * This column is a second name for the same row: the API accepts either,
     * so links people already saved keep working forever.
     *
     * Not a secret and not trying to be. Every project-scoped endpoint joins
     * `member` before returning anything, so guessing an id gets you a 404
     * exactly like guessing a UUID does.
     *
     * The default lives in the database, not in the API, so that every path
     * that creates a project gets one without anyone remembering to: the API,
     * the dev seed, and every test fixture. A default in application code is
     * an invitation for the row with no public id to show up through the one
     * path nobody reviewed.
     */
    publicId: text("public_id")
      .notNull()
      .default(sql`substr(md5(gen_random_uuid()::text), 1, 12)`),
    name: text("name").notNull(),
    /**
     * Better Auth organization that owns this project. Nullable only for
     * pre-auth local-dev seeds; every API-created project sets it, and all
     * dashboard access is checked through it (anti-IDOR).
     */
    organizationId: text("organization_id"),
    /**
     * Where THIS project's alerts go. Null = console only. Per-project on
     * purpose: a single global destination would mail every tenant's spend
     * to the operator.
     */
    alertEmail: text("alert_email"),
    /**
     * A SECOND destination, for the one alert whose reader does not write code.
     *
     * Every other alert here is an engineering matter: a spike, a budget, a
     * broken key, a ceiling. The reconciliation alert is not. It says the month
     * somebody is about to sign off does not agree with the provider's own
     * figures, and the person who has to explain that never opens a dashboard.
     *
     * Deliberately NOT a general routing table. Deciding which alerts are
     * "finance" and which are "engineering" is a guess with nobody using the
     * product yet, and getting it wrong either wakes finance up over a rate
     * limit or loses them the one message they needed. So the rule is fixed,
     * narrow, and WRITTEN ON THE SCREEN next to the field: this address gets
     * the monthly reconciliation alert, and nothing else.
     *
     * It is additional, never a redirect. A gap between our number and the
     * provider's is usually missing instrumentation, which is engineering's
     * problem, so both addresses get it.
     */
    financeEmail: text("finance_email"),
    slackWebhookUrl: text("slack_webhook_url"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("projects_org_idx").on(t.organizationId),
    uniqueIndex("projects_public_id_idx").on(t.publicId),
  ],
);

export const apiKeys = pgTable(
  "api_keys",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id),
    /** SHA-256 of the ingest key. The plaintext is shown once and never stored. */
    keyHash: text("key_hash").notNull(),
    label: text("label").notNull().default(""),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => [uniqueIndex("api_keys_key_hash_idx").on(t.keyHash)],
);

/**
 * Versioned price table: the heart of server-side cost calculation.
 * A price row applies to events whose `ts` falls inside
 * [effectiveFrom, effectiveTo). An open interval (null effectiveTo) is the
 * current price. Rates are USD per million tokens.
 */
export const modelPrices = pgTable(
  "model_prices",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /**
     * NULL = the public catalog, maintained by the sync and shared by
     * everyone. Set = one project's own rate, which wins over the catalog
     * for that project only.
     *
     * Overrides live in the SAME table on purpose: a negotiated enterprise
     * rate is not a different kind of price, it is the same versioned row
     * with a narrower audience. Reusing the table means effective windows,
     * long-context tiers, the alias matcher and the backfill all work on it
     * for free: a separate table would have meant reimplementing four
     * things that are already right, and every one of them touches money.
     */
    projectId: uuid("project_id").references(() => projects.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    inputPerMTok: numeric("input_per_mtok", { precision: 12, scale: 6 }).notNull(),
    outputPerMTok: numeric("output_per_mtok", { precision: 12, scale: 6 }).notNull(),
    cachedInputPerMTok: numeric("cached_input_per_mtok", { precision: 12, scale: 6 }),
    /**
     * What it costs to WRITE into the cache, published per model rather than
     * guessed from a provider-wide multiplier.
     *
     * The two are not the same thing. A multiplier of 1.25 is right for
     * Anthropic and wrong for anyone whose write price is not exactly 1.25x
     * their input, and it can never know that a given model has no cache at
     * all. LiteLLM already ships both numbers for 243 models and refreshes
     * daily, so this is the same deal as the base price: sync it, never
     * remember it.
     *
     * NULL means the source said nothing, and the pricing engine then falls
     * back to the provider multiplier, and to the plain input rate after that.
     */
    cacheWritePerMTok: numeric("cache_write_per_mtok", { precision: 12, scale: 6 }),
    /** Same, for the one-hour TTL, which providers charge more for. */
    cacheWrite1hPerMTok: numeric("cache_write_1h_per_mtok", { precision: 12, scale: 6 }),
    /**
     * Reasoning tokens, when the provider prices them apart from output.
     *
     * Null on almost everything, and that is correct: of the 51 models that
     * publish it, 45 publish their own output rate. The six that differ move
     * a lot (Qwen Plus charges 3.33x, Perplexity's deep research 0.38x), which
     * is why one nullable column beats assuming they are the same.
     */
    reasoningPerMTok: numeric("reasoning_per_mtok", { precision: 12, scale: 6 }),
    /**
     * Long-context tier: calls whose inputTokens exceed the threshold are
     * billed ENTIRELY at the long rates (Gemini/Claude convention). All
     * null = model has a single tier.
     */
    longContextThreshold: integer("long_context_threshold"),
    longInputPerMTok: numeric("long_input_per_mtok", { precision: 12, scale: 6 }),
    longOutputPerMTok: numeric("long_output_per_mtok", { precision: 12, scale: 6 }),
    longCachedInputPerMTok: numeric("long_cached_input_per_mtok", { precision: 12, scale: 6 }),
    effectiveFrom: timestamp("effective_from", { withTimezone: true }).notNull(),
    effectiveTo: timestamp("effective_to", { withTimezone: true }),
  },
  (t) => [
    index("model_prices_lookup_idx").on(t.provider, t.model, t.effectiveFrom),
    index("model_prices_project_idx").on(t.projectId, t.provider, t.model, t.effectiveFrom),
  ],
);

export const events = pgTable(
  "events",
  {
    /** Client-generated UUID → idempotent ingestion (retries never duplicate). */
    id: uuid("id").primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id),
    /**
     * Null when the event did not arrive through an ingest key.
     *
     * A usage-file import is done by a person signed into the dashboard, not by
     * a service holding a key. Fabricating a fake key just to satisfy the
     * constraint would leave junk on the customer's keys screen and lie about
     * where the data came from.
     */
    apiKeyId: uuid("api_key_id").references(() => apiKeys.id),
    ts: timestamp("ts", { withTimezone: true }).notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    operation: text("operation").notNull(),
    inputTokens: integer("input_tokens").notNull(),
    outputTokens: integer("output_tokens").notNull(),
    cachedTokens: integer("cached_tokens").notNull(),
    /**
     * Tokens written INTO the cache: a subset of input_tokens, disjoint from
     * cached_tokens, billed ABOVE the input rate. Defaulted rather than
     * backfilled, because the number was never received for older rows and
     * inventing one would be worse than admitting we do not have it.
     */
    cacheWriteTokens: integer("cache_write_tokens").notNull().default(0),
    /**
     * The same, at the ONE-HOUR lifetime, which Anthropic bills at 2x input
     * against 1.25x for the five-minute entry.
     *
     * On the event and NOT on the daily rollup, deliberately. Cost is computed
     * per event, at ingest, before anything is aggregated, so this is the last
     * place the distinction can still change a number. The rollup adds both
     * lifetimes into its single cache-write column, which is all the Simulator
     * needs to compare one model against another.
     */
    cacheWrite1hTokens: integer("cache_write_1h_tokens").notNull().default(0),
    reasoningTokens: integer("reasoning_tokens").notNull(),
    /** How the provider billed it: batch halves the rate, priority multiplies it. */
    tier: text("tier").notNull().default("standard"),
    latencyMs: integer("latency_ms"),
    status: text("status").notNull(),
    errorCode: text("error_code"),
    stream: boolean("stream"),
    /** Computed server-side from model_prices. 0 + priceUnknown when no price matched. */
    costUsd: numeric("cost_usd", { precision: 14, scale: 8 }).notNull(),
    /** Flags events awaiting a price row; a backfill recalculates them. */
    priceUnknown: boolean("price_unknown").notNull().default(false),
    /**
     * Failed backfill passes for this row. The backfill picks the least
     * attempted first, so events nobody can price never starve the ones
     * that just got a catalog entry.
     */
    priceAttempts: integer("price_attempts").notNull().default(0),
    /** Denormalized from tags for indexed filtering. */
    endUserId: text("end_user_id"),
    feature: text("feature"),
    tags: jsonb("tags").$type<EventTags>().notNull(),
  },
  (t) => [
    index("events_project_ts_idx").on(t.projectId, t.ts),
    index("events_project_user_idx").on(t.projectId, t.endUserId, t.ts),
    index("events_price_unknown_idx").on(t.priceUnknown, t.provider, t.model),
    index("events_price_backfill_idx").on(t.priceUnknown, t.priceAttempts, t.ts),
    /**
     * "Which call cost me the most?", the question the product promises to
     * answer and did not answer on any screen.
     *
     * Without this index the answer is a full scan plus a sort: on a project
     * with millions of events the screen locks up. With it Postgres walks the
     * index already in the right order and stops as soon as it has the N rows
     * asked for.
     *
     * Ascending on purpose: a btree can be walked in both directions, so a
     * single index serves both "most expensive first" and "cheapest first".
     */
    index("events_project_cost_idx").on(t.projectId, t.costUsd),
  ],
);

/** Daily rollup by business dimensions: what the dashboard reads. */
export const usageDaily = pgTable(
  "usage_daily",
  {
    projectId: uuid("project_id").notNull(),
    day: date("day").notNull(),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    /** Empty string = untagged (Postgres composite PKs reject NULL). */
    feature: text("feature").notNull().default(""),
    events: bigint("events", { mode: "number" }).notNull(),
    errors: bigint("errors", { mode: "number" }).notNull(),
    inputTokens: bigint("input_tokens", { mode: "number" }).notNull(),
    outputTokens: bigint("output_tokens", { mode: "number" }).notNull(),
    cachedTokens: bigint("cached_tokens", { mode: "number" }).notNull(),
    /**
     * Carried into the rollup and not just kept on the raw event, because the
     * SIMULATOR reads this table. Without it the real cost includes the
     * cache-write premium and every alternative it is compared against does
     * not, so the whole screen leans towards switching. Same defect as pricing
     * across two tokenizers, on the same screen.
     */
    cacheWriteTokens: bigint("cache_write_tokens", { mode: "number" }).notNull().default(0),
    costUsd: numeric("cost_usd", { precision: 16, scale: 8 }).notNull(),
    /**
     * How many of these events came in with no price (counted as $0).
     *
     * Without this column the aggregate total lies and leaves no trace: Costs
     * and Overview add up from here, and a model not yet in the catalog
     * contributes zero to the sum, not as an error but as a number smaller than
     * the truth. That is the worst possible defect in a cost product, because
     * it looks like a cheap month.
     *
     * The backfill decrements this as it reprices, so in normal operation it
     * returns to zero on its own. What stays stuck is the real case: a model no
     * public list prices, which the customer has to rate by hand.
     */
    unpricedEvents: bigint("unpriced_events", { mode: "number" }).notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.day, t.provider, t.model, t.feature] })],
);

/**
 * Billing plan per organization. No row = free. `plan` values come from
 * PLANS in @kostlens/shared; Stripe fields stay null until checkout exists.
 * Admin can override manually (pre-Stripe or courtesy upgrades).
 */
export const orgPlans = pgTable("org_plans", {
  organizationId: text("organization_id").primaryKey(),
  plan: text("plan").notNull().default("free"),
  status: text("status").notNull().default("active"),
  /**
   * Where this account came from, from the `?from=` on the link they clicked.
   *
   * The only attribution the product has, and the only one it wants: no pixel,
   * no third-party script, nothing that contradicts the privacy policy. It is
   * collected from someone who already chose to create an account, and it is
   * ours, not a vendor's.
   *
   * Written ONCE, on the first project, and never overwritten: someone who
   * later arrives through another link did not change where they came from.
   */
  source: text("source"),
  stripeCustomerId: text("stripe_customer_id"),
  stripeSubscriptionId: text("stripe_subscription_id"),
  /**
   * Set together when the plan drops to a LOWER tier. Retention keeps
   * honouring `previousPlan`'s window during the grace period, so a failed
   * card can never delete months of raw events on the next 5-minute run.
   * Both go back to null on any upgrade.
   */
  previousPlan: text("previous_plan"),
  downgradedAt: timestamp("downgraded_at", { withTimezone: true }),
  /**
   * When the "your grace period is ending" warning went out. It exists only so
   * the job does not resend the same email every 5 minutes. Goes back to null
   * along with previousPlan/downgradedAt on any upgrade, so a future drop in
   * plan warns again.
   */
  graceWarnedAt: timestamp("grace_warned_at", { withTimezone: true }),
  /**
   * `created` of the LAST Stripe event applied to this row.
   *
   * Stripe promises nothing about delivery order, and redelivers what failed
   * for up to 3 days. Our API being down during a deploy is enough: the plan
   * change fails, the cancellation that came after it goes through, and the
   * redelivered change arrives an hour later and RESURRECTS the paid plan of
   * someone who cancelled. Worse in the other direction: an old "cancelled"
   * redelivered drops a paying customer to free, and then retention starts
   * counting down to delete their data.
   *
   * Keeping Stripe's clock rather than ours is what lets us discard a stale
   * event: it is comparable between events, which is exactly what needs
   * comparing.
   */
  stripeEventAt: timestamp("stripe_event_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Layer 1: provider admin-key connections. The key is stored ENCRYPTED
 * (AES-256-GCM, master key from env) and is never returned by any API.
 */
export const providerConnections = pgTable(
  "provider_connections",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id),
    provider: text("provider").notNull(), // openai | anthropic | cursor | github
    encryptedKey: text("encrypted_key").notNull(),
    /**
     * The account the key reads, when the provider's API needs it in the URL
     * (GitHub: /organizations/{org}/...). Kept apart from `label` on purpose:
     * `label` is free text the customer renames at will, and a rename must
     * never break the import.
     */
    externalAccountId: text("external_account_id").notNull().default(""),
    label: text("label").notNull().default(""),
    status: text("status").notNull().default("active"),
    lastSyncedAt: timestamp("last_synced_at", { withTimezone: true }),
    /**
     * State of the LAST attempt, not of the last success.
     *
     * Without this a revoked key fails quietly every 12 hours: the dashboard
     * freezes on the date of the last success, the customer thinks their spend
     * stopped, and what finds out is the cancellation. `lastError` keeps the
     * reason (provider and HTTP status only, never the key) and `failureCount`
     * counts consecutive failures, to tell an hour of instability apart from a
     * dead credential.
     */
    lastError: text("last_error").notNull().default(""),
    failureCount: integer("failure_count").notNull().default(0),
    /**
     * The last ATTEMPT, successful or not, kept apart from `lastSyncedAt`,
     * which is the last success and is what the screen shows.
     *
     * Scheduling needs both dates separately: while only the success date
     * existed, a broken connection never aged and the 5-minute job retried it
     * 288 times a day against the provider's API, with a credential that had
     * already been refused.
     */
    lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("provider_connections_project_idx").on(t.projectId)],
);

/**
 * Aggregated usage pulled from provider admin APIs (day × model). Kept
 * separate from SDK events on purpose: this data has no feature/end-user
 * dimensions and would fake granularity if merged into the event stream.
 */
export const importedUsageDaily = pgTable(
  "imported_usage_daily",
  {
    connectionId: uuid("connection_id").notNull(),
    projectId: uuid("project_id").notNull(),
    day: date("day").notNull(),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    /**
     * Who spent it, when the source knows. Provider cost APIs report the
     * organization as a whole, but seat-based tools (Cursor, Copilot) report
     * per developer, which is the whole reason a team connects them.
     * Empty string = this source has no per-person split (Postgres composite
     * PKs reject NULL).
     */
    endUserId: text("end_user_id").notNull().default(""),
    inputTokens: bigint("input_tokens", { mode: "number" }).notNull(),
    outputTokens: bigint("output_tokens", { mode: "number" }).notNull(),
    cachedTokens: bigint("cached_tokens", { mode: "number" }).notNull(),
    /**
     * Carried into the rollup and not just kept on the raw event, because the
     * SIMULATOR reads this table. Without it the actual cost includes the
     * cache-write premium and every alternative it is compared against does
     * not, which biases the whole screen towards switching. Same defect as
     * pricing across tokenizers, on the same screen.
     */
    cacheWriteTokens: bigint("cache_write_tokens", { mode: "number" }).notNull().default(0),
    /**
     * From our catalog when the tokens are billed at rates we hold
     * (OpenAI/Anthropic direct). For resellers that charge their own margin
     * (Cursor, Copilot) it is the number THEY report, so pricing their usage
     * at the model vendor's rate would not be the invoice the customer pays.
     */
    costUsd: numeric("cost_usd", { precision: 16, scale: 8 }).notNull(),
    priceUnknown: boolean("price_unknown").notNull().default(false),
    /**
     * What the provider says it CHARGED for this day and model, when it
     * publishes that separately from the token counts.
     *
     * The one figure in the product that does not pass through our catalog.
     * `costUsd` above is OUR price for THEIR tokens, which is why the reconcile
     * screen has always been able to say "the gap here is token counts, never
     * rates": both sides multiply by the same table, so a wrong rate cancels
     * out and the screen reads zero while the invoice says otherwise.
     *
     * NULL is the normal state and means "this source does not tell us". Today
     * only the OpenAI connector fills it, from /v1/organization/costs. Reading
     * NULL as zero would invent a 100% discrepancy for every other provider, so
     * every reader has to check.
     *
     * Still not the invoice: a negotiated discount or an applied credit lands
     * on the bill and not here. Closer than what we had, and the screen has to
     * keep saying so.
     */
    billedUsd: numeric("billed_usd", { precision: 16, scale: 8 }),
  },
  (t) => [
    primaryKey({ columns: [t.connectionId, t.day, t.model, t.endUserId] }),
    /**
     * The primary key starts at the CONNECTION, because that is what makes a
     * row unique. Every read starts at the PROJECT: the Overview, all three
     * reconcile endpoints and the drift job ask "what did this project import
     * between these two days", and none of them can use a key whose first
     * column they are not filtering on. Without this index each of those is a
     * sequential scan of every tenant's imported history.
     */
    index("imported_usage_project_day_idx").on(t.projectId, t.day),
  ],
);

/** One optional monthly budget per project. */
export const budgets = pgTable("budgets", {
  projectId: uuid("project_id")
    .primaryKey()
    .references(() => projects.id),
  monthlyLimitUsd: numeric("monthly_limit_usd", { precision: 14, scale: 2 }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Alert history + dedupe ledger. The unique (project, dedupeKey) index is
 * what guarantees "one anomaly alert per day / one budget alert per month"
 * even if the job runs every 5 minutes.
 */
export const alerts = pgTable(
  "alerts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id),
    kind: text("kind").notNull(), // anomaly | budget_80 | budget_100
    dedupeKey: text("dedupe_key").notNull(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    sentAt: timestamp("sent_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("alerts_project_dedupe_idx").on(t.projectId, t.dedupeKey)],
);

/**
 * Deploy markers posted from CI/CD (ingest-key auth). Rendered as ▲ on the
 * Overview chart: "did that release change my spend?" answered visually.
 */
export const deploys = pgTable(
  "deploys",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id),
    ts: timestamp("ts", { withTimezone: true }).notNull().defaultNow(),
    sha: text("sha").notNull().default(""),
    label: text("label").notNull().default(""),
  },
  (t) => [index("deploys_project_ts_idx").on(t.projectId, t.ts)],
);

/**
 * Who changed what, inside the organization.
 *
 * This exists because the most expensive actions in this product are SILENT. A
 * negotiated rate saved wrong changes the cost the whole company reads, and
 * nothing on screen says anyone touched it. A revoked key brings down a
 * colleague's pipeline. A loosened budget switches off the alert that existed
 * precisely to warn them. None of these breaks anything at the time: they just
 * make the number different, and the question "who did this?" arrives weeks
 * later.
 *
 * IT RECORDS FOR EVERY ACCOUNT, and it is the reading that splits by plan. A
 * log that starts on the day the customer subscribes answers "I don't know"
 * about exactly the period they want to investigate. Same logic as the history
 * window: the data exists from the start, the plan decides how far back you can
 * see.
 *
 * NEVER stores a secret. `details` carries the label, old value and new value
 * of what changed; API keys and admin keys go in masked or do not go in.
 */
export const auditLog = pgTable(
  "audit_log",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id").notNull(),
    /** Null on organization actions (invite, plan), which belong to no project. */
    projectId: uuid("project_id"),
    /**
     * The email travels with the id, denormalized on purpose.
     *
     * The person who made the change can leave the company and have their
     * account deleted, and that is exactly the case where someone will want to
     * know what they did. A log that answers "user 4f2a-..." answers nothing.
     */
    actorUserId: text("actor_user_id"),
    actorEmail: text("actor_email").notNull(),
    action: text("action").notNull(),
    /** Readable name of the target, stored now because it may cease to exist. */
    target: text("target").notNull().default(""),
    details: jsonb("details").$type<Record<string, unknown>>(),
    ts: timestamp("ts", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("audit_log_org_ts_idx").on(t.organizationId, t.ts)],
);

/** Daily rollup per end user: powers cost-per-customer. */
export const userDaily = pgTable(
  "user_daily",
  {
    projectId: uuid("project_id").notNull(),
    day: date("day").notNull(),
    endUserId: text("end_user_id").notNull(),
    events: bigint("events", { mode: "number" }).notNull(),
    costUsd: numeric("cost_usd", { precision: 16, scale: 8 }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.day, t.endUserId] })],
);

/**
 * Price changes large enough that we refuse to trust them on sight.
 *
 * The catalog sources are community files: a bad commit and a real
 * repricing look identical the day they land. What tells them apart is
 * time: a mistake gets reverted upstream within a day or two, a real
 * change is still there next week. So a big move waits here, and the
 * daily job applies it once the same rate has held for long enough.
 *
 * `firstSeenAt` resets whenever the proposed rate changes, so a source
 * flapping between two numbers never ages into an approval.
 */
/**
 * OTLP metric names that arrived and we did NOT recognise.
 *
 * This is the only early signal that a vendor renamed their token metric. When
 * that happens the customer's dashboard stops counting that spend and NOTHING
 * breaks: no error, no 500, the number just ends up smaller than the truth.
 * Without this table the warning existed only as a console.warn on the server,
 * meaning it was seen only by someone already looking for it.
 *
 * No project_id, on purpose: the interesting fact is "the name changed", which
 * is global and true for every customer. Recording who it came from would turn
 * telemetry about the VENDOR into customer data, with an FK and a purge to
 * maintain, and would not answer any question better.
 *
 * `alertedAt` is what prevents spam: the warning goes out ONCE per name. An
 * exporter repeating the same unknown metric every minute must not become an
 * email every minute, or the next real warning gets ignored along with it.
 */
export const unknownMetrics = pgTable("unknown_metrics", {
  name: text("name").primaryKey(),
  firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull().defaultNow(),
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
  /** How many batches carried this name. Separates curiosity from a real problem. */
  hits: integer("hits").notNull().default(1),
  /** Null = not warned yet. Filled in only AFTER the send succeeds. */
  alertedAt: timestamp("alerted_at", { withTimezone: true }),
});

/**
 * Flat subscriptions declared for a project: seats that cost the same whatever
 * anyone does with them.
 *
 * THE PROBLEM THIS EXISTS FOR. KostLens prices every call at the provider's
 * published per-token rate, which is correct for anyone paying per token and
 * wrong for anyone on a flat plan. The OpenTelemetry door recommended for
 * Claude Code is used by both, and the events are byte-for-byte identical: the
 * tokens are real, the money is not. An account on a $200 Max plan was shown a
 * "projected invoice" of $716, a number nobody will ever be charged.
 *
 * The product cannot work this out on its own. Only the customer knows how
 * their seats are billed, so they declare it, and the dashboard then shows both
 * figures instead of silently presenting one as the other.
 *
 * WHY ON THE PROJECT AND NOT PER API KEY. The key would be more precise, since
 * every event records the key it arrived on. But `usage_daily`, which is what
 * survives once raw events age out, is keyed by (project, day, provider, model,
 * feature) and adding the key to that grain would multiply the rows that exist
 * precisely to stop growing. A project is also the unit people already use to
 * separate one source from another, which is what the docs tell them to do.
 *
 * `seats` and a per-seat price rather than one total, because the ratio between
 * what the seats cost and what they produced is the whole point: five seats
 * generating the usage of two is an idle-seat finding, and it is invisible in a
 * single number.
 */
export const subscriptions = pgTable("subscriptions", {
  id: uuid("id").primaryKey().defaultRandom(),
  projectId: uuid("project_id")
    .notNull()
    .references(() => projects.id, { onDelete: "cascade" }),
  /** What the customer calls it: "Claude Max", "Cursor Pro", "Copilot Business". */
  label: text("label").notNull(),
  seats: integer("seats").notNull().default(1),
  /** USD per seat per month, as charged. Not a rate, a subscription price. */
  monthlyUsdPerSeat: numeric("monthly_usd_per_seat", { precision: 12, scale: 2 }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * One row per background job: did it last succeed, and when.
 *
 * Every periodic job already reported itself to stdout, and stdout on a server
 * is a place nobody looks. That made a whole class of failure silent, and the
 * worst member of it is the price sync: if it stops, no screen goes blank and
 * no request errors. The catalog simply stops learning about new models and new
 * prices, and every cost in the product drifts away from the truth at a rate
 * nobody can see. A product whose one promise is "the number is right" cannot
 * find that out from a customer.
 *
 * The grain is the JOB, not the run. A history of runs would be a table that
 * grows forever to answer a question nobody asks; what an operator needs is
 * "what is broken right now", which is one row per name, overwritten.
 *
 * `consecutiveFailures` is here and a boolean is not, because a job that fails
 * once an hour and recovers is noise, and one that has failed forty times in a
 * row is an outage. Reset to zero on success, which is what makes the count
 * mean "still broken" rather than "has ever broken".
 */
export const jobRuns = pgTable("job_runs", {
  name: text("name").primaryKey(),
  lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
  lastFailureAt: timestamp("last_failure_at", { withTimezone: true }),
  /** The message from the last failure, kept after recovery as the trail. */
  lastError: text("last_error"),
  consecutiveFailures: integer("consecutive_failures").notNull().default(0),
});

export const pendingPriceChanges = pgTable(
  "pending_price_changes",
  {
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    inputPerMTok: numeric("input_per_mtok", { precision: 12, scale: 6 }).notNull(),
    outputPerMTok: numeric("output_per_mtok", { precision: 12, scale: 6 }).notNull(),
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.provider, t.model] })],
);

/**
 * A month somebody signed off on, and the numbers as they read that day.
 *
 * This exists because two features of this product pull in opposite
 * directions, and both are right. Past events are repriced retroactively when
 * the catalog corrects a rate, so history gets more accurate instead of going
 * stale; that is a promise on the docs page. And finance closes a month once,
 * books the number, and needs it to stop moving.
 *
 * Without a record, the second one loses silently: August reads $4,210 on the
 * third, someone approves it, and on the twentieth a price correction makes it
 * $4,350 with nobody told. The books and the dashboard now disagree, and a year
 * later nobody can say why.
 *
 * WHAT THIS DOES NOT DO: freeze anything. The backfill still reprices, the
 * catalog still corrects itself, and today's figure keeps moving. Freezing
 * would hide the one fact that matters. What is stored is what was true at
 * sign-off, so the screen can say "closed at $4,210, now reads $4,350, moved
 * $140 after you closed it" and the person knows exactly what to adjust.
 *
 * Per provider and not per project total: the invoice being reconciled against
 * is one provider's, and closing "the month" as a single number would hide a
 * gap that opened on one of them.
 */
export const monthCloses = pgTable(
  "month_closes",
  {
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    /** YYYY-MM. A month, never a day: this is an accounting period. */
    month: text("month").notNull(),
    provider: text("provider").notNull(),
    /** The three figures exactly as the screen showed them at sign-off. */
    trackedUsd: numeric("tracked_usd", { precision: 16, scale: 8 }).notNull(),
    reportedUsd: numeric("reported_usd", { precision: 16, scale: 8 }).notNull(),
    deltaUsd: numeric("delta_usd", { precision: 16, scale: 8 }).notNull(),
    closedAt: timestamp("closed_at", { withTimezone: true }).notNull().defaultNow(),
    /**
     * Who signed it off, by email, copied at the time rather than joined later.
     * The person can leave the organization; the sign-off still has to say who
     * made it, which is the whole point of a sign-off.
     */
    closedBy: text("closed_by").notNull(),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.month, t.provider] })],
);
