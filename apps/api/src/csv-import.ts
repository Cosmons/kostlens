/**
 * Usage-file import: the source that covers whatever has neither an API nor OTel.
 *
 * Windsurf, Devin, Replit, Trae, OpenCode, ChatGPT Enterprise. The list changes
 * every month and none of them publishes a per-person usage API. What practically
 * all of them have is a "CSV export" in the admin console. A single door covers the
 * whole tail, including tools that do not exist yet.
 *
 * The parser does NOT know anyone's format, on purpose. It reads the header and
 * works out each column's role by synonym. Tying it to one vendor's layout would
 * build the same debt as a plugin: new code for every tool, breaking every time one
 * of them changes a column.
 *
 * What comes out of here are UNPRICED events, which follow exactly the same path as
 * the SDK and OTLP. The exception is when the file carries the charged amount: then
 * the vendor's number wins, because a reseller charges with its own margin and its
 * invoice is the truth (the same rule already used for Cursor and Copilot).
 */
import { createHash } from "node:crypto";
import { PROVIDERS, type KostLensEvent, type Provider } from "@kostlens/shared";

const KNOWN_PROVIDERS = new Set<string>(PROVIDERS);

/** Per-file ceiling: one upload must not become an endless batch. */
const MAX_ROWS = 50_000;
const MAX_EVENTS = 5_000;

/**
 * Roles filled by a SINGLE column: they identify the row, they do not add up.
 *
 * Synonyms in lower case with no punctuation, because exports arrive with "Input
 * Tokens", "input_tokens" and "INPUT-TOKENS" to say the same thing. `start time` is
 * here because that is how OpenAI's export names the day.
 */
const COLUMNS: Record<string, string[]> = {
  // `start time iso` before `start time`: OpenAI's export carries both, and the ISO
  // one is the one that does not depend on interpreting an epoch.
  day: ["date", "day", "usage date", "usagedate", "usage date utc", "start time iso", "timestamp", "ts", "created at", "createdat", "period", "date utc", "billing date", "start time", "starttime"],
  model: ["model", "model version", "model name", "modelname", "model id", "modelid", "engine", "sku", "product", "deployment"],
  endUser: ["user email", "useremail", "email", "user", "member", "member email", "developer", "username", "user name", "actor", "seat", "assignee", "login", "user id", "userid"],
  feature: ["project", "team", "feature", "workspace", "repository", "repo", "cost center", "costcenter", "application", "app", "department"],
  /**
   * "service" is NOT here, and it used to be. The looser second pass matches on
   * `includes`, so it claimed OpenAI's `service_tier` column, whose values are
   * default / flex / priority. The file then declared its provider to be
   * "default" and nothing priced.
   *
   * Losing a column literally named "service" costs little: nothing matches, the
   * provider falls back to the one picked in the dropdown, and anyone with such
   * a file can still point at the column by hand. Guessing WRONG costs a whole
   * import.
   */
  provider: ["provider", "vendor", "platform"],
};

/**
 * Roles that ADD UP several columns, and the difference between measuring right and
 * measuring half.
 *
 * Anthropic's real export splits the input across four columns
 * (`usage_input_tokens_no_cache`, `..._cache_write_5m`, `..._cache_write_1h`,
 * `..._cache_read`). While the parser took only the first one that matched, a file
 * with 2.45M of input was recorded as 1.2M: less than half, silently, in a tool
 * whose entire purpose is not getting the number wrong.
 *
 * `cachedTokens` deliberately overlaps with `inputTokens`: a cache read counts in
 * the TOTAL input (it is what was sent) and also in the discounted part (it is what
 * changes the price). The same convention as the SDK and the connectors.
 */
/**
 * The column that ALREADY IS the whole number, when the file ships one.
 *
 * Summing every matching column is right for Anthropic, whose export splits
 * input four ways and never gives a total. It is catastrophic for OpenAI, whose
 * export gives the total AND two different decompositions of it:
 *
 *   input_tokens 62 · input_cached_tokens 0 · input_uncached_tokens 62
 *                   · input_text_tokens 62 · input_audio_tokens 0 · ...
 *
 * Adding those together recorded 186 input tokens for 62 real ones, and 1270
 * output for 635. Measured on 05/08/2026 by importing OpenAI's own export of
 * five calls this project had just made through the SDK: $0.00078525 against a
 * true $0.00039030. Slightly over DOUBLE, in a product whose one job is to say
 * what something cost.
 *
 * So: a plain total wins outright and the components are left alone. No total,
 * and the old behaviour stands, which is what keeps Anthropic's file whole.
 *
 * The components are still claimed afterwards by `cachedTokens` and
 * `cacheWriteTokens`, and that is correct: both are discounted or surcharged
 * SUBSETS of the input, not additions to it.
 */
