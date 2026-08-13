import { describe, expect, it } from "vitest";
import { parseOtlpMetrics } from "./otlp.js";

const attr = (key: string, value: string) => ({ key, value: { stringValue: value } });
const NANO = "1753180800000000000"; // 2025-07-22T10:40:00Z

function claudeExport(
  points: { type: string; model: string; value: number }[],
  resource: Record<string, string> = {},
  temporality = 1,
) {
  return {
    resourceMetrics: [
      {
        resource: { attributes: Object.entries(resource).map(([k, v]) => attr(k, v)) },
        scopeMetrics: [
          {
            metrics: [
              {
                name: "claude_code.token.usage",
                sum: {
                  aggregationTemporality: temporality,
                  dataPoints: points.map((p) => ({
                    attributes: [attr("type", p.type), attr("model", p.model)],
                    timeUnixNano: NANO,
                    asInt: String(p.value),
                  })),
                },
              },
            ],
          },
        ],
      },
    ],
  };
}

describe("parseOtlpMetrics - Claude Code", () => {
  it("folds the four token types into ONE event, with the SDK's cache convention", () => {
    const { events, errors } = parseOtlpMetrics(
      claudeExport([
        { type: "input", model: "claude-sonnet-5", value: 1000 },
        { type: "output", model: "claude-sonnet-5", value: 200 },
        { type: "cacheRead", model: "claude-sonnet-5", value: 500 },
        { type: "cacheCreation", model: "claude-sonnet-5", value: 300 },
      ]),
    );

    expect(errors).toEqual([]);
    // Four data points, one window, one model => a single row, not four.
    expect(events).toHaveLength(1);
    const event = events[0]!;
    expect(event.provider).toBe("anthropic");
    expect(event.model).toBe("claude-sonnet-5");
    // input = fresh + cacheRead + cacheCreation (same as the SDK wrappers)
    expect(event.inputTokens).toBe(1800);
    expect(event.outputTokens).toBe(200);
    expect(event.cachedTokens).toBe(500);
    expect(event.ts.toISOString()).toBe("2025-07-22T10:40:00.000Z");
  });

  it("splits by person and by project from resource attributes", () => {
    const { events } = parseOtlpMetrics(
      claudeExport([{ type: "input", model: "claude-sonnet-5", value: 10 }], {
        "user.email": "john@company.com",
        project: "checkout",
        "session.id": "sess-1",
      }),
    );

    expect(events[0]!.tags.endUserId).toBe("john@company.com");
    expect(events[0]!.tags.feature).toBe("checkout");
    expect(events[0]!.tags.sessionId).toBe("sess-1");
  });

  it("falls back to the anonymous user id when e-mail is not exported", () => {
    const { events } = parseOtlpMetrics(
      claudeExport([{ type: "input", model: "claude-sonnet-5", value: 10 }], {
        "user.id": "anon-42",
      }),
    );
    expect(events[0]!.tags.endUserId).toBe("anon-42");
  });

  it("keeps different people on separate rows", () => {
    const payload = claudeExport([{ type: "input", model: "claude-sonnet-5", value: 10 }], {
      "user.email": "a@x.com",
    });
    const other = claudeExport([{ type: "input", model: "claude-sonnet-5", value: 10 }], {
      "user.email": "b@x.com",
    });
    const merged = {
      resourceMetrics: [...payload.resourceMetrics, ...other.resourceMetrics],
    };
    const { events } = parseOtlpMetrics(merged);
    expect(events).toHaveLength(2);
    expect(new Set(events.map((e) => e.tags.endUserId))).toEqual(new Set(["a@x.com", "b@x.com"]));
  });
});

describe("parseOtlpMetrics - idempotency", () => {
  it("gives the SAME id for a re-exported payload, so a retry cannot double count", () => {
    // OTel exporters retry on failure; insertBatch dedupes by id. If the id
    // moved, a retried export would be billed twice.
    const payload = claudeExport(
      [
        { type: "input", model: "claude-sonnet-5", value: 1000 },
        { type: "output", model: "claude-sonnet-5", value: 200 },
      ],
      { "user.email": "john@company.com", "session.id": "sess-9" },
    );

    const first = parseOtlpMetrics(payload);
    const second = parseOtlpMetrics(payload);

    expect(first.events[0]!.id).toBe(second.events[0]!.id);
    expect(first.events[0]!.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-/);
  });

  it("gives DIFFERENT ids to different windows of the same session", () => {
    const one = parseOtlpMetrics(
      claudeExport([{ type: "input", model: "claude-sonnet-5", value: 10 }], {
        "session.id": "sess-9",
      }),
    );
    const later = {
      resourceMetrics: [
        {
          resource: { attributes: [attr("session.id", "sess-9")] },
          scopeMetrics: [
            {
              metrics: [
                {
                  name: "claude_code.token.usage",
                  sum: {
                    aggregationTemporality: 1,
                    dataPoints: [
                      {
                        attributes: [attr("type", "input"), attr("model", "claude-sonnet-5")],
                        timeUnixNano: "1753180860000000000", // +60s
                        asInt: "10",
                      },
                    ],
                  },
                },
              ],
            },
          ],
        },
      ],
    };
    expect(one.events[0]!.id).not.toBe(parseOtlpMetrics(later).events[0]!.id);
  });
});

