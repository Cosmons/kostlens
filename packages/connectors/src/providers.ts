/**
 * Admin-API readers (Camada 1). Response shapes follow the providers' docs
 * as of 2026-07; the priceUnknown/tolerant-parsing design absorbs drift,
 * and final validation happens on the first sync with a real admin key.
 *
 * Both return the same normalized rows: day × model token totals.
 */

export interface ImportedUsageRow {
  day: string; // YYYY-MM-DD
  model: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  /**
   * Tokens written INTO the cache, when the source separates them. Subset of
   * inputTokens, disjoint from cachedTokens, and billed ABOVE the input rate.
   * Sources that do not report it leave it at zero, which prices them exactly
   * as before rather than guessing.
   */
  cacheWriteTokens?: number;
  /**
   * Who spent it, when the source reports it. Provider cost APIs answer for
   * the organization as a whole and leave this unset; seat tools (Cursor,
   * Copilot) break it down per developer, which is the reason a team wires
   * them up at all.
   */
  endUserId?: string;
  /**
   * What the source says it charged, in USD. Set only by resellers that add
   * their own margin: pricing Cursor's usage at Anthropic's rate would be a
   * number the customer never sees on an invoice. Unset means "price it from
   * our catalog", which is right for OpenAI/Anthropic direct.
   */
  costUsd?: number;
}

interface OpenAIUsagePage {
  data?: {
    start_time?: number;
    results?: {
      model?: string | null;
      input_tokens?: number;
      output_tokens?: number;
      input_cached_tokens?: number;
    }[];
  }[];
  has_more?: boolean;
  next_page?: string | null;
}

/** OpenAI: GET /v1/organization/usage/completions (admin key, daily buckets). */
export async function fetchOpenAIUsage(
  fetchFn: typeof fetch,
  adminKey: string,
  startTime: Date,
): Promise<ImportedUsageRow[]> {
  const rows: ImportedUsageRow[] = [];
  let page: string | null = null;

  do {
    const url = new URL("https://api.openai.com/v1/organization/usage/completions");
    url.searchParams.set("start_time", String(Math.floor(startTime.getTime() / 1000)));
    url.searchParams.set("bucket_width", "1d");
    url.searchParams.set("group_by", "model");
    if (page) url.searchParams.set("page", page);

    const res = await fetchFn(url.toString(), {
      headers: { authorization: `Bearer ${adminKey}` },
    });
    if (!res.ok) throw new Error(`OpenAI usage API: HTTP ${res.status}`);
    const body = (await res.json()) as OpenAIUsagePage;

    for (const bucket of body.data ?? []) {
      const day = new Date((bucket.start_time ?? 0) * 1000).toISOString().slice(0, 10);
      for (const result of bucket.results ?? []) {
        rows.push({
          day,
          model: result.model ?? "unknown",
          inputTokens: result.input_tokens ?? 0,
          outputTokens: result.output_tokens ?? 0,
          cachedTokens: result.input_cached_tokens ?? 0,
        });
      }
    }
    page = body.has_more ? (body.next_page ?? null) : null;
  } while (page);

  return rows;
}

/**
 * What the provider says it CHARGED, per day and per model, in dollars.
 *
 * Different in kind from everything else in this file. Every other fetcher
 * returns token counts that we then price with our own catalog, which means our
 * number and the provider's number can never disagree about a RATE: both sides
 * multiply by the same table, so a wrong rate cancels out and the reconcile
 * screen reads zero while the invoice says otherwise.
 *
 * This is the only figure in the product that does not pass through our
 * catalog, which is exactly why it is worth fetching.
 */
export interface BilledCostRow {
  /** YYYY-MM-DD, UTC, matching ImportedUsageRow.day. */
  day: string;
  /** The provider's own model id, or "unknown" when it does not say. */
  model: string;
  billedUsd: number;
}