const TOTAL_OF: Record<string, RegExp> = {
  inputTokens: /^(input|prompt|request)( tokens)?$|^tokens in$/,
  outputTokens: /^(output|completion|response|generated)( tokens)?$|^tokens out$/,
};

const SUMMED: Record<string, RegExp> = {
  inputTokens: /(^|[ ])input([ ]|$)|input tokens|prompt tokens|tokens in|request tokens|uncached input/,
  outputTokens: /(^|[ ])output([ ]|$)|output tokens|completion tokens|tokens out|response tokens|generated tokens/,
  /**
   * The leading space is load-bearing. Without it this matched
   * `input_uncached_tokens`, because "un-cached tokens" CONTAINS "cached
   * tokens", and OpenAI's own completions export ships that column right next
   * to `input_cached_tokens`.
   *
   * The consequence was the expensive direction: uncached tokens counted as
   * cached, cached bills at a discount, so every import of an OpenAI file came
   * out CHEAPER than the invoice. The customer compares the two, ours is lower,
   * and theirs is the one that is right.
   */
  cachedTokens: /(^| )(cache read|cached tokens|cached input)/,
  /**
   * Tokens WRITTEN into the cache, which cost MORE than plain input, not less.
   *
   * Found by running Anthropic's real export through this parser. Their file
   * splits input across four columns, and two of them are cache writes:
   *
   *   usage_input_tokens_no_cache
   *   usage_input_tokens_cache_write_5m     <- 1.25x the input rate
   *   usage_input_tokens_cache_write_1h     <- 2x the input rate
   *   usage_input_tokens_cache_read         <- 0.1x
   *
   * All four were being folded into `inputTokens` and priced at the plain rate,
   * so every import of a file with cache writes UNDERSTATED the bill. In a cost
   * product that is the direction that costs trust: the customer compares our
   * total to their invoice, ours is lower, and the invoice is right.
   *
   * Like `cachedTokens`, it overlaps with `inputTokens` on purpose: a written
   * token was still sent, so it belongs in the total AND in the surcharged
   * part. Same convention as the SDK and the connectors.
   */
  cacheWriteTokens: /cache write|cache creation|cached write/,
  costUsd: /(^|[ ])(cost|amount|spend|charge|price|usd)([ ]|$)|cost usd|total cost|net amount|gross amount|amount usd/,
  /** Only comes into play when neither input nor output was identified. */
  totalTokens: /(^|[ ])tokens([ ]|$)|total tokens|token count/,
};

export interface CsvImportResult {
  /** Unpriced events, ready for the same path as the SDK. */
  events: (KostLensEvent & { vendorCostUsd?: number })[];
  /** Which column of the file became what. Goes to the screen: the customer checks. */
  mapping: Record<string, string>;
  rowsRead: number;
  rowsSkipped: number;
  issues: string[];
  errors: string[];
}

const norm = (s: string) =>
  s
    .replace(/^﻿/, "")
    .toLowerCase()
    .replace(/[_\-.]+/g, " ")
    .replace(/[()"']/g, "")
    .replace(/\s+/g, " ")
    .trim();

/**
 * A real CSV parser, not `split(",")`: a quoted field can contain commas, line
 * breaks and escaped quotes (""). A real usage export has project names with commas
 * in them, and a naive split silently misaligns the whole row, and a misaligned row
 * becomes cost attributed to the wrong person.
 */
function parseCsv(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else quoted = false;
      } else field += ch;
      continue;
    }
    if (ch === '"') quoted = true;
    else if (ch === delimiter) {
      row.push(field);
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      field = "";
      rows.push(row);
      row = [];
    } else if (ch !== "\r") field += ch;
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim() !== ""));
}

