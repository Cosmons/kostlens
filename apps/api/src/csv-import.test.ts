import { describe, expect, it } from "vitest";
import { parseUsageCsv } from "./csv-import.js";

const opts = { projectId: "11111111-1111-4111-8111-111111111111", provider: "other" };

describe("parseUsageCsv", () => {
  it("reads an OpenAI-style export (snake_case, split tokens)", () => {
    const csv = [
      "date,model,user_email,input_tokens,output_tokens",
      "2026-07-01,gpt-4o,ana@company.com,100000,20000",
      "2026-07-02,gpt-4o,bruno@company.com,50000,10000",
    ].join("\n");
    const r = parseUsageCsv(csv, { ...opts, provider: "openai" });

    expect(r.errors).toEqual([]);
    expect(r.events).toHaveLength(2);
    expect(r.events[0]).toMatchObject({
      provider: "openai",
      model: "gpt-4o",
      inputTokens: 100000,
      outputTokens: 20000,
    });
    expect(r.events[0]!.tags.endUserId).toBe("ana@company.com");
    expect(r.mapping).toMatchObject({ day: "date", model: "model", endUser: "user_email" });
  });

  /**
   * Both of these came out of running OpenAI's real completions export through
   * the parser on 05/08/2026, and reading the mapping the screen printed back.
   */
  it("does not read UNcached tokens as cached, which would understate the bill", () => {
    const csv = [
      "start_time_iso,model,user_id,input_cached_tokens,input_uncached_tokens,output_tokens",
      "2026-08-05,gpt-4o-mini,cus_1,400,600,200",
    ].join("\n");
    const r = parseUsageCsv(csv, { ...opts, provider: "openai" });

    // "un-cached tokens" contains "cached tokens". It used to match, and cached
    // tokens bill at a discount, so the import came out cheaper than the invoice.
    expect(r.events[0]!.cachedTokens).toBe(400);
    expect(r.mapping.cachedTokens).toBe("input_cached_tokens");
  });

  it("uses the total column instead of adding it to its own parts", () => {
    // OpenAI's completions export, header trimmed to the columns that matter.
    // input_tokens is the whole thing; cached/uncached and text/audio/image are
    // two different decompositions OF it. Adding all three recorded 186 input
    // for 62 real, and 1270 output for 635: slightly over double the bill.
    const csv = [
      [
        "start_time_iso,model,user_id",
        "input_tokens,input_cached_tokens,input_uncached_tokens,input_text_tokens,input_audio_tokens",
        "output_tokens,output_text_tokens,output_audio_tokens",
      ].join(","),
      "2026-08-05,gpt-4o-mini,cus_1,62,0,62,62,0,635,635,0",
    ].join("\n");
    const r = parseUsageCsv(csv, { ...opts, provider: "openai" });

    expect(r.events[0]).toMatchObject({ inputTokens: 62, outputTokens: 635, cachedTokens: 0 });
    expect(r.mapping.inputTokens).toBe("input_tokens");
    expect(r.mapping.outputTokens).toBe("output_tokens");
  });

  it("still ADDS the parts up when the file has no total, which is Anthropic's shape", () => {
    // No plain "input tokens" column anywhere: the four pieces ARE the input,
    // and taking one of them would record less than half the real usage.
    const csv = [
      "date,model,usage_input_tokens_no_cache,usage_input_tokens_cache_write_5m,usage_input_tokens_cache_read,output_tokens",
      "2026-08-05,claude-sonnet-5,1000,200,800,500",
    ].join("\n");
    const r = parseUsageCsv(csv, { ...opts, provider: "anthropic" });

    expect(r.events[0]!.inputTokens).toBe(2000);
    expect(r.events[0]!.outputTokens).toBe(500);
  });

  it("does not mistake service_tier for the provider column", () => {
    const csv = [
      "start_time_iso,model,service_tier,input_tokens,output_tokens",
      "2026-08-05,gpt-4o-mini,default,1000,200",
    ].join("\n");
    const r = parseUsageCsv(csv, { ...opts, provider: "openai" });

    // service_tier holds default/flex/priority. Claiming it as the provider made
    // the file declare itself billed by "default", and nothing priced.
    expect(r.mapping.provider).toBeUndefined();
    expect(r.events[0]!.provider).toBe("openai");
  });

  it("reads a spreadsheet-style export (Title Case, spaces, dollar sign)", () => {
    const csv = [
      "Usage Date,Member,Product,Total Cost (USD)",
      "07/15/2026,carla@company.com,Windsurf Pro,$12.50",
      "07/16/2026,carla@company.com,Windsurf Pro,$3.25",
    ].join("\n");
    const r = parseUsageCsv(csv, { ...opts, provider: "other" });

    expect(r.errors).toEqual([]);
    expect(r.events).toHaveLength(2);
    // the vendor's amount travels for the route to decide: resellers add margin
    expect(r.events[0]).toMatchObject({ vendorCostUsd: 12.5 });
    expect(r.events[0]!.tags.endUserId).toBe("carla@company.com");
  });

  it("accepts semicolons with decimal commas (European export)", () => {
    // An English header saved with the European separator: the common case, because
    // that is how Excel exports for anyone in Europe.
    const csv = ["Date;Model;User;Cost", "2026-07-03;claude-sonnet-4-5;duda@company.com;1.234,56"].join("\n");
    const r = parseUsageCsv(csv, { ...opts, provider: "anthropic" });

    expect(r.errors).toEqual([]);
    expect(r.events[0]!.vendorCostUsd).toBeCloseTo(1234.56, 2);
  });

  it("does not misalign a row with a comma inside quotes", () => {
    // A naive split would throw the cost into the wrong column and attribute spend to
    // the wrong person, silently, which is the worst way to be wrong.
    const csv = [
      "date,project,user,cost",
      '2026-07-04,"Acme, Inc - checkout",erik@company.com,9.99',
    ].join("\n");
    const r = parseUsageCsv(csv, opts);

    expect(r.events).toHaveLength(1);
    expect(r.events[0]!.tags.feature).toBe("Acme, Inc - checkout");
    expect(r.events[0]!.vendorCostUsd).toBe(9.99);
    expect(r.events[0]!.tags.endUserId).toBe("erik@company.com");
  });

  it("sums the same day/model/person into a single row", () => {
    const csv = [
      "date,model,email,input tokens,output tokens",
      "2026-07-05,gpt-4o,ana@company.com,1000,100",
      "2026-07-05,gpt-4o,ana@company.com,2000,200",
      "2026-07-05,gpt-4o,bruno@company.com,500,50",
    ].join("\n");
    const r = parseUsageCsv(csv, { ...opts, provider: "openai" });

    expect(r.events).toHaveLength(2);
    const ana = r.events.find((e) => e.tags.endUserId === "ana@company.com")!;
    expect(ana.inputTokens).toBe(3000);
    expect(ana.outputTokens).toBe(300);
  });

  it("gives the SAME id to the same group, so re-importing never doubles the bill", () => {
    const csv = "date,model,email,input tokens\n2026-07-06,gpt-4o,ana@company.com,1000";
    const a = parseUsageCsv(csv, { ...opts, provider: "openai" });
    // the same period, exported again with a different order and row split
    const b = parseUsageCsv(
      "date,model,email,input tokens\n2026-07-06,gpt-4o,ana@company.com,600\n2026-07-06,gpt-4o,ana@company.com,400",
      { ...opts, provider: "openai" },
    );
    expect(a.events[0]!.id).toBe(b.events[0]!.id);
  });

  it("separates by project, so one customer never collides with another", () => {
    const csv = "date,model,email,input tokens\n2026-07-06,gpt-4o,ana@company.com,1000";
    const a = parseUsageCsv(csv, { ...opts, provider: "openai" });
    const b = parseUsageCsv(csv, { ...opts, projectId: "22222222-2222-4222-8222-222222222222", provider: "openai" });
    expect(a.events[0]!.id).not.toBe(b.events[0]!.id);
  });

  it("rejects a file with no date, saying what it looked for", () => {
    const r = parseUsageCsv("model,tokens\ngpt-4o,100", opts);
    expect(r.events).toEqual([]);
    expect(r.errors[0]).toMatch(/no date column/);
  });

  it("rejects a file with nothing to measure", () => {
    const r = parseUsageCsv("date,model\n2026-07-01,gpt-4o", opts);
    expect(r.errors[0]).toMatch(/no token or cost column/);
  });

  it("skips a dateless row instead of piling everything onto the upload day", () => {
    const csv = [
      "date,model,input tokens",
      "2026-07-07,gpt-4o,1000",
      ",gpt-4o,9999",
      "total,,10999",
    ].join("\n");
    const r = parseUsageCsv(csv, { ...opts, provider: "openai" });

    expect(r.events).toHaveLength(1);
    expect(r.rowsSkipped).toBe(2);
    expect(r.events[0]!.inputTokens).toBe(1000);
  });

  it("uses the provider column when the file has one, since whoever bills sets the price", () => {
    const csv = [
      "date,provider,model,input tokens",
      "2026-07-08,bedrock,claude-sonnet-4-5,1000",
      "2026-07-08,openai,gpt-4o,1000",
    ].join("\n");
    const r = parseUsageCsv(csv, { ...opts, provider: "anthropic" });

    expect(r.events.map((e) => e.provider).sort()).toEqual(["bedrock", "openai"]);
  });

  it("falls back to the vendor picked on screen when the column is absent", () => {
    const r = parseUsageCsv("date,model,input tokens\n2026-07-09,windsurf-model,1000", {
      ...opts,
      provider: "other",
    });
    expect(r.events[0]!.provider).toBe("other");
  });

  it("total tokens only: counted as input, inventing no split", () => {
    // Guessing 70/30 between input and output would change the cost, because they are
    // priced differently. A conservative number beats an invented one.
    const r = parseUsageCsv("date,model,total tokens\n2026-07-10,gpt-4o,5000", {
      ...opts,
      provider: "openai",
    });
    expect(r.events[0]).toMatchObject({ inputTokens: 5000, outputTokens: 0 });
  });

  it("survives a BOM, CRLF and an upper-case header", () => {
    const csv = "﻿DATE,MODEL,INPUT_TOKENS\r\n2026-07-11,gpt-4o,1000\r\n";
    const r = parseUsageCsv(csv, { ...opts, provider: "openai" });
    expect(r.errors).toEqual([]);
    expect(r.events).toHaveLength(1);
  });

  it("marks the source, so it stays separable from SDK traffic", () => {
    const r = parseUsageCsv("date,model,input tokens\n2026-07-12,gpt-4o,1000", {
      ...opts,
      provider: "openai",
    });
    expect(r.events[0]!.tags.source).toBe("import");
  });

  it("an empty file and a header-only file do not blow up", () => {
    expect(parseUsageCsv("", opts).errors).toEqual(["empty file"]);
    expect(parseUsageCsv("date,model,cost", opts).errors[0]).toMatch(/no data rows/);
  });

  it("accepts a manual mapping when the header is unrecognisable", () => {
    // An export in another language, or a column with the tool's own name for it.
    // Without this valve, "covers any file" would be a lie.
    const csv = ["Datum;Modell;Benutzer;Kosten", "2026-07-13;claude-sonnet-4-5;duda@company.com;1.234,56"].join("\n");

    const withoutMapping = parseUsageCsv(csv, { ...opts, provider: "anthropic" });
    // and the error has to say which columns the file HAS, or there is no mapping it
    expect(withoutMapping.errors[0]).toMatch(/Datum, Modell, Benutzer, Kosten/);

    const withMapping = parseUsageCsv(csv, {
      ...opts,
      provider: "anthropic",
      columns: { day: "Datum", model: "Modell", endUser: "Benutzer", costUsd: "Kosten" },
    });
    expect(withMapping.errors).toEqual([]);
    expect(withMapping.events[0]!.vendorCostUsd).toBeCloseTo(1234.56, 2);
    expect(withMapping.events[0]!.tags.endUserId).toBe("duda@company.com");
  });

  it("reports a manually mapped column that the file does not have", () => {
    const r = parseUsageCsv("date,model,cost\n2026-07-14,gpt-4o,1.00", {
      ...opts,
      columns: { endUser: "Column That Does Not Exist" },
    });
    expect(r.issues).toContain('column "Column That Does Not Exist" is not in this file');
    expect(r.errors).toEqual([]); // the rest of the file still counts
  });
});