interface OpenAICostsPage {
  data?: {
    start_time?: number;
    results?: {
      /**
       * A STRING, and the published OpenAPI spec says `type: number`.
       *
       * Measured against the live API on 07/08/2026: values arrive as
       * "0.0003903000000000000000000000000", and an empty bucket as "0E-6176".
       * Typing this as a number the way the spec describes it would have made
       * `total += amount.value` concatenate strings instead of adding them, and
       * the screen would report money that is not money. Number() handles both
       * spellings, including the exponent.
       */
      amount?: { value?: string | number; currency?: string };
      /**
       * "gpt-4o-mini-2024-07-18, input" when grouped by line_item: the model
       * and the token bucket, comma separated. Undocumented in the spec, read
       * off a real response. The model is everything before the last comma,
       * because model ids are allowed to contain one and the suffix is not.
       */
      line_item?: string | null;
    }[];
  }[];
  has_more?: boolean;
  next_page?: string | null;
}

/**
 * OpenAI: GET /v1/organization/costs, grouped by line item.
 *
 * Daily buckets, same as the usage endpoint, so the two line up by day without
 * any interpolation. Grouping by line_item is what makes it per MODEL: without
 * it the response is one number for the whole organization, which can tell you
 * that something is off but never which model.
 */
export async function fetchOpenAIBilledCosts(
  fetchFn: typeof fetch,
  adminKey: string,
  startTime: Date,
): Promise<BilledCostRow[]> {
  const byKey = new Map<string, BilledCostRow>();
  let page: string | null = null;

  do {
    const url = new URL("https://api.openai.com/v1/organization/costs");
    url.searchParams.set("start_time", String(Math.floor(startTime.getTime() / 1000)));
    url.searchParams.set("bucket_width", "1d");
    url.searchParams.set("group_by", "line_item");
    // The default is 7 buckets and the endpoint counts them in DAYS, so a
    // 30-day window silently returns the last week without saying so.
    url.searchParams.set("limit", "180");
    if (page) url.searchParams.set("page", page);

    const res = await fetchFn(url.toString(), {
      headers: { authorization: `Bearer ${adminKey}` },
    });
    if (!res.ok) throw new Error(`OpenAI costs API: HTTP ${res.status}`);
    const body = (await res.json()) as OpenAICostsPage;

    for (const bucket of body.data ?? []) {
      const day = new Date((bucket.start_time ?? 0) * 1000).toISOString().slice(0, 10);
      for (const result of bucket.results ?? []) {
        const amount = Number(result.amount?.value);
        if (!Number.isFinite(amount)) continue;
        const model = modelFromLineItem(result.line_item);
        // The buckets (input, output, cached input) are separate rows for the
        // same model and day, so they add up rather than overwrite.
        const key = `${day}|${model}`;
        const existing = byKey.get(key);
        if (existing) existing.billedUsd += amount;
        else byKey.set(key, { day, model, billedUsd: amount });
      }
    }
    page = body.has_more ? (body.next_page ?? null) : null;
  } while (page);

  return [...byKey.values()];
}

/**
 * "gpt-4o-mini-2024-07-18, input" -> "gpt-4o-mini-2024-07-18".
 *
 * Splits on the LAST comma, not the first: the suffix is a fixed short label
 * and the model id is whatever came before it. Anything with no comma is kept
 * whole, because a future line item might not carry a bucket at all.
 */
function modelFromLineItem(lineItem: string | null | undefined): string {
  if (!lineItem) return "unknown";
  const comma = lineItem.lastIndexOf(",");
  return comma > 0 ? lineItem.slice(0, comma).trim() : lineItem.trim();
}

