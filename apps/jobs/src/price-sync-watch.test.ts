import { beforeAll, describe, expect, it, vi } from "vitest";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { and, eq, isNull } from "drizzle-orm";
import { modelPrices, schema, type Db } from "@kostlens/db";
import type { AlertPayload } from "./notifier.js";
import { watchPriceSync } from "./price-sync-watch.js";

const LITELLM_SAMPLE = {
  "kimi-k3": {
    mode: "chat",
    litellm_provider: "moonshotai",
    input_cost_per_token: 0.000001,
    output_cost_per_token: 0.000004,
  },
};

function fakeFetch(body: unknown = LITELLM_SAMPLE) {
  return vi.fn(async (_url: RequestInfo | URL) =>
    new Response(JSON.stringify(body), { status: 200 }),
  ) as unknown as typeof fetch;
}

/** The rate currently in force for a model, or null. */
async function effectiveRate(db: Db, provider: string, model: string) {
  const [row] = await db
    .select({ input: modelPrices.inputPerMTok, output: modelPrices.outputPerMTok })
    .from(modelPrices)
    .where(
      and(
        eq(modelPrices.provider, provider),
        eq(modelPrices.model, model),
        isNull(modelPrices.effectiveTo),
      ),
    );
  return row ? { input: Number(row.input), output: Number(row.output) } : null;
}

let db: Db;

beforeAll(async () => {
  const pglite = drizzle(new PGlite(), { schema });
  const migrationsFolder = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../../packages/db/drizzle",
  );
  await migrate(pglite, { migrationsFolder });
  db = pglite as unknown as Db;
});

