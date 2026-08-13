import { eq, sql } from "drizzle-orm";
import {
  findPriceAt,
  importedUsageDaily,
  providerConnections,
  type Db,
} from "@kostlens/db";
import { calculateCostUsd } from "@kostlens/shared";
import { decryptSecret } from "./crypto.js";
import { timeoutFetch, TOTAL_TIMEOUT_MS } from "./timeout-fetch.js";
import {
  fetchAnthropicUsage,
  fetchClaudeCodeUsage,
  fetchCursorUsage,
  fetchGitHubCopilotUsage,
  fetchOpenAIBilledCosts,
  fetchOpenAIUsage,
  type ImportedUsageRow,
} from "./providers.js";

export interface SyncOptions {
  masterKey: string;
  fetchFn?: typeof fetch;
  /** How far back to (re)pull. Default 30 days, since reruns are idempotent upserts. */
  days?: number;
  now?: Date;
}

export interface SyncResult {
  rows: number;
  priceUnknown: number;
  /**
   * True when the provider publishes a cost report and we could not read it.
   *
   * Distinct from "this provider has none", which is the ordinary case and
   * reports false. The point of the distinction is a key created without the
   * cost scope: the billed column would stay empty forever, looking exactly
   * like a provider that never had one.
   */
  billedUnavailable: boolean;
}

/**
 * Consecutive failures before a connection counts as broken.
 *
 * One says nothing: the provider's API blinks, a rate limit trips, the network
 * drops. Two in a row is a dead credential or a changed contract, something
 * only a person can fix.
 */
export const BROKEN_AFTER = 2;

/**
 * Writes down how a sync went, for EVERY caller.
 *
 * This used to live only inside the scheduled job, and the consequence showed
 * up the first time a key was revoked on purpose, on 05/08/2026: the button in
 * Settings ran the sync, got a clean 401, showed the reason in red at the top
 * of the page, and left the row saying `active`, `failure_count 0`, no error.
 * Reload the page and the connection looked healthy while it was dead.
 *
 * The rule the two callers now share: whoever runs a sync records what happened
 * to it. A screen that reads "fine" for a connection that is not is the same
 * failure as a cost that reads $0.00 for money that was spent.
 */
export async function recordSyncOutcome(
  db: Db,
  connectionId: string,
  outcome: { error?: unknown },
): Promise<{ failureCount: number; justBroke: boolean }> {
  const [before] = await db
    .select({ failureCount: providerConnections.failureCount })
    .from(providerConnections)
    .where(eq(providerConnections.id, connectionId));
  const previous = before?.failureCount ?? 0;

  if (!outcome.error) {
    // Working again: clear the history so the next failure counts from the
    // start and the screen stops showing an error that no longer exists.
    if (previous > 0) {
      await db
        .update(providerConnections)
        .set({ failureCount: 0, lastError: "", status: "active" })
        .where(eq(providerConnections.id, connectionId));
    }
    return { failureCount: 0, justBroke: false };
  }

  // Only the provider and the HTTP status travel onwards: that is all the
  // connectors throw, and it never contains the key.
  const message = (
    outcome.error instanceof Error ? outcome.error.message : "sync failed"
  ).slice(0, 300);
  const count = previous + 1;
  await db
    .update(providerConnections)
    .set({
      failureCount: count,
      lastError: message,
      status: count >= BROKEN_AFTER ? "error" : "active",
    })
    .where(eq(providerConnections.id, connectionId));

  return { failureCount: count, justBroke: count === BROKEN_AFTER };
}

/**
 * Asks the provider whether this key works, BEFORE it is saved.
 *
 * Connecting used to check that the string was ten characters long. A wrong or
 * already-revoked key was accepted, sat in the list looking exactly like a
 * working one, and only failed on the first sync, inside a job whose error
 * nobody reads. The person walked away believing they had wired it up.
 *
 * That argument is not new here: the same route rejects a GitHub connection
 * with no organization for exactly this reason, and says so in a comment. The
 * key itself was the one field the rule was never applied to.
 *
 * ONLY an authentication answer rejects. A timeout, a 500 or a rate limit says
 * something about the provider's afternoon, not about the credential, and
 * refusing to save a good key because someone else is having an outage is its
 * own kind of wrong. Those save, and the scheduled sync retries.
 *
 * The window is one day: this asks "does this key open the door", not "what is
 * in the room". Cursor and GitHub in particular charge a request per day.
 */