interface AnthropicUsagePage {
  data?: {
    starting_at?: string;
    results?: {
      model?: string | null;
      uncached_input_tokens?: number;
      cache_read_input_tokens?: number;
      /**
       * Cache WRITES, and the shape here is the whole reason this interface has
       * a comment.
       *
       * Checked against Anthropic's published response on 06/08/2026: this is
       * an OBJECT split by entry lifetime, not a number. We were reading a flat
       * `cache_creation_input_tokens`, which the endpoint does not return, so
       * every cache write came back `undefined` and was counted as zero.
       *
       * Zero is the expensive answer. Cache writes are billed ABOVE the input
       * rate, and they are a disjoint subset of input, so dropping them
       * understated the bill of anybody using prompt caching, which on Claude
       * is close to everybody. It is the same defect that was fixed once
       * already by carrying creation separately instead of folding it into
       * plain input, reappearing through a renamed field.
       *
       * The flat field stays declared below and is still read as a fallback:
       * costing nothing, and an older deployment that still sends it keeps
       * working instead of silently reporting zero.
       */
      cache_creation?: {
        ephemeral_1h_input_tokens?: number;
        ephemeral_5m_input_tokens?: number;
      } | null;
      cache_creation_input_tokens?: number;
      output_tokens?: number;
    }[];
  }[];
  has_more?: boolean;
  next_page?: string | null;
}

/** Anthropic: GET /v1/organizations/usage_report/messages (admin key, daily). */
export async function fetchAnthropicUsage(
  fetchFn: typeof fetch,
  adminKey: string,
  startTime: Date,
): Promise<ImportedUsageRow[]> {
  const rows: ImportedUsageRow[] = [];
  let page: string | null = null;

  do {
    const url = new URL("https://api.anthropic.com/v1/organizations/usage_report/messages");
    url.searchParams.set("starting_at", startTime.toISOString());
    url.searchParams.set("bucket_width", "1d");
    url.searchParams.append("group_by[]", "model");
    if (page) url.searchParams.set("page", page);

    const res = await fetchFn(url.toString(), {
      headers: { "x-api-key": adminKey, "anthropic-version": "2023-06-01" },
    });
    if (!res.ok) throw new Error(`Anthropic usage API: HTTP ${res.status}`);
    const body = (await res.json()) as AnthropicUsagePage;

    for (const bucket of body.data ?? []) {
      const day = (bucket.starting_at ?? "").slice(0, 10);
      for (const result of bucket.results ?? []) {
        const cacheRead = result.cache_read_input_tokens ?? 0;
        // The two lifetimes are summed rather than kept apart because the row
        // this builds carries ONE cache-write figure, the same as an SDK event
        // does. The 1h entry does cost more than the 5m one, so this is a small
        // understatement for whoever uses the long cache; separating it means a
        // new column on imported_usage_daily, and is only worth doing when a
        // customer's mix actually leans that way.
        const cacheCreation =
          (result.cache_creation?.ephemeral_1h_input_tokens ?? 0) +
          (result.cache_creation?.ephemeral_5m_input_tokens ?? 0) ||
          (result.cache_creation_input_tokens ?? 0);
        rows.push({
          day,
          model: result.model ?? "unknown",
          // Same convention as the SDK wrapper: input = all three buckets.
          inputTokens: (result.uncached_input_tokens ?? 0) + cacheRead + cacheCreation,
          outputTokens: result.output_tokens ?? 0,
          cachedTokens: cacheRead,
          // Anthropic reports creation separately and we used to drop it into
          // plain input, billing a 1.25x token at 1x. Carrying it through is
          // the difference between a right and a wrong invoice for anyone
          // using prompt caching, which on Claude is nearly everyone.
          cacheWriteTokens: cacheCreation,
        });
      }
    }
    page = body.has_more ? (body.next_page ?? null) : null;
  } while (page);

  return rows;
}

interface CursorUsageEvent {
  timestamp?: string | number;
  userEmail?: string | null;
  model?: string | null;
  tokenUsage?: {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    /**
     * Read from Cursor's published response on 06/08/2026, alongside the three
     * above. It was being ignored, so every Cursor import reported zero cache
     * writes.
     *
     * It costs no money here (cost comes from chargedCents, see below), but the
     * SIMULATOR reads this column: without it, Cursor usage is compared against
     * alternatives priced without the cache-write premium, which tilts the
     * whole screen towards switching. Same defect the rollup schema warns about.
     */
    cacheWriteTokens?: number;
    totalCents?: number;
  } | null;
  /** Total the team is charged, Cursor's own token rate included. */
  chargedCents?: number;
}