describe("parseOtlpMetrics - safety", () => {
  it("refuses cumulative temporality instead of reporting an inflated bill", () => {
    const { events, errors } = parseOtlpMetrics(
      claudeExport([{ type: "input", model: "claude-sonnet-5", value: 1000 }], {}, 2),
    );
    expect(events).toHaveLength(0);
    expect(errors[0]).toContain("cumulative");
  });

  it("rejects a payload that is not an OTLP export", () => {
    expect(parseOtlpMetrics({ nope: true }).errors).toEqual(["missing resourceMetrics"]);
  });

  it("accepts an export with no token metric without inventing spend", () => {
    const { events, errors, issues } = parseOtlpMetrics({
      resourceMetrics: [
        {
          resource: { attributes: [] },
          scopeMetrics: [
            { metrics: [{ name: "claude_code.session.count", sum: { dataPoints: [] } }] },
          ],
        },
      ],
    });
    expect(errors).toEqual([]);
    expect(events).toEqual([]);
    expect(issues).toContain("no token usage metric in payload");
  });

  it("ignores zero and negative data points", () => {
    const { events } = parseOtlpMetrics(
      claudeExport([
        { type: "input", model: "claude-sonnet-5", value: 0 },
        { type: "output", model: "claude-sonnet-5", value: -5 },
      ]),
    );
    expect(events).toHaveLength(0);
  });
});

describe("parseOtlpMetrics - GenAI semantic convention (Gemini CLI and anything standard)", () => {
  it("reads the histogram sum and maps the provider from gen_ai.system", () => {
    const { events, errors } = parseOtlpMetrics({
      resourceMetrics: [
        {
          resource: { attributes: [attr("user.email", "dev@company.com"), attr("team", "search")] },
          scopeMetrics: [
            {
              metrics: [
                {
                  name: "gen_ai.client.token.usage",
                  histogram: {
                    aggregationTemporality: 1,
                    dataPoints: [
                      {
                        attributes: [
                          attr("gen_ai.token.type", "input"),
                          attr("gen_ai.system", "gcp.gemini"),
                          attr("gen_ai.request.model", "gemini-3.5-flash"),
                        ],
                        timeUnixNano: NANO,
                        sum: 4321,
                        count: "7",
                      },
                      {
                        attributes: [
                          attr("gen_ai.token.type", "output"),
                          attr("gen_ai.system", "gcp.gemini"),
                          attr("gen_ai.request.model", "gemini-3.5-flash"),
                        ],
                        timeUnixNano: NANO,
                        sum: 765,
                        count: "7",
                      },
                    ],
                  },
                },
              ],
            },
          ],
        },
      ],
    });

    expect(errors).toEqual([]);
    expect(events).toHaveLength(1);
    expect(events[0]!.provider).toBe("google");
    expect(events[0]!.model).toBe("gemini-3.5-flash");
    expect(events[0]!.inputTokens).toBe(4321);
    expect(events[0]!.outputTokens).toBe(765);
    expect(events[0]!.tags.endUserId).toBe("dev@company.com");
    expect(events[0]!.tags.feature).toBe("search");
  });

  it("files an unknown vendor under `other` rather than dropping the spend", () => {
    const { events } = parseOtlpMetrics({
      resourceMetrics: [
        {
          resource: { attributes: [] },
          scopeMetrics: [
            {
              metrics: [
                {
                  name: "gen_ai.client.token.usage",
                  sum: {
                    aggregationTemporality: 1,
                    dataPoints: [
                      {
                        attributes: [
                          attr("gen_ai.system", "some-new-vendor"),
                          attr("gen_ai.request.model", "novo-1"),
                          attr("gen_ai.token.type", "input"),
                        ],
                        timeUnixNano: NANO,
                        asInt: "42",
                      },
                    ],
                  },
                },
              ],
            },
          ],
        },
      ],
    });
    expect(events[0]!.provider).toBe("other");
    expect(events[0]!.inputTokens).toBe(42);
  });
});

describe("warning when the convention changes", () => {
  it("records a token metric we do not know, without breaking the rest", () => {
    // The day Anthropic renames `claude_code.token.usage`, nothing breaks on our
    // side: the payload arrives, it is ignored, we answer 200 and the customer
    // starts seeing zero. This is the only trace that reports it in time.
    const result = parseOtlpMetrics({
      resourceMetrics: [
        {
          resource: { attributes: [{ key: "service.name", value: { stringValue: "claude-code" } }] },
          scopeMetrics: [
            {
              metrics: [
                {
                  name: "claude_code.tokens.consumed_v2",
                  sum: {
                    aggregationTemporality: 1,
                    dataPoints: [
                      {
                        asInt: "999",
                        timeUnixNano: "1784000000000000000",
                        attributes: [{ key: "type", value: { stringValue: "input" } }],
                      },
                    ],
                  },
                },
                // the good metric is still read in the same batch
                {
                  name: "claude_code.token.usage",
                  sum: {
                    aggregationTemporality: 1,
                    dataPoints: [
                      {
                        asInt: "1000",
                        timeUnixNano: "1784000000000000000",
                        attributes: [
                          { key: "type", value: { stringValue: "input" } },
                          { key: "model", value: { stringValue: "claude-sonnet-4-5" } },
                        ],
                      },
                    ],
                  },
                },
              ],
            },
          ],
        },
      ],
    });

    expect(result.unknownMetrics).toEqual(["claude_code.tokens.consumed_v2"]);
    expect(result.events).toHaveLength(1);
    expect(result.errors).toEqual([]);
  });

  it("does not complain about counters we know to be noise", () => {
    const result = parseOtlpMetrics({
      resourceMetrics: [
        {
          resource: { attributes: [] },
          scopeMetrics: [
            {
              metrics: [
                { name: "claude_code.session.count", sum: { aggregationTemporality: 1, dataPoints: [] } },
                { name: "claude_code.commit.count", sum: { aggregationTemporality: 1, dataPoints: [] } },
                { name: "claude_code.pull_request.count", sum: { aggregationTemporality: 1, dataPoints: [] } },
              ],
            },
          ],
        },
      ],
    });

    expect(result.unknownMetrics).toEqual([]);
  });
});