/** Export europeu usa ponto e virgula, e ai a virgula e decimal. */
function sniffDelimiter(firstLine: string): string {
  const counts = [",", ";", "\t", "|"].map((d) => [d, firstLine.split(d).length - 1] as const);
  counts.sort((a, b) => b[1] - a[1]);
  return counts[0]![1] > 0 ? counts[0]![0] : ",";
}

function toNumber(raw: string, decimalComma: boolean): number {
  if (!raw) return 0;
  let s = raw.replace(/[^0-9.,\-]/g, "").trim(); // tira $, R$, USD, espaco
  if (!s) return 0;
  if (decimalComma) s = s.replace(/\./g, "").replace(",", ".");
  else s = s.replace(/,/g, "");
  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
}

/**
 * A date in any reasonable format. With no day there is nothing to add up per day,
 * so a row without a date is dropped with a warning instead of falling back to
 * "today": a whole month piled onto the upload date would be worse than not
 * importing at all.
 */
function toDay(raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;
  // Epoch: OpenAI's export carries `start_time` in seconds. Without this the whole
  // row was dropped as "no date" even though it had one.
  if (/^\d{9,13}$/.test(s)) {
    const n = Number(s);
    const d = new Date(s.length <= 10 ? n * 1000 : n);
    return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
  }
  let m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/.exec(s);
  if (m) return `${m[1]}-${m[2]!.padStart(2, "0")}-${m[3]!.padStart(2, "0")}`;
  // dd/mm/yyyy and mm/dd/yyyy are indistinguishable below the 13th. We assume
  // ISO-ish above that; below it, the value lands in the same month either way,
  // which is the granularity the invoice uses.
  m = /^(\d{1,2})[-/](\d{1,2})[-/](\d{4})/.exec(s);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    const [day, month] = a > 12 ? [a, b] : [b, a];
    return `${m[3]}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  }
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

function stableUuid(seed: string): string {
  const b = Buffer.from(createHash("sha256").update(seed, "utf8").digest().subarray(0, 16));
  b[6] = (b[6]! & 0x0f) | 0x50;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

interface Bucket {
  day: string;
  model: string;
  provider: Provider;
  endUserId?: string;
  feature?: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  vendorCostUsd: number;
  sawCost: boolean;
}

export function parseUsageCsv(
  text: string,
  options: {
    projectId: string;
    provider: string;
    label?: string;
    /**
     * The manual escape hatch: `{ day: "Datum", costUsd: "Kosten" }`.
     *
     * Synonym detection covers most cases, never all: an export in German, or a tool
     * that calls the column "Consumption Units", cannot be guessed. Without this
     * valve the customer would be stuck on "date column not found" with no way out,
     * and the promise of covering any file would be false.
     */
    columns?: Record<string, string>;
  },
): CsvImportResult {
  const issues: string[] = [];
  const errors: string[] = [];
  const mapping: Record<string, string> = {};

  if (!text.trim()) return { events: [], mapping, rowsRead: 0, rowsSkipped: 0, issues, errors: ["empty file"] };

  const firstLine = text.slice(0, text.indexOf("\n") === -1 ? text.length : text.indexOf("\n"));
  const delimiter = sniffDelimiter(firstLine);
  const decimalComma = delimiter === ";";
  const rows = parseCsv(text, delimiter);
  if (rows.length < 2) {
    return { events: [], mapping, rowsRead: 0, rowsSkipped: 0, issues, errors: ["no data rows under the header"] };
  }

  const header = rows[0]!.map(norm);
  /** A role filled by one column (identification). */
  const at: Record<string, number> = {};
  /** A role filled by several columns added together (measurement). */
  const sum: Record<string, number[]> = {};

  /**
   * A TEXT column serves exactly one role.
   *
   * Without this, a loose match swallows another role's column and the preview shows
   * a mapping that makes no sense, and the preview is what makes the customer trust
   * the rest. The numeric columns are deliberately outside this rule: `cache_read`
   * counts in the total input AND in the cached part.
   */
  const taken = new Set<number>();
  const claim = (role: string, i: number) => {
    at[role] = i;
    taken.add(i);
    mapping[role] = rows[0]![i]!.trim();
  };
  const claimSum = (role: string, idx: number[]) => {
    if (idx.length === 0) return;
    sum[role] = idx;
    mapping[role] = idx.map((i) => rows[0]![i]!.trim()).join(" + ");
  };

  // What the person sent by hand comes first and is never overwritten: if they
  // pointed at the column, the guesswork has nothing to argue about.
  for (const [role, columnName] of Object.entries(options.columns ?? {})) {
    if (!columnName || (!(role in COLUMNS) && !(role in SUMMED))) continue;
    const i = header.indexOf(norm(columnName));
    if (i === -1) {
      issues.push(`column "${columnName}" is not in this file`);
      continue;
    }
    if (role in SUMMED) claimSum(role, [i]);
    else claim(role, i);
  }

  for (const [role, names] of Object.entries(COLUMNS)) {
    if (at[role] !== undefined) continue;
    for (const name of names) {
      const i = header.indexOf(name);
      if (i !== -1 && !taken.has(i)) {
        claim(role, i);
        break;
      }
    }
  }
  // A second, looser pass: "Usage Date (UTC)" becomes "usage date utc" and does not
  // match exactly. Only applies to roles not yet found.
  for (const [role, names] of Object.entries(COLUMNS)) {
    if (at[role] !== undefined) continue;
    const i = header.findIndex((h, idx) => !taken.has(idx) && names.some((n) => h.includes(n)));
    if (i !== -1) claim(role, i);
  }

  // Numeric ones: ALL matching columns, added together. That is what turns
  // Anthropic's four input fields into one whole input.
  for (const [role, pattern] of Object.entries(SUMMED)) {
    if (sum[role] !== undefined) continue;
    if (role === "totalTokens") continue; // decided later, only if something is missing
    // A column that is already the total wins alone. See TOTAL_OF.
    const total = TOTAL_OF[role];
    const totalAt = total ? header.findIndex((h, i) => !taken.has(i) && total.test(h)) : -1;
    if (totalAt !== -1) {
      claimSum(role, [totalAt]);
      continue;
    }
    claimSum(
      role,
      header.map((h, i) => (!taken.has(i) && pattern.test(h) ? i : -1)).filter((i) => i !== -1),
    );
  }
  // "Total tokens" only counts when there is neither input nor output: with both
  // present, adding the total again would double the bill.
  if (sum.inputTokens === undefined && sum.outputTokens === undefined && sum.totalTokens === undefined) {
    claimSum(
      "totalTokens",
      header
        .map((h, i) => (!taken.has(i) && SUMMED.totalTokens!.test(h) ? i : -1))
        .filter((i) => i !== -1),
    );
  }

  // The message lists what THIS file has, not only what was missing: whoever reads
  // it needs to know which name to point at when mapping by hand.
  const available = rows[0]!.map((h) => h.trim()).filter(Boolean).slice(0, 25).join(", ");
  if (at.day === undefined) {
    errors.push(`no date column found. Columns in this file: ${available}`);
  }
  const hasToken =
    sum.inputTokens !== undefined || sum.outputTokens !== undefined || sum.totalTokens !== undefined;
  if (!hasToken && sum.costUsd === undefined) {
    errors.push(`no token or cost column found. Columns in this file: ${available}`);
  }
  if (errors.length > 0) {
    return { events: [], mapping, rowsRead: rows.length - 1, rowsSkipped: 0, issues, errors };
  }

  const provider = KNOWN_PROVIDERS.has(options.provider) ? (options.provider as Provider) : ("other" as Provider);
  const cell = (r: string[], i: number | undefined) => (i === undefined ? "" : (r[i] ?? "").trim());

  const buckets = new Map<string, Bucket>();
  let rowsRead = 0;
  let rowsSkipped = 0;

  for (const r of rows.slice(1, MAX_ROWS + 1)) {
    rowsRead += 1;
    const day = toDay(cell(r, at.day));
    if (!day) {
      rowsSkipped += 1;
      continue;
    }

    // The provider from the column when it exists; otherwise whatever the customer
    // picked on screen. A Bedrock export carries Anthropic models and the invoice is
    // AWS's: whoever charges is what defines the price.
    const fromFile = norm(cell(r, at.provider)).replace(/\s+/g, "");
    const rowProvider = KNOWN_PROVIDERS.has(fromFile) ? (fromFile as Provider) : provider;

    const model = cell(r, at.model) || options.label || "unknown";
    const endUserId = cell(r, at.endUser) || undefined;
    const feature = cell(r, at.feature) || undefined;

    // Adds up ALL the columns for the role. That is what turns Anthropic's four
    // input fields (no cache, two cache writes and cache read) into the real input,
    // instead of just the first one that matched.
    const addUp = (role: string) =>
      (sum[role] ?? []).reduce((s, i) => s + toNumber(cell(r, i), decimalComma), 0);

    let inputTokens = Math.max(0, Math.round(addUp("inputTokens")));
    const outputTokens = Math.max(0, Math.round(addUp("outputTokens")));
    const cachedTokens = Math.max(0, Math.round(addUp("cachedTokens")));
    const cacheWriteTokens = Math.max(0, Math.round(addUp("cacheWriteTokens")));
    // Only the total: it all comes in as input. Inventing a ratio between input and
    // output would change the cost, and the two are priced differently.
    if (inputTokens === 0 && outputTokens === 0 && sum.totalTokens !== undefined) {
      inputTokens = Math.max(0, Math.round(addUp("totalTokens")));
    }
    const cost = addUp("costUsd");

    if (inputTokens === 0 && outputTokens === 0 && cost <= 0) {
      rowsSkipped += 1;
      continue;
    }

    const key = `${day}|${rowProvider}|${model}|${endUserId ?? ""}|${feature ?? ""}`;
    const b = buckets.get(key) ?? {
      day, model, provider: rowProvider, endUserId, feature,
      inputTokens: 0, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0,
      vendorCostUsd: 0, sawCost: false,
    };
    b.inputTokens += inputTokens;
    b.outputTokens += outputTokens;
    b.cachedTokens += cachedTokens;
    b.cacheWriteTokens += cacheWriteTokens;
    if (sum.costUsd !== undefined && cost > 0) {
      b.vendorCostUsd += cost;
      b.sawCost = true;
    }
    buckets.set(key, b);
  }

  if (rows.length - 1 > MAX_ROWS) {
    issues.push(`file truncated at ${MAX_ROWS.toLocaleString("en-US")} rows`);
  }

  const events: (KostLensEvent & { vendorCostUsd?: number })[] = [];
  for (const b of buckets.values()) {
    if (events.length >= MAX_EVENTS) {
      issues.push(`only the first ${MAX_EVENTS.toLocaleString("en-US")} day×model×person groups were imported`);
      break;
    }
    // The ID derives from the GROUP, not from the row: re-importing the same period
    // duplicates nothing, and neither does an export regenerated in a different
    // order. The price of that is that re-importing a corrected day keeps the first
    // value, which is the error a cost tool can afford to make, because the opposite
    // would bill twice.
    const id = stableUuid(`csv|${options.projectId}|${b.day}|${b.provider}|${b.model}|${b.endUserId ?? ""}|${b.feature ?? ""}`);
    events.push({
      id,
      // Midday UTC: the invoice is daily, and anchoring at midnight would throw the
      // row into the previous day in any timezone west of here.
      ts: new Date(`${b.day}T12:00:00.000Z`),
      provider: b.provider,
      model: b.model.slice(0, 200),
      operation: "chat",
      inputTokens: b.inputTokens,
      outputTokens: b.outputTokens,
      cachedTokens: b.cachedTokens,
      reasoningTokens: 0,
      cacheWriteTokens: b.cacheWriteTokens,
      // Zero, and it stays zero: no vendor's usage export breaks cache writes
      // out by entry lifetime, so anything else here would be a guess written
      // into a column that looks measured.
      cacheWrite1hTokens: 0,
      // A usage export is already priced by the vendor, and none of them break
      // the billing tier out into a column. Standard is the honest default.
      tier: "standard" as const,
      status: "ok",
      tags: {
        ...(b.endUserId ? { endUserId: b.endUserId.slice(0, 200) } : {}),
        ...(b.feature ? { feature: b.feature.slice(0, 120) } : {}),
        source: "import",
      },
      ...(b.sawCost ? { vendorCostUsd: b.vendorCostUsd } : {}),
    });
  }

  if (events.length === 0 && errors.length === 0) {
    issues.push("no usable rows: every line was missing a date, tokens and cost");
  }
  return { events, mapping, rowsRead, rowsSkipped, issues, errors };
}