describe("watchPriceSync", () => {
  it("prices a brand-new model without waiting for anyone", async () => {
    const sent: AlertPayload[] = [];
    const notifier = { send: async (alert: AlertPayload) => void sent.push(alert) };

    const result = await watchPriceSync(db, notifier, { fetchFn: fakeFetch() });
    expect(result).toMatchObject({ source: "litellm+openrouter", addedApplied: 1, changedHeld: 0 });

    // The whole point: $0 was the alternative, and $0 undercounts a customer.
    expect(await effectiveRate(db, "moonshot", "kimi-k3")).toEqual({ input: 1, output: 4 });

    /**
     * And it does NOT send an email about it.
     *
     * The sources publish new models practically every day, and a daily notice
     * saying "12 models priced automatically" asks nothing of anyone: it is the
     * service working. The price of sending it is attention, because whoever gets
     * the same email every day stops opening it, and the day the source publishes
     * a per-token price instead of per-million becomes one more ignored line.
     */
    expect(sent).toHaveLength(0);

    // On the second pass there is not even anything to apply, and the result
    // still comes back with the numbers: the service records what it did in the
    // log either way, it just does not wake anyone up to say so.
    const again = await watchPriceSync(db, notifier, { fetchFn: fakeFetch() });
    expect(again).toMatchObject({ addedApplied: 0, changedApplied: 0 });
    expect(sent).toHaveLength(0);
  });

  it("applies routine drift but holds a jump back for a human", async () => {
    const sent: AlertPayload[] = [];
    const notifier = { send: async (alert: AlertPayload) => void sent.push(alert) };

    // -10% on an existing model: ordinary provider trim.
    const trim = {
      "kimi-k3": {
        mode: "chat",
        litellm_provider: "moonshotai",
        input_cost_per_token: 0.0000009,
        output_cost_per_token: 0.0000036,
      },
    };
    const drift = await watchPriceSync(db, notifier, { fetchFn: fakeFetch(trim) });
    expect(drift).toMatchObject({ changedApplied: 1, changedHeld: 0 });
    expect(await effectiveRate(db, "moonshot", "kimi-k3")).toEqual({ input: 0.9, output: 3.6 });

    // 3x overnight: as likely a bad commit upstream as a real repricing, and
    // this number lands straight on a customer's invoice.
    const spike = {
      "kimi-k3": {
        mode: "chat",
        litellm_provider: "moonshotai",
        input_cost_per_token: 0.0000027,
        output_cost_per_token: 0.0000108,
      },
    };
    const jump = await watchPriceSync(db, notifier, { fetchFn: fakeFetch(spike) });
    expect(jump).toMatchObject({ changedApplied: 0, changedHeld: 1 });

    // Held means HELD: the old rate is still the one in force.
    expect(await effectiveRate(db, "moonshot", "kimi-k3")).toEqual({ input: 0.9, output: 3.6 });
    expect(sent.at(-1)!.body).toContain("moonshot/kimi-k3");

    // Same rate four days later: it survived, so it was real. No click.
    const later = new Date(Date.now() + 4 * 86_400_000);
    const settled = await watchPriceSync(db, notifier, {
      fetchFn: fakeFetch(spike),
      now: later,
    });
    expect(settled).toMatchObject({ changedApplied: 1, changedHeld: 0 });
    expect(await effectiveRate(db, "moonshot", "kimi-k3")).toEqual({ input: 2.7, output: 10.8 });
  });

  it("lets a spike that gets reverted upstream expire instead of ageing into a yes", async () => {
    const sent: AlertPayload[] = [];
    const notifier = { send: async (alert: AlertPayload) => void sent.push(alert) };
    const base = {
      "solo-model": {
        mode: "chat",
        litellm_provider: "deepseek",
        input_cost_per_token: 0.000001,
        output_cost_per_token: 0.000002,
      },
    };
    await watchPriceSync(db, notifier, { fetchFn: fakeFetch(base) }); // priced

    // Day 0: a 5x typo lands upstream.
    const typo = structuredClone(base);
    typo["solo-model"]!.input_cost_per_token = 0.000005;
    typo["solo-model"]!.output_cost_per_token = 0.00001;
    expect(await watchPriceSync(db, notifier, { fetchFn: fakeFetch(typo) })).toMatchObject({
      changedHeld: 1,
    });

    // Day 1: upstream reverts it. The clock must be thrown away, not paused
    // - otherwise the typo returns days later and applies instantly.
    const day1 = new Date(Date.now() + 86_400_000);
    await watchPriceSync(db, notifier, { fetchFn: fakeFetch(base), now: day1 });

    // Day 2: the same typo comes back. It starts from zero, so it is held.
    const day2 = new Date(Date.now() + 2 * 86_400_000);
    const again = await watchPriceSync(db, notifier, { fetchFn: fakeFetch(typo), now: day2 });
    expect(again).toMatchObject({ changedApplied: 0, changedHeld: 1 });
    expect(await effectiveRate(db, "deepseek", "solo-model")).toEqual({ input: 1, output: 2 });
  });

  it("never auto-applies a model the source contradicts itself about", async () => {
    const sent: AlertPayload[] = [];
    const notifier = { send: async (alert: AlertPayload) => void sent.push(alert) };
    // One surface, one name, two rates. Two DIFFERENT surfaces are settled
    // by rule now (see the connectors tests). This is the case where no
    // rule can help and guessing would be the only option.
    const conflict = {
      "openai/gpt-y": {
        mode: "chat",
        litellm_provider: "openai",
        input_cost_per_token: 0.000005,
        output_cost_per_token: 0.00003,
      },
      "gpt-y": {
        mode: "chat",
        litellm_provider: "openai",
        input_cost_per_token: 0.0000055,
        output_cost_per_token: 0.000033,
      },
    };
    const result = await watchPriceSync(db, notifier, { fetchFn: fakeFetch(conflict) });

    expect(result).toMatchObject({ addedApplied: 0, ambiguous: 1 });
    expect(await effectiveRate(db, "openai", "gpt-y")).toBeNull();
    // Ambiguous is STATE, not an event: the source will publish both rates
    // tomorrow too. No email, because warning every day about the same thing is
    // what made the warning stop being read. The model stays unpriced and the
    // dashboard flags it when a customer calls it.
    expect(sent).toHaveLength(0);
  });

  it("stays quiet when the same standing problem shows up again tomorrow", async () => {
    const sent: AlertPayload[] = [];
    const notifier = { send: async (alert: AlertPayload) => void sent.push(alert) };
    // A PER-TOKEN rate published where per-million is expected: rejected, every
    // day, forever, because the source is not going to fix it. In production
    // there were 16 of these, and the daily email with the same 16 names was the
    // defect.
    const perToken = {
      "cheap-model": {
        mode: "chat",
        litellm_provider: "openai",
        input_cost_per_token: 900,
        output_cost_per_token: 1800,
      },
    };
    const first = await watchPriceSync(db, notifier, { fetchFn: fakeFetch(perToken) });
    expect(first.rejected).toBe(1);
    expect(await effectiveRate(db, "openai", "cheap-model")).toBeNull();

    const tomorrow = new Date(Date.now() + 86_400_000);
    const second = await watchPriceSync(db, notifier, {
      fetchFn: fakeFetch(perToken),
      now: tomorrow,
    });
    expect(second.rejected).toBe(1);
    expect(sent).toHaveLength(0);
  });

  it("emails a large move once, then keeps quiet while it waits out the clock", async () => {
    const sent: AlertPayload[] = [];
    const notifier = { send: async (alert: AlertPayload) => void sent.push(alert) };
    const base = {
      "quiet-model": {
        mode: "chat",
        litellm_provider: "deepseek",
        input_cost_per_token: 0.000001,
        output_cost_per_token: 0.000002,
      },
    };
    await watchPriceSync(db, notifier, { fetchFn: fakeFetch(base) });
    expect(sent).toHaveLength(0);

    const spike = structuredClone(base);
    spike["quiet-model"]!.input_cost_per_token = 0.000005;
    spike["quiet-model"]!.output_cost_per_token = 0.00001;
    await watchPriceSync(db, notifier, { fetchFn: fakeFetch(spike) });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body).toContain("deepseek/quiet-model");

    // Next day: the same change is still in quarantine. It was already announced.
    const tomorrow = new Date(Date.now() + 86_400_000);
    const waiting = await watchPriceSync(db, notifier, {
      fetchFn: fakeFetch(spike),
      now: tomorrow,
    });
    expect(waiting).toMatchObject({ changedHeld: 1, changedApplied: 0 });
    expect(sent).toHaveLength(1);
  });

  it("does NOT wake anyone for a provider that is simply new", async () => {
    /**
     * A label with no overlap reads as a vendor that just launched, and it
     * asks nothing of anyone: the models arrive priced under their own name
     * with no line to add anywhere. New vendors show up most weeks.
     *
     * So it follows the rule this file already applies to `rejected` and
     * `ambiguous`: it rides along in the body when the mail goes out for
     * another reason, and never sends one by itself. The first real run of
     * this alert ignored that and mailed 54 paragraphs, each saying a provider
     * "needs nothing from you".
     */
    const sent: AlertPayload[] = [];
    const notifier = { send: async (a: AlertPayload) => void sent.push(a) };
    const newVendor = {
      "brand-new-model": {
        mode: "chat",
        litellm_provider: "a_vendor_nobody_has_seen",
        input_cost_per_token: 0.000001,
        output_cost_per_token: 0.000002,
      },
    };

    await watchPriceSync(db, notifier, { fetchFn: fakeFetch(newVendor) });
    expect(sent).toHaveLength(0);
  });

  it("tells a RENAME from a new vendor by the models, not by the name", async () => {
    /**
     * The real case, replayed. Z.ai renamed itself and the source went from
     * publishing zhipu/glm-* to zai/glm-*: same models, same prices, one label
     * silent and another appearing in its place.
     *
     * Comparing the LABELS proves nothing, which is what made this look
     * underivable: "zai" and "zhipu" resemble each other no more than "groq"
     * and "grok", and those are different companies. The models are the
     * evidence, because two vendors do not sell the same model names by
     * accident.
     */
    const before = {
      "glm-4.6": {
        mode: "chat",
        litellm_provider: "some_lab",
        input_cost_per_token: 0.0000006,
        output_cost_per_token: 0.0000022,
      },
      "glm-z2": {
        mode: "chat",
        litellm_provider: "some_lab",
        input_cost_per_token: 0.0000006,
        output_cost_per_token: 0.0000022,
      },
    };
    await watchPriceSync(db, { send: async () => {} }, { fetchFn: fakeFetch(before) });

    // Same two models, new label, and the old one publishes nothing.
    const after = {
      "glm-4.6": {
        mode: "chat",
        litellm_provider: "some_lab_renamed",
        input_cost_per_token: 0.0000006,
        output_cost_per_token: 0.0000022,
      },
      "glm-z2": {
        mode: "chat",
        litellm_provider: "some_lab_renamed",
        input_cost_per_token: 0.0000006,
        output_cost_per_token: 0.0000022,
      },
    };
    const sent: AlertPayload[] = [];
    await watchPriceSync(
      db,
      { send: async (a: AlertPayload) => void sent.push(a) },
      { fetchFn: fakeFetch(after), now: new Date(Date.now() + 86_400_000) },
    );

    expect(sent).toHaveLength(1);
    expect(sent[0]!.body).toContain("almost certainly");
    expect(sent[0]!.body).toContain("RENAME");
    // It names the old label, so the fix is one line somebody can paste.
    expect(sent[0]!.body).toContain("some_lab");
    expect(sent[0]!.body).toContain("2 of the 2 models");
  });

  it("closes out an absurd rate that is already in the catalog", async () => {
    // The entry filter stops the next one; this is the 14 that got in before
    // the filter existed. Without it the guard only freezes the damage: the
    // source stops offering the row, diffCatalog sees no difference, and the
    // wrong price feeds findPriceAt forever.
    await db.insert(modelPrices).values({
      provider: "wandb",
      model: "deepseek-legacy",
      inputPerMTok: "135000",
      outputPerMTok: "540000",
      effectiveFrom: new Date("2026-01-01T00:00:00Z"),
    });
    expect(await effectiveRate(db, "wandb", "deepseek-legacy")).not.toBeNull();

    const sent: AlertPayload[] = [];
    const notifier = { send: async (alert: AlertPayload) => void sent.push(alert) };
    const result = await watchPriceSync(db, notifier, { fetchFn: fakeFetch() });

    expect(result).toMatchObject({ expired: 1 });
    // Unpriced again: the state the UI flags, instead of a silent wrong bill.
    expect(await effectiveRate(db, "wandb", "deepseek-legacy")).toBeNull();
    expect(sent.at(-1)!.body).toContain("closed out");

    // Idempotent: the row is already closed, so a second pass finds nothing.
    const again = await watchPriceSync(db, notifier, { fetchFn: fakeFetch() });
    expect(again?.expired ?? 0).toBe(0);
  });

  /**
   * A feed with rates nobody reads, and NOTHING else happening.
   *
   * This mail has no dedupe key, so anything permanent on its trigger list
   * arrives every single day. Unread fields are permanent by construction: the
   * feed keeps publishing `*_priority` rates and we keep not reading them, by a
   * decision already recorded. The owner got that mail once and asked whether he
   * really needed to know, which is what somebody asks right before they start
   * filtering the sender.
   */
  const feedWithUnreadRates = {
    // Its own model name: the shared database carries whatever the tests above
    // left behind, and reusing kimi-k3 made the first pass a 63% drop, which is
    // a large move, which mails. The fixture was testing their leftovers.
    "quiet-model": {
      mode: "chat",
      litellm_provider: "moonshotai",
      input_cost_per_token: 0.000001,
      output_cost_per_token: 0.000004,
    },
    ...Object.fromEntries(
      // Six models each carrying the same unread field, which clears the
      // "worth telling" floor of five.
      Array.from({ length: 6 }, (_, i) => [
        `unread-${i}`,
        {
          mode: "chat",
          litellm_provider: "moonshotai",
          input_cost_per_token: 0.000002,
          output_cost_per_token: 0.000008,
          input_cost_per_token_above_200k_tokens_priority: 0.000005,
        },
      ]),
    ),
  };

  /**
   * A duplicate already sitting in the catalog has to be healed, not just
   * prevented.
   *
   * Fixing the clause in applyPriceCandidate stops the next one. It does
   * nothing for the one that is already there, because a model whose price
   * never moves again is never passed to applyPriceCandidate at all.
   */
  it("closes a duplicate row already in force, leaving the newest", async () => {
    const now = new Date("2026-08-07T12:00:00Z");
    await db.insert(modelPrices).values([
      {
        provider: "moonshot",
        model: "duplicated",
        inputPerMTok: "1",
        outputPerMTok: "4",
        effectiveFrom: new Date("2026-01-01T00:00:00Z"),
        effectiveTo: new Date("2026-09-01T00:00:00Z"),
      },
      {
        provider: "moonshot",
        model: "duplicated",
        inputPerMTok: "1",
        outputPerMTok: "4",
        effectiveFrom: new Date("2026-08-01T00:00:00Z"),
      },
    ]);

    const sent: AlertPayload[] = [];
    const notifier = { send: async (alert: AlertPayload) => void sent.push(alert) };
    const result = await watchPriceSync(db, notifier, { fetchFn: fakeFetch(), now });

    expect(result!.overlapping).toBe(1);

    const rows = await db
      .select()
      .from(modelPrices)
      .where(and(eq(modelPrices.provider, "moonshot"), eq(modelPrices.model, "duplicated")));
    const inForce = rows.filter(
      (r) => r.effectiveFrom <= now && (r.effectiveTo === null || r.effectiveTo > now),
    );
    expect(inForce).toHaveLength(1);
    // The newest wins, and the loser is CLOSED rather than deleted: it still
    // describes the period it was in force.
    expect(inForce[0]!.effectiveFrom.toISOString().slice(0, 10)).toBe("2026-08-01");
    expect(rows).toHaveLength(2);
  });

  it("does not send a mail for unread rates alone, however many there are", async () => {
    const sent: AlertPayload[] = [];
    const notifier = { send: async (alert: AlertPayload) => void sent.push(alert) };

    // First pass prices the six new models, which is a transition and may mail.
    await watchPriceSync(db, notifier, { fetchFn: fakeFetch(feedWithUnreadRates) });
    sent.length = 0;

    // Second pass: same feed, nothing moved, and the unread fields are exactly
    // as unread as before. This is what every day for the rest of the product's
    // life looks like.
    const quiet = await watchPriceSync(db, notifier, {
      fetchFn: fakeFetch(feedWithUnreadRates),
    });

    expect(quiet!.unread.some((u) => u.models >= 5)).toBe(true);
    expect(sent).toHaveLength(0);
  });

  it("still names the unread rates when the mail goes out for another reason", async () => {
    const sent: AlertPayload[] = [];
    const notifier = { send: async (alert: AlertPayload) => void sent.push(alert) };

    // A 3x jump on kimi-k3 is a real transition, so the mail goes out. The
    // unread fields have to ride along in it: suppressing them on their own
    // must not mean hiding them entirely.
    const withJump = {
      ...feedWithUnreadRates,
      "quiet-model": {
        mode: "chat",
        litellm_provider: "moonshotai",
        input_cost_per_token: 0.000003,
        output_cost_per_token: 0.000012,
      },
    };
    await watchPriceSync(db, notifier, { fetchFn: fakeFetch(withJump) });

    expect(sent).toHaveLength(1);
    expect(sent[0]!.body).toContain("input_cost_per_token_above_200k_tokens_priority");
  });
});