describe("one column serves one role only", () => {
  it("does not let 'totalTokens' swallow the input column", () => {
    const r = parseUsageCsv("date,model,input_tokens,output_tokens\n2026-07-15,gpt-4o,1000,200", {
      projectId: "11111111-1111-4111-8111-111111111111",
      provider: "openai",
    });
    expect(r.mapping.inputTokens).toBe("input_tokens");
    expect(r.mapping.totalTokens).toBeUndefined();
  });

  it("ignores 'tokens' when an input column was already identified", () => {
    // With input AND total present, counting both would double the bill. The total
    // only comes into play when there is neither input nor output.
    const r = parseUsageCsv("date,model,input tokens,tokens\n2026-07-16,gpt-4o,1000,1500", {
      projectId: "11111111-1111-4111-8111-111111111111",
      provider: "openai",
    });
    expect(r.mapping.inputTokens).toBe("input tokens");
    expect(r.mapping.totalTokens).toBeUndefined();
    expect(r.events[0]!.inputTokens).toBe(1000);
  });
});

describe("REAL vendor files", () => {
  const projectId = "11111111-1111-4111-8111-111111111111";

  it("Anthropic: sums ALL FOUR input columns, not just the first", () => {
    // Header copied from a real export out of Anthropic's console (July 2026). Before
    // this fix, a file with 2.45M of input was recorded as 1.2M, less than half,
    // silently, in a cost tool.
    const csv = [
      "usage_date_utc,model_version,api_key,workspace,usage_type,context_window,usage_input_tokens_no_cache,usage_input_tokens_cache_write_5m,usage_input_tokens_cache_write_1h,usage_input_tokens_cache_read,usage_output_tokens,web_search_count,inference_geo,speed",
      "2026-07-15,claude-sonnet-4-5,key_abc,Engineering,messages,200000,1200000,300000,50000,900000,180000,0,us,standard",
    ].join("\n");
    const r = parseUsageCsv(csv, { projectId, provider: "anthropic" });

    expect(r.errors).toEqual([]);
    expect(r.events).toHaveLength(1);
    // 1,200,000 + 300,000 + 50,000 + 900,000
    expect(r.events[0]!.inputTokens).toBe(2_450_000);
    expect(r.events[0]!.outputTokens).toBe(180_000);
    // a cache read counts in the TOTAL input and also in the discounted part
    expect(r.events[0]!.cachedTokens).toBe(900_000);
    // Anthropic's workspace becomes the breakdown dimension
    expect(r.events[0]!.tags.feature).toBe("Engineering");
    // and the preview has to SHOW that it summed, or nobody can check
    expect(r.mapping.inputTokens).toContain("+");
    expect(r.mapping.inputTokens).toContain("cache_read");
  });

  it("Anthropic: there is no person column, and we invent none", () => {
    const csv = [
      "usage_date_utc,model_version,api_key,workspace,usage_input_tokens_no_cache,usage_output_tokens",
      "2026-07-15,claude-sonnet-4-5,key_abc,Engineering,1000,100",
    ].join("\n");
    const r = parseUsageCsv(csv, { projectId, provider: "anthropic" });
    // `api_key` is NOT a person. Per-person cost does not exist in this export, and
    // pretending it does would be worse than its absence.
    expect(r.events[0]!.tags.endUserId).toBeUndefined();
    expect(r.mapping.endUser).toBeUndefined();
  });

  it("OpenAI: the export's start_time becomes the day", () => {
    // OpenAI's export names the date start_time (epoch) plus start_time_iso.
    const csv = [
      "start_time,end_time,start_time_iso,end_time_iso,model,input_tokens,output_tokens",
      "1784073600,1784160000,2026-07-15T00:00:00+00:00,2026-07-16T00:00:00+00:00,gpt-4o,900000,120000",
    ].join("\n");
    const r = parseUsageCsv(csv, { projectId, provider: "openai" });

    expect(r.errors).toEqual([]);
    expect(r.events[0]!.ts.toISOString().slice(0, 10)).toBe("2026-07-15");
    expect(r.events[0]!.inputTokens).toBe(900_000);
  });

  it("an export with no usage at all: rejected, saying what the file does have", () => {
    // This is what came back from the account with no usage: time headers and nothing else.
    const csv = [
      "start_time,end_time,start_time_iso,end_time_iso",
      "1784073600,1784160000,2026-07-15T00:00:00+00:00,2026-07-16T00:00:00+00:00",
    ].join("\n");
    const r = parseUsageCsv(csv, { projectId, provider: "openai" });
    expect(r.errors.join(" ")).toMatch(/no token or cost column/);
    expect(r.errors.join(" ")).toMatch(/start_time/);
  });

  it("total tokens does not stack on top of already identified input and output", () => {
    // A file with input, output AND total would count everything twice.
    const csv = [
      "date,model,input tokens,output tokens,total tokens",
      "2026-07-15,gpt-4o,1000,200,1200",
    ].join("\n");
    const r = parseUsageCsv(csv, { projectId, provider: "openai" });
    expect(r.events[0]!.inputTokens).toBe(1000);
    expect(r.events[0]!.outputTokens).toBe(200);
    expect(r.mapping.totalTokens).toBeUndefined();
  });

  it("reads Anthropic's REAL export header, cache writes included", () => {
    /**
     * The header below is copied character for character from a file exported
     * out of the Anthropic Console, not reconstructed from memory. That matters:
     * every other case in this file was written from what we expected an export
     * to look like, and running the real one found a bug none of them could.
     *
     * Anthropic splits input across FOUR columns, and two of them are cache
     * WRITES, which cost 1.25x and 2x the plain input rate. All four were being
     * folded into inputTokens and priced as plain input, so any import carrying
     * cache writes came out UNDER the real bill. Understating is the direction
     * that costs trust: the customer checks our total against their invoice,
     * ours is lower, and the invoice is the one that is right.
     *
     * The three assertions that matter are the last three, and they overlap on
     * purpose: 210k input is everything that was SENT, 86k of it was read from
     * cache and is discounted, 4k of it was written to cache and is surcharged.
     */
    const csv = [
      "usage_date_utc,model_version,api_key,workspace,usage_type,context_window," +
        "usage_input_tokens_no_cache,usage_input_tokens_cache_write_5m," +
        "usage_input_tokens_cache_write_1h,usage_input_tokens_cache_read," +
        "usage_output_tokens,web_search_count,inference_geo,speed",
      "2026-08-01,claude-opus-4-5,sk-ant-xxxx,default,standard,200000," +
        "120000,4000,0,86000,3500,0,us,standard",
    ].join("\n");
    const r = parseUsageCsv(csv, { projectId, provider: "anthropic" });

    expect(r.mapping.day).toBe("usage_date_utc");
    expect(r.mapping.model).toBe("model_version");
    // The workspace is the closest thing their export has to a feature tag.
    expect(r.mapping.feature).toBe("workspace");

    const e = r.events[0]!;
    expect(e.model).toBe("claude-opus-4-5");
    expect(e.inputTokens).toBe(210_000);
    expect(e.cachedTokens).toBe(86_000);
    expect(e.cacheWriteTokens).toBe(4_000);
    expect(e.outputTokens).toBe(3_500);
  });

  it("does not mistake a cache WRITE column for a cache READ", () => {
    // They are priced in opposite directions: a read is a tenth of the input
    // rate, a write is more than the input rate. Swapping them turns a discount
    // into a surcharge and back.
    const csv = [
      "date,model,input tokens,cache write tokens,output tokens",
      "2026-07-15,claude-opus-4-5,1000,400,200",
    ].join("\n");
    const r = parseUsageCsv(csv, { projectId, provider: "anthropic" });
    expect(r.events[0]!.cacheWriteTokens).toBe(400);
    expect(r.events[0]!.cachedTokens).toBe(0);
  });
});