export async function verifyAdminKey(
  provider: string,
  adminKey: string,
  options: { fetchFn?: typeof fetch; externalAccountId?: string; now?: Date } = {},
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const now = options.now ?? new Date();
  const startTime = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const fetchFn = options.fetchFn ?? timeoutFetch();

  try {
    if (provider === "openai") await fetchOpenAIUsage(fetchFn, adminKey, startTime);
    else if (provider === "anthropic") await fetchAnthropicUsage(fetchFn, adminKey, startTime);
    else if (provider === "claude_code")
      await fetchClaudeCodeUsage(fetchFn, adminKey, startTime, now);
    else if (provider === "cursor") await fetchCursorUsage(fetchFn, adminKey, startTime, now);
    else if (provider === "github")
      await fetchGitHubCopilotUsage(fetchFn, adminKey, options.externalAccountId ?? "", startTime, now);
    return { ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (/HTTP (401|403)/.test(message)) {
      return {
        ok: false,
        reason:
          provider === "cursor"
            ? "The provider rejected this key. Cursor's usage API needs an Enterprise plan and Team Admin rights."
            : provider === "github"
              ? "GitHub rejected this token. It needs the admin:org scope, and the organization name has to match."
              : provider === "anthropic" || provider === "claude_code"
                ? // Checked on 05/08/2026 on a real account: the Free
                  // evaluation plan has no Admin keys entry in the console at
                  // all, so the person is not looking for a setting they
                  // mistyped, they are looking for one that is not there.
                  // Telling them to "check the key" sends them hunting forever.
                  "Anthropic rejected this key. Their Admin API needs a paid organization: on the Free evaluation plan the console has no Admin keys section to create one from. For Claude Code you can skip this entirely and point OpenTelemetry here instead, which needs no admin key."
                : "The provider rejected this key. Check that it is an admin or owner key and that it has not been revoked.",
      };
    }
    // Anything else is the provider's problem, not the key's. Save and retry.
    return { ok: true };
  }
}

/** Pulls provider usage for one connection and upserts day×model rows. */
export async function syncConnection(
  db: Db,
  connectionId: string,
  options: SyncOptions,
): Promise<SyncResult> {
  const [connection] = await db
    .select()
    .from(providerConnections)
    .where(eq(providerConnections.id, connectionId));
  if (!connection) throw new Error("connection not found");

  // With no deadline, a provider that accepts the connection and never answers
  // stalls the entire jobs pass, and with it everyone's budget alert.
  //
  // There are TWO deadlines because one is not enough: the GitHub connector
  // makes one request per day, up to 45 of them. With a per-call timeout only,
  // the worst case would still be 22 minutes holding up the rest. The overall
  // signal cuts the round short.
  const deadline = AbortSignal.timeout(TOTAL_TIMEOUT_MS);
  const withDeadline: typeof fetch = options.fetchFn
    ? options.fetchFn
    : (input, init) => timeoutFetch()(input, { ...init, signal: deadline });
  const fetchFn = withDeadline;
  const now = options.now ?? new Date();
  const startTime = new Date(
    now.getTime() - (options.days ?? 30) * 24 * 60 * 60 * 1000,
  );
  const adminKey = decryptSecret(connection.encryptedKey, options.masterKey);

  let usage: ImportedUsageRow[];
  /**
   * What the provider says it CHARGED, keyed by `day|model`, when it publishes
   * that at all. Empty for every source that only reports tokens.
   *
   * Fetched beside the usage rather than instead of it, because the two answer
   * different questions: the tokens are what we price, and this is what they
   * priced. A failure here must never lose the usage import, which is the part
   * the dashboard actually runs on, so it degrades to an empty map.
   */
  let billed = new Map<string, number>();
  /**
   * Set when the provider HAS a cost report and we could not read it.
   *
   * Reported rather than swallowed, because I swallowed it first and then spent
   * ten minutes unable to tell "this key cannot read costs" from "this
   * connection was not due yet". A key created without the cost scope would
   * have left the billed column permanently empty with nobody able to say why,
   * which is the exact failure this product exists to stop.
   */
  let billedUnavailable = false;
  if (connection.provider === "openai") {
    usage = await fetchOpenAIUsage(fetchFn, adminKey, startTime);
    try {
      const costs = await fetchOpenAIBilledCosts(fetchFn, adminKey, startTime);
      billed = new Map(costs.map((c) => [`${c.day}|${c.model}`, c.billedUsd]));
    } catch {
      // A key without the cost scope, or the endpoint being down, is not a
      // reason to drop the usage we already have in hand.
      billedUnavailable = true;
    }
  } else if (connection.provider === "anthropic") {
    usage = await fetchAnthropicUsage(fetchFn, adminKey, startTime);
  } else if (connection.provider === "claude_code") {
    // Kept apart from "anthropic" on purpose: the same admin key serves both,
    // but they are different reports. One is the organization's API spend, the
    // other is Claude Code per person. Merging them would count the same token
    // twice for anyone who uses both.
    usage = await fetchClaudeCodeUsage(fetchFn, adminKey, startTime, now);
  } else if (connection.provider === "cursor") {
    usage = await fetchCursorUsage(fetchFn, adminKey, startTime, now);
  } else if (connection.provider === "github") {
    usage = await fetchGitHubCopilotUsage(
      fetchFn,
      adminKey,
      connection.externalAccountId,
      startTime,
      now,
    );
  } else {
    throw new Error(`unsupported provider: ${connection.provider}`);
  }

  /**
   * The provider's own charge for this row, or null when it does not say.
   *
   * Null and not zero, deliberately. Zero would read as "they charged nothing"
   * on every provider that has no cost endpoint, which is a 100% discrepancy
   * invented out of a missing feature.
   *
   * A day and model the cost report does not mention also lands here as null.
   * That happens for real: the usage report and the cost report settle at
   * different speeds, so today's tokens can arrive hours before today's money.
   */
  const billedFor = (row: ImportedUsageRow): string | null => {
    const amount = billed.get(`${row.day}|${row.model}`);
    return amount === undefined ? null : amount.toFixed(8);
  };

  let priceUnknownCount = 0;
  for (const row of usage) {
    // A reseller tells us what it actually charged, margin included. Our
    // catalog only knows the model vendor's rate, which for Cursor/Copilot is
    // NOT the invoice the customer pays, so their number wins when present.
    let costUsd: number;
    let priced: boolean;
    if (row.costUsd !== undefined) {
      costUsd = row.costUsd;
      priced = true;
    } else {
      const rates = await findPriceAt(
        db,
        connection.provider,
        row.model,
        new Date(`${row.day}T00:00:00Z`),
        connection.projectId,
      );
      // Imported rows are DAILY aggregates, and a 300k-token day is not a
      // 300k-token call, so the long-context tier must never trigger here.
      //
      // `provider` is passed explicitly: the row carries a model and token
      // counts but no provider of its own, and without it the cache-write
      // multiplier would silently fall back to 1x for exactly the source that
      // reports cache writes most reliably.
      costUsd = rates
        ? calculateCostUsd(
            { ...row, provider: connection.provider },
            { ...rates, longContext: undefined },
          )
        : 0;
      priced = Boolean(rates);
    }
    if (!priced) priceUnknownCount += 1;

    await db
      .insert(importedUsageDaily)
      .values({
        connectionId: connection.id,
        projectId: connection.projectId,
        day: row.day,
        provider: connection.provider,
        model: row.model,
        // "" when the source reports the org as a whole; a real id when it
        // splits per developer (seat tools).
        endUserId: row.endUserId ?? "",
        inputTokens: row.inputTokens,
        outputTokens: row.outputTokens,
        cachedTokens: row.cachedTokens,
        cacheWriteTokens: row.cacheWriteTokens ?? 0,
        costUsd: costUsd.toFixed(8),
        priceUnknown: !priced,
        billedUsd: billedFor(row),
      })
      .onConflictDoUpdate({
        target: [
          importedUsageDaily.connectionId,
          importedUsageDaily.day,
          importedUsageDaily.model,
          importedUsageDaily.endUserId,
        ],
        set: {
          inputTokens: row.inputTokens,
          outputTokens: row.outputTokens,
          cachedTokens: row.cachedTokens,
          cacheWriteTokens: row.cacheWriteTokens ?? 0,
          costUsd: costUsd.toFixed(8),
          priceUnknown: !priced,
          projectId: connection.projectId,
          billedUsd: billedFor(row),
        },
      });
  }

  await db
    .update(providerConnections)
    .set({ lastSyncedAt: sql`now()` })
    .where(eq(providerConnections.id, connection.id));

  return { rows: usage.length, priceUnknown: priceUnknownCount, billedUnavailable };
}