interface CursorUsagePage {
  usageEvents?: CursorUsageEvent[];
  data?: CursorUsageEvent[];
  events?: CursorUsageEvent[];
}

const CURSOR_PAGE_SIZE = 500;

/**
 * Cursor: POST /teams/filtered-usage-events (Admin API key, Basic auth).
 *
 * Per-event rows carrying the developer's e-mail, the model and the tokens -
 * the per-person split a seat tool exists to give. Cost comes from
 * `chargedCents`, which already includes Cursor's own token rate: that is the
 * invoice the team pays, and repricing those tokens at the model vendor's
 * rate would answer a question nobody asked.
 *
 * Requires an Enterprise plan and Team Admin rights; anything else answers
 * 401/403, which syncConnection surfaces instead of silently importing zero.
 */
export async function fetchCursorUsage(
  fetchFn: typeof fetch,
  adminKey: string,
  startTime: Date,
  now: Date = new Date(),
): Promise<ImportedUsageRow[]> {
  // Admin API keys authenticate as the Basic-auth USER with an empty password.
  const authorization = `Basic ${Buffer.from(`${adminKey}:`, "utf8").toString("base64")}`;
  const merged = new Map<string, ImportedUsageRow>();

  for (let page = 1; page <= 200; page += 1) {
    const res = await fetchFn("https://api.cursor.com/teams/filtered-usage-events", {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify({
        startDate: startTime.getTime(),
        endDate: now.getTime(),
        page,
        pageSize: CURSOR_PAGE_SIZE,
      }),
    });
    if (!res.ok) throw new Error(`Cursor admin API: HTTP ${res.status}`);

    const body = (await res.json()) as CursorUsagePage;
    const rows = body.usageEvents ?? body.data ?? body.events ?? [];
    if (rows.length === 0) break;

    for (const event of rows) {
      const ms = Number(event.timestamp ?? 0);
      if (!Number.isFinite(ms) || ms <= 0) continue;
      const day = new Date(ms).toISOString().slice(0, 10);
      const model = event.model ?? "unknown";
      const endUserId = event.userEmail ?? "";

      // One row per day x model x person; a team can fire thousands of calls
      // a day and the table is a daily rollup, not an event log.
      const key = `${day}|${model}|${endUserId}`;
      const row = merged.get(key) ?? {
        day,
        model,
        endUserId,
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
      };
      row.inputTokens += event.tokenUsage?.inputTokens ?? 0;
      row.outputTokens += event.tokenUsage?.outputTokens ?? 0;
      row.cachedTokens += event.tokenUsage?.cacheReadTokens ?? 0;
      /**
       * Carried through, and NOT also added to inputTokens, which is where this
       * differs from the Anthropic reader above.
       *
       * Anthropic's docs name its field `uncached_input_tokens`, so summing the
       * three buckets is the only way to get a total. Cursor calls its field
       * plain `inputTokens` and does not say whether the cache buckets are
       * already inside it. Adding would double count if they are, and the
       * numbers here drive display and the Simulator rather than the invoice,
       * which comes from chargedCents. Between understating slightly and
       * inventing tokens that were never spent, the first is the honest error.
       *
       * Settle it against a real Cursor team's data, not by reasoning.
       */
      row.cacheWriteTokens = (row.cacheWriteTokens ?? 0) + (event.tokenUsage?.cacheWriteTokens ?? 0);
      // chargedCents first: it is what the team is billed. totalCents (model
      // cost before Cursor's fee) is the fallback when the field is absent.
      row.costUsd =
        (row.costUsd ?? 0) + (event.chargedCents ?? event.tokenUsage?.totalCents ?? 0) / 100;
      merged.set(key, row);
    }

    if (rows.length < CURSOR_PAGE_SIZE) break;
  }

  return [...merged.values()];
}

interface GitHubUsageItem {
  product?: string | null;
  sku?: string | null;
  model?: string | null;
  unitType?: string | null;
  netQuantity?: number;
  netAmount?: number;
  grossAmount?: number;
}

interface GitHubUsagePage {
  usageItems?: GitHubUsageItem[];
}

