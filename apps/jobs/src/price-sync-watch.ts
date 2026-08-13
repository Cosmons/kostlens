import {
  applyPriceCandidate,
  diffCatalog,
  fetchPriceCandidates,
  IMPLAUSIBLE_PER_MTOK,
  type UnreadField,
} from "@kostlens/connectors";
import { and, eq, gt, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { modelPrices, pendingPriceChanges, type Db } from "@kostlens/db";
import type { Notifier } from "./notifier.js";

/**
 * Closes out an absurd public rate that is ALREADY in the catalog.
 *
 * The filter on the way in stops the next one; this function handles the ones
 * that got in before it existed: on 28 July 2026 there were 14, up to $135,000
 * per million tokens. Without this the guard would only freeze the damage: the
 * source stops offering the row, `diffCatalog` sees no difference at all, and the
 * wrong price stays in the database forever feeding `findPriceAt`.
 *
 * Closing out, not deleting: the row still holds for the period it was in force,
 * so a closed month does not rewrite itself. The model goes back to having no
 * price, which is the VISIBLE state: the screen warns and the customer enters the
 * rate they actually pay.
 */
async function expireImplausible(db: Db, now: Date): Promise<number> {
  const rows = await db
    .update(modelPrices)
    .set({ effectiveTo: now })
    .where(
      and(
        isNull(modelPrices.projectId),
        or(isNull(modelPrices.effectiveTo), gt(modelPrices.effectiveTo, now)),
        or(
          gt(sql`${modelPrices.inputPerMTok}::numeric`, sql`${IMPLAUSIBLE_PER_MTOK}`),
          gt(sql`${modelPrices.outputPerMTok}::numeric`, sql`${IMPLAUSIBLE_PER_MTOK}`),
        ),
      ),
    )
    .returning({ id: modelPrices.id });
  return rows.length;
}

/**
 * Closes rows left OVERLAPPING by the bug that used to create them.
 *
 * `applyPriceCandidate` closed the row where `effectiveTo IS NULL`, which is
 * not the same as the row in force: a seeded rate that ENDS on a future date is
 * neither, so the sync left it alone and inserted a second one beside it. Two
 * rows for one model on one day.
 *
 * Same reason `expireImplausible` above exists. Fixing the guard only stops the
 * next one: a model whose price never moves again is never passed to
 * `applyPriceCandidate` at all, so the duplicate would sit there forever.
 *
 * `findPriceAt` survives it by ordering on effectiveFrom, which is why it went
 * unnoticed for weeks. What did not survive it is anything that LISTS the
 * catalog rather than querying one rate, and /models/ does exactly that: it
 * rendered the provider twice, one line showing dashes where the other had
 * rates.
 *
 * The newest row wins and the older ones are closed, never deleted: the closed
 * row still describes the period it was in force, so a closed month does not
 * rewrite itself.
 */
async function closeOverlapping(db: Db, now: Date): Promise<number> {
  const rows = await db
    .select({
      id: modelPrices.id,
      provider: modelPrices.provider,
      model: modelPrices.model,
      effectiveFrom: modelPrices.effectiveFrom,
    })
    .from(modelPrices)
    .where(
      and(
        isNull(modelPrices.projectId),
        lte(modelPrices.effectiveFrom, now),
        or(isNull(modelPrices.effectiveTo), gt(modelPrices.effectiveTo, now)),
      ),
    );

  const newestByKey = new Map<string, { id: string; effectiveFrom: Date }>();
  for (const row of rows) {
    const key = `${row.provider}/${row.model}`;
    const best = newestByKey.get(key);
    if (!best || row.effectiveFrom > best.effectiveFrom) {
      newestByKey.set(key, { id: row.id, effectiveFrom: row.effectiveFrom });
    }
  }
  const losers = rows
    .filter((row) => newestByKey.get(`${row.provider}/${row.model}`)?.id !== row.id)
    .map((row) => row.id);
  if (losers.length === 0) return 0;

  await db
    .update(modelPrices)
    .set({ effectiveTo: now })
    .where(inArray(modelPrices.id, losers));
  return losers.length;
}

/**
 * Keeps the catalog current against the community price sources.
 *
 * Approval is not all-or-nothing, because the three cases carry very
 * different risk:
 *
 * - A model we have NO price for is billed at $0 today. Any published price
 *   beats zero and there is no existing bill to corrupt, so it is applied
 *   automatically. Making a human click for these was pure friction: the
 *   punishment for not clicking was silently undercounting a customer.
 *
 * - A CHANGED price rewrites what future calls cost. Routine drift (a
 *   provider trimming 10%) is applied automatically; a jump beyond
 *   `reviewAboveRatio` is held back, because at that size it is as likely
 *   to be a bad commit upstream as a real repricing, and a wrong number
 *   here lands straight on a customer's invoice. History is never touched
 *   either way, since old rows keep their own effective window.
 *
 * - AMBIGUOUS models (one surface publishing two rates for one key) are not
 *   applied at all. There is no click that would help: nobody can tell
 *   which of two numbers the source meant. The model stays unpriced and
 *   visibly flagged, and the customer sets the rate they actually pay.
 *   This used to catch 47 models; keeping the region in the key took it to
 *   4, and a documented surface preference took those to zero.
 *
 * Platform-scoped (no projectId), so it bypasses the alerts ledger; run it
 * on a DAILY cron, not the 5-minute one.
 */
export interface PriceSyncWatchResult {
  /** Which public lists answered this run, e.g. "litellm+openrouter". */
  source: string;
  /** New models applied automatically. */
  addedApplied: number;
  /** Existing models whose drift was small enough to apply. */
  changedApplied: number;
  /** Moves too large to trust yet, waiting out the settling period. */
  changedHeld: number;
  /** One surface publishing two rates for one name: left unpriced. */
  ambiguous: number;
  /** Rates too large to be a per-million-token price: dropped, not applied. */
  rejected: number;
  /** Catalog rows already carrying such a rate, closed out this run. */
  expired: number;
  /**
   * Duplicate rows in force for one model, closed so the newest wins.
   *
   * Should be zero every run after the first: the guard that created them is
   * fixed, and this only heals what it left behind.
   */
  overlapping: number;
  /**
   * Price fields the feed publishes that nothing here reads.
   *
   * Returned rather than only written into the e-mail body, because the e-mail
   * deliberately does not go out for this alone: it is a standing state, not a
   * transition, and a daily reminder of it is how somebody learns to filter the
   * sender. The finding still has to be reachable, so it comes back with the
   * result and lands in the service journal every run.
   */
  unread: UnreadField[];
}

export interface PriceSyncWatchOptions {
  fetchFn?: typeof fetch;
  /**
   * Relative move (on input or output) above which a change has to prove
   * itself first. 0.25 = 25%: routine provider trims pass immediately.
   */
  reviewAboveRatio?: number;
  /**
   * How long a large move must stay unchanged in the source before it is
   * applied. This is the whole point: nobody can tell a bad commit from a
   * real repricing by looking at it, but a bad commit does not survive the
   * week. Waiting turns a judgement call into arithmetic.
   */
  settleDays?: number;
  now?: Date;
}

/** Fractional change, guarding against a zero baseline. */
function moved(from: number, to: number): number {
  if (from <= 0) return to > 0 ? Infinity : 0;
  return Math.abs(to - from) / from;
}

export async function watchPriceSync(
  db: Db,
  notifier: Notifier,
  options: PriceSyncWatchOptions | typeof fetch = {},
): Promise<PriceSyncWatchResult> {
  // Kept callable as (db, notifier, fetchFn), the original signature.
  const opts: PriceSyncWatchOptions =
    typeof options === "function" ? { fetchFn: options } : options;
  const { fetchFn = fetch, reviewAboveRatio = 0.25, settleDays = 3, now = new Date() } = opts;

  const { source, candidates, ambiguous, rejected, unread } = await fetchPriceCandidates(fetchFn);
  // Before the diff: with the absurd row closed out, the model counts as
  // unpriced again, and the source's good candidate (if any) comes in as "added".
  const expired = await expireImplausible(db, now);
  // Before the diff, like the line above: a duplicate row in force makes
  // diffCatalog compare against whichever one it happens to resolve.
  const overlapping = await closeOverlapping(db, now);
  const diff = await diffCatalog(db, candidates, now);

  /**
   * Provider labels the catalog has never carried before.
   *
   * A brand-new provider needs nothing: normalizeProvider accepts any label it
   * does not recognise, so the models arrive priced under their own name. What
   * cannot be automatic is a provider RENAMING itself, which is the one that
   * hurts: the source starts publishing "zai" where it published "zhipu", and
   * without a line in PROVIDER_RENAME the same company quietly becomes two
   * providers, splitting one customer's spend across two rows on every screen.
   * That happened once and cost the whole GLM family.
   *
   * Deciding whether a new name IS a rename is a judgment nobody can derive:
   * "zai" and "zhipu" look no more alike than "groq" and "grok", which are two
   * different companies. So this does not guess. It reports, which turns a
   * failure that waits for somebody to notice into one that arrives by e-mail.
   */
  const catalogRows = await db
    .select({ provider: modelPrices.provider, model: modelPrices.model })
    .from(modelPrices)
    .where(isNull(modelPrices.projectId));

  const modelsByProvider = new Map<string, Set<string>>();
  for (const row of catalogRows) {
    const set = modelsByProvider.get(row.provider) ?? new Set<string>();
    set.add(row.model);
    modelsByProvider.set(row.provider, set);
  }
  const knownProviders = new Set(modelsByProvider.keys());

  /**
   * How many unseen labels still count as news rather than as a bulk load.
   *
   * A rename is ONE label. A vendor launching is one, maybe two. Dozens at
   * once means the catalog is being filled, not that the market moved.
   *
   * The first version of this only skipped a COMPLETELY empty catalog, and it
   * was wrong the first time it ran for real: `reset-data.sh` seeds 26 models
   * from the static file before the live sync, so the catalog was not empty,
   * it just held five providers. The next sync mailed 54 paragraphs, each one
   * saying a provider "needs nothing from you" - the exact report nobody opens,
   * built by the code that exists to stop reports nobody opens.
   */
  const BULK_LOAD_ABOVE = 3;

  const unseenProviders = [...new Set(candidates.map((c) => c.provider))]
    .filter((p) => !knownProviders.has(p))
    .sort();

  /**
   * Which known provider a new label is probably the new name OF.
   *
   * Comparing the LABELS is hopeless, and it is what made this look
   * underivable at first: "zai" and "zhipu" resemble each other no more than
   * "groq" and "grok", which are two different companies.
   *
   * The MODELS decide it instead. When Z.ai renamed itself, the source stopped
   * publishing zhipu/glm-4.5 and started publishing zai/glm-4.5, with the same
   * model names and the same prices. Groq and xAI share no model name at all,
   * and never will: they sell different models. So the evidence is the overlap
   * between the new label's model set and each old label's, plus the old label
   * having gone quiet in the same run.
   *
   * It reports and does NOT merge. A wrong merge folds two companies' spend
   * into one line, which is worse than the split it fixes and much harder to
   * notice; a missed merge is already caught by the alert. This happens maybe
   * once a year, so a human reading one e-mail is the right amount of process.
   */
  const stillPublished = new Set(candidates.map((c) => c.provider));
  const renameHints = unseenProviders.map((fresh) => {
    const freshModels = new Set(
      candidates.filter((c) => c.provider === fresh).map((c) => c.model),
    );
    let best: { was: string; shared: number } | undefined;
    for (const [old, oldModels] of modelsByProvider) {
      // Only a label that went SILENT this run can have been renamed. One that
      // still publishes is a second vendor selling a similar line-up, which is
      // ordinary: several hosts serve Llama under the same name.
      if (stillPublished.has(old)) continue;
      let shared = 0;
      for (const m of freshModels) if (oldModels.has(m)) shared += 1;
      if (shared > 0 && (!best || shared > best.shared)) best = { was: old, shared };
    }
    return { fresh, models: freshModels.size, was: best?.was, shared: best?.shared ?? 0 };
  });

  const held: {
    provider: string;
    model: string;
    detail: string;
    daysLeft: number;
    /** The clock started on THIS run: a transition, not a standing state. */
    startedNow: boolean;
  }[] = [];
  let addedApplied = 0;
  let changedApplied = 0;

  for (const candidate of diff.added) {
    await applyPriceCandidate(db, candidate, now);
    addedApplied += 1;
  }

  const stillProposed = new Set<string>();
  for (const { candidate, current } of diff.changed) {
    const jump = Math.max(
      moved(current.inputPerMTok, candidate.inputPerMTok),
      moved(current.outputPerMTok, candidate.outputPerMTok),
    );
    if (jump <= reviewAboveRatio) {
      await applyPriceCandidate(db, candidate, now);
      changedApplied += 1;
      continue;
    }

    // Large move: has this exact rate been sitting in the source long
    // enough to be believed?
    const key = `${candidate.provider}/${candidate.model}`;
    stillProposed.add(key);
    const where = and(
      eq(pendingPriceChanges.provider, candidate.provider),
      eq(pendingPriceChanges.model, candidate.model),
    );
    const [pending] = await db.select().from(pendingPriceChanges).where(where);

    const sameAsBefore =
      pending !== undefined &&
      Number(pending.inputPerMTok) === candidate.inputPerMTok &&
      Number(pending.outputPerMTok) === candidate.outputPerMTok;

    if (!sameAsBefore) {
      // New or flapping: (re)start the clock rather than ageing into a yes.
      const row = {
        provider: candidate.provider,
        model: candidate.model,
        inputPerMTok: candidate.inputPerMTok.toFixed(6),
        outputPerMTok: candidate.outputPerMTok.toFixed(6),
        firstSeenAt: now,
      };
      if (pending) await db.update(pendingPriceChanges).set(row).where(where);
      else await db.insert(pendingPriceChanges).values(row);
    }

    const since = sameAsBefore ? pending.firstSeenAt : now;
    const heldDays = (now.getTime() - since.getTime()) / 86_400_000;
    if (heldDays >= settleDays) {
      await applyPriceCandidate(db, candidate, now);
      await db.delete(pendingPriceChanges).where(where);
      stillProposed.delete(key);
      changedApplied += 1;
      continue;
    }

    held.push({
      provider: candidate.provider,
      model: candidate.model,
      detail: `$${current.inputPerMTok}/$${current.outputPerMTok} → $${candidate.inputPerMTok}/$${candidate.outputPerMTok}`,
      daysLeft: Math.max(1, Math.ceil(settleDays - heldDays)),
      startedNow: !sameAsBefore,
    });
  }

  // A proposal the source withdrew was almost certainly the bad commit this
  // whole mechanism exists to catch, so drop it and it never resurfaces aged.
  for (const row of await db.select().from(pendingPriceChanges)) {
    if (stillProposed.has(`${row.provider}/${row.model}`)) continue;
    await db
      .delete(pendingPriceChanges)
      .where(
        and(
          eq(pendingPriceChanges.provider, row.provider),
          eq(pendingPriceChanges.model, row.model),
        ),
      );
  }

  const result: PriceSyncWatchResult = {
    source,
    addedApplied,
    changedApplied,
    changedHeld: held.length,
    ambiguous: ambiguous.length,
    rejected: rejected.length,
    expired,
    overlapping,
    unread,
  };

  /**
   * Email only on a TRANSITION. A state that repeats produces no email.
   *
   * This condition has failed twice already, each time by confusing "something
   * happened" with "someone needs to look".
   *
   * First it was "something changed", and something changes every day: the
   * sources publish new models nonstop, so a daily email arrived saying "12 new
   * models priced automatically", which is the service working.
   *
   * Then it became "something is pending", and in production that came to the
   * same thing: there were 16 rejected rates a day, the SAME 16 models, because
   * the source publishes per-token prices for them and will keep doing it. An
   * identical warning every day trains people not to read, and then the day the
   * seventeenth shows up it slips past with the others.
   *
   * So the trigger is now the two things that happen ONCE:
   *
   * - `startedNow`: a large change just went into quarantine. Tomorrow it is
   *   still on the list but fires nothing, and the day the clock runs out it gets
   *   applied on its own.
   * - `expired`: an absurd rate that was in the catalog got closed out. Also once
   *   per row, because after being closed it stops matching the filter.
   *
   * `rejected` and `ambiguous` are STATE, not events, which is why they no longer
   * fire. What is lost is the nudge on the day the first of them appears; what is
   * gained is the inbox back. The trade closes because those two only hurt when a
   * customer calls the model, and at that moment the product marks the event with
   * `priceUnknown` and the screen warns, next to that customer's own data, which
   * is where someone can act. Here they stay in the function's return value, in
   * the service journal and in the email body when it goes out for another reason.
   */
  // A rate in the feed that nothing here reads is exactly how the worst bugs of
  // 06/08/2026 got in, and they were found by running this diff BY HAND. Only
  // fields with real coverage are worth waking anyone for: one model publishing
  // something exotic is the feed being the feed.
  const unreadWorthTelling = unread.filter((u) => u.models >= 5);
  /**
   * The bulk guard applies to the no-overlap group and NOT to renames, which
   * is the distinction that took a second try to get right.
   *
   * A rename is identified by model overlap, so it can never be part of a bulk
   * load: a catalog being filled has nothing to overlap with. Suppressing
   * renames along with the noise would hide the one line that asks something
   * of a person, and hide it permanently, because a label stops being unseen
   * the moment it lands in the catalog.
   *
   * The no-overlap group is the opposite. It asks nothing, so dozens at once
   * is the service starting and belongs nowhere near an inbox. That is exactly
   * what the first real run did: 54 paragraphs each saying a provider "needs
   * nothing from you", produced by the code written to prevent reports nobody
   * opens.
   */
  const renames = renameHints.filter((h) => h.was);
  const allBrandNew = renameHints.filter((h) => !h.was);
  const brandNewWorthTelling = allBrandNew.length > BULK_LOAD_ABOVE ? [] : allBrandNew;
  /**
   * Every reason here is a TRANSITION. That is the whole rule.
   *
   * A hold that started today, a hold that just expired, a label that just
   * changed: each happened once and stops being true tomorrow. Nothing on this
   * list is a standing state, and that is what keeps the mail rare enough to be
   * read.
   *
   * `unreadWorthTelling` used to be here and it was the mistake this comment
   * exists for. An unread field is PERMANENT: the feed keeps publishing
   * `*_priority` rates and we keep not reading them, by a decision already
   * recorded, so the condition is true today, tomorrow and next year. This mail
   * goes out with no dedupe key at all, so it would have arrived every single
   * day, identical, naming the same six fields. An alert that repeats for a
   * month teaches its reader to filter the sender, and then the day it says
   * something real it is not read either.
   *
   * So it follows the rule this file already applies to `rejected`, to
   * `ambiguous` and to a brand-new vendor: it rides along in the body when the
   * mail goes out for another reason, and never wakes anyone on its own. A rate
   * nobody reads is an improvement worth knowing about, not an incident worth
   * a daily reminder.
   */
  const worthEmailing = held.some((h) => h.startedNow) || expired > 0 || renames.length > 0;
  if (!worthEmailing) return result;

  const lines: string[] = [];
  if (unreadWorthTelling.length > 0) {
    const shown = unreadWorthTelling
      .slice(0, 5)
      .map((u) => `${u.field} (${u.models} models)`)
      .join("; ");
    const more = unreadWorthTelling.length > 5 ? ` (+${unreadWorthTelling.length - 5} more)` : "";
    lines.push(
      `${unreadWorthTelling.length} price field(s) the feed publishes and nothing here reads: ` +
        `${shown}${more} - each one is a rate somebody is being charged and we are not counting`,
    );
  }
  // A rename asks something of a person and gets a line each. A genuinely new
  // vendor asks nothing, so they share one line: the same sentence repeated
  // per provider is what turned the first real run of this into 54 paragraphs.
  for (const hint of renames) {
    lines.push(
      `"${hint.fresh}" is new AND publishes ${hint.shared} of the ${hint.models} models ` +
        `that "${hint.was}" used to, which has now gone silent - this is almost certainly ` +
        `a RENAME. Add "${hint.fresh}": "${hint.was}" to PROVIDER_RENAME, or the same ` +
        `company shows up twice and splits one customer's spend across two rows`,
    );
  }
  if (brandNewWorthTelling.length > 0) {
    lines.push(
      `new provider label(s) with no overlap with anything we know, which read as ` +
        `genuinely new vendors and need nothing from you: ` +
        brandNewWorthTelling.map((h) => `${h.fresh} (${h.models} models)`).join(", "),
    );
  }
  if (addedApplied > 0) lines.push(`${addedApplied} new model(s) priced automatically`);
  if (changedApplied > 0) lines.push(`${changedApplied} price change(s) applied`);
  if (held.length > 0) {
    const shown = held
      .slice(0, 6)
      .map((h) => `${h.provider}/${h.model} ${h.detail} (in ${h.daysLeft}d)`)
      .join("; ");
    const more = held.length > 6 ? ` (+${held.length - 6} more)` : "";
    lines.push(
      `${held.length} large move(s) settling before they apply - over ${Math.round(reviewAboveRatio * 100)}%, so they wait ${settleDays} days to prove they are not a bad commit: ${shown}${more}`,
    );
  }
  if (expired > 0) {
    lines.push(
      `${expired} catalog rate(s) already in the table were above $${IMPLAUSIBLE_PER_MTOK}/Mtok and have been closed out - those models are unpriced again until a believable number arrives`,
    );
  }
  if (rejected.length > 0) {
    const shown = rejected
      .slice(0, 4)
      .map((r) => `${r.provider}/${r.model} $${r.inputPerMTok}/$${r.outputPerMTok}`)
      .join("; ");
    const more = rejected.length > 4 ? ` (+${rejected.length - 4} more)` : "";
    lines.push(
      `${rejected.length} rate(s) too large to be a per-million-token price, dropped instead of applied - the source almost certainly published per-token: ${shown}${more}`,
    );
  }
  if (ambiguous.length > 0) {
    lines.push(
      `${ambiguous.length} model(s) the source publishes two rates for under one name - kept at $0 with the warning showing, because the customer knows what they pay and we do not`,
    );
  }

  await notifier.send({
    projectId: "platform",
    kind: "price_sync",
    // Nothing here is a to-do any more: the job either did it or is
    // waiting on the clock. This is a report, not a queue.
    title: `Price catalog updated (${source})`,
    body: lines.join(". ") + ".",
  });

  return result;
}