/** A month of days is the most we will walk in one sync. */
const GITHUB_MAX_DAYS = 45;

/**
 * GitHub Copilot: GET /organizations/{org}/settings/billing/ai_credit/usage.
 *
 * Copilot moved to token-based billing in June 2026, so this is REAL variable
 * spend, not a notional seat value: the same pain the product was built for.
 *
 * Two shapes of this API drive the implementation:
 *   - the day lives in the QUERY, not in the response, so a daily series
 *     means one request per day (cheap: this runs twice a day at most);
 *   - `user` is a filter, not a field. Per-person would mean listing members
 *     and querying each one, so v1 imports at the org level (endUserId "")
 *     and the schema already carries the column for when we do.
 *
 * Cost is `netAmount`: dollars GitHub actually charges, after discounts.
 * Credits are not tokens, so token counts stay 0 rather than inventing a
 * conversion; the number the customer is asking about here is the invoice.
 */
export async function fetchGitHubCopilotUsage(
  fetchFn: typeof fetch,
  adminKey: string,
  org: string,
  startTime: Date,
  now: Date = new Date(),
): Promise<ImportedUsageRow[]> {
  if (!org) throw new Error("GitHub connection is missing the organization");

  const merged = new Map<string, ImportedUsageRow>();
  const day = new Date(
    Date.UTC(startTime.getUTCFullYear(), startTime.getUTCMonth(), startTime.getUTCDate()),
  );
  const end = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());

  for (let i = 0; i < GITHUB_MAX_DAYS && day.getTime() <= end; i += 1) {
    const iso = day.toISOString().slice(0, 10);
    const url = new URL(
      `https://api.github.com/organizations/${encodeURIComponent(org)}/settings/billing/ai_credit/usage`,
    );
    url.searchParams.set("year", String(day.getUTCFullYear()));
    url.searchParams.set("month", String(day.getUTCMonth() + 1));
    url.searchParams.set("day", String(day.getUTCDate()));

    const res = await fetchFn(url.toString(), {
      headers: {
        authorization: `Bearer ${adminKey}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2026-03-10",
      },
    });
    // 404 on a day with no billing record is normal; anything else is a real
    // failure and must not be mistaken for "you spent nothing".
    if (res.status !== 404) {
      if (!res.ok) throw new Error(`GitHub billing API: HTTP ${res.status}`);
      const body = (await res.json()) as GitHubUsagePage;

      for (const item of body.usageItems ?? []) {
        const amount = item.netAmount ?? item.grossAmount ?? 0;
        if (!Number.isFinite(amount) || amount <= 0) continue;
        const model = item.model ?? item.sku ?? item.product ?? "copilot";

        const key = `${iso}|${model}`;
        const row = merged.get(key) ?? {
          day: iso,
          model,
          endUserId: "",
          inputTokens: 0,
          outputTokens: 0,
          cachedTokens: 0,
          costUsd: 0,
        };
        row.costUsd = (row.costUsd ?? 0) + amount;
        merged.set(key, row);
      }
    }

    day.setUTCDate(day.getUTCDate() + 1);
  }

  return [...merged.values()];
}

interface ClaudeCodeActor {
  type?: string;
  email_address?: string | null;
  api_key_name?: string | null;
}

interface ClaudeCodeRecord {
  date?: string;
  actor?: ClaudeCodeActor;
  customer_type?: string;
  model_breakdown?: {
    model?: string | null;
    tokens?: {
      input?: number;
      output?: number;
      cache_read?: number;
      cache_creation?: number;
    };
    estimated_cost?: { currency?: string; amount?: number };
  }[];
}

interface ClaudeCodePage {
  data?: ClaudeCodeRecord[];
  has_more?: boolean;
  next_page?: string | null;
}

/** Paginas por dia. Teto de sanidade: 1000 registros/pagina cobre org grande. */
const CLAUDE_CODE_PAGE_LIMIT = 1000;
const CLAUDE_CODE_MAX_PAGES = 50;

/**
 * Claude Code: GET /v1/organizations/usage_report/claude_code (Admin API).
 *
 * This exists alongside the OpenTelemetry path because it solves a different
 * problem. OTel needs an environment variable on every machine (or a commit in
 * the repository); this API is one key pasted once into the dashboard, and from
 * then on it sees the whole organization, including people who never configured
 * anything.
 *
 * Two shapes of the API drive the implementation:
 *   - `starting_at` returns a SINGLE DAY, so a daily series is one request per
 *     day (the same design as the Copilot connector);
 *   - pagination is by cursor WITHIN each day.
 *
 * CAREFUL WITH THE MONEY: `estimated_cost.amount` arrives in CENTS. Adding it up
 * without dividing by 100 would multiply the customer's bill by a hundred, the
 * worst possible mistake in a cost-control product.
 *
 * The cost is Anthropic's number, not our catalog's, by the same rule that
 * already applies to Cursor and Copilot: whoever charges is who knows how much
 * they charged. A known nuance: on a `subscription` account (Pro/Team) that
 * value is what it WOULD have cost at API rates, not the invoice, which is how
 * Anthropic presents it in their own console. It is still the right information
 * for deciding whether the subscription is worth it, and the dashboard shows
 * imported usage in a separate section, never added to SDK spend.
 */
export async function fetchClaudeCodeUsage(
  fetchFn: typeof fetch,
  adminKey: string,
  startTime: Date,
  now: Date = new Date(),
): Promise<ImportedUsageRow[]> {
  const merged = new Map<string, ImportedUsageRow>();

  const day = new Date(
    Date.UTC(startTime.getUTCFullYear(), startTime.getUTCMonth(), startTime.getUTCDate()),
  );
  const last = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());

  for (; day.getTime() <= last; day.setUTCDate(day.getUTCDate() + 1)) {
    const dayKey = day.toISOString().slice(0, 10);
    let page: string | null = null;

    for (let n = 0; n < CLAUDE_CODE_MAX_PAGES; n += 1) {
      const url = new URL("https://api.anthropic.com/v1/organizations/usage_report/claude_code");
      url.searchParams.set("starting_at", dayKey);
      url.searchParams.set("limit", String(CLAUDE_CODE_PAGE_LIMIT));
      if (page) url.searchParams.set("page", page);

      const res = await fetchFn(url.toString(), {
        headers: { "x-api-key": adminKey, "anthropic-version": "2023-06-01" },
      });
      if (!res.ok) throw new Error(`Claude Code analytics API: HTTP ${res.status}`);
      const body = (await res.json()) as ClaudeCodePage;

      for (const record of body.data ?? []) {
        // Who spent it. OAuth returns an email; an API key returns its name.
        // Empty when the source does not say, the same contract as the others.
        const actor = record.actor ?? {};
        const endUserId = actor.email_address ?? actor.api_key_name ?? "";

        for (const entry of record.model_breakdown ?? []) {
          const model = entry.model ?? "unknown";
          const tokens = entry.tokens ?? {};
          const cacheRead = tokens.cache_read ?? 0;
          const cacheCreation = tokens.cache_creation ?? 0;
          const cents = entry.estimated_cost?.amount;

          // One row per (day, model, person): the same combination can come
          // back on different pages, so add instead of overwriting.
          const key = `${dayKey}|${model}|${endUserId}`;
          const row = merged.get(key) ?? {
            day: dayKey,
            model,
            endUserId,
            inputTokens: 0,
            outputTokens: 0,
            cachedTokens: 0,
            costUsd: 0,
          };
          // Same convention as the rest of the product: input sums all three buckets.
          row.inputTokens += (tokens.input ?? 0) + cacheRead + cacheCreation;
          row.outputTokens += tokens.output ?? 0;
          row.cachedTokens += cacheRead;
          // Cents to dollars. See the warning at the top of this function.
          if (Number.isFinite(cents)) row.costUsd = (row.costUsd ?? 0) + Number(cents) / 100;
          merged.set(key, row);
        }
      }

      page = body.has_more ? (body.next_page ?? null) : null;
      if (!page) break;
    }
  }

  return [...merged.values()];
}
