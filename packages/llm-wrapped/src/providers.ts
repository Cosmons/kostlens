/**
 * Admin usage-API readers, intentionally duplicated from
 * @kostlens/connectors so this package stays dependency-free and
 * standalone-publishable. Same tolerant shapes, same conventions.
 */

export interface UsageRow {
  day: string; // YYYY-MM-DD
  model: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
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

export async function fetchOpenAIUsage(
  fetchFn: typeof fetch,
  adminKey: string,
  startTime: Date,
): Promise<UsageRow[]> {
  const rows: UsageRow[] = [];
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
    if (!res.ok) throw new HttpError("OpenAI usage API", res.status);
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

interface AnthropicUsagePage {
  data?: {
    starting_at?: string;
    results?: {
      model?: string | null;
      uncached_input_tokens?: number;
      cache_read_input_tokens?: number;
      cache_creation_input_tokens?: number;
      output_tokens?: number;
    }[];
  }[];
  has_more?: boolean;
  next_page?: string | null;
}

export async function fetchAnthropicUsage(
  fetchFn: typeof fetch,
  adminKey: string,
  startTime: Date,
): Promise<UsageRow[]> {
  const rows: UsageRow[] = [];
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
    if (!res.ok) throw new HttpError("Anthropic usage API", res.status);
    const body = (await res.json()) as AnthropicUsagePage;

    for (const bucket of body.data ?? []) {
      const day = (bucket.starting_at ?? "").slice(0, 10);
      for (const result of bucket.results ?? []) {
        const cacheRead = result.cache_read_input_tokens ?? 0;
        const cacheCreation = result.cache_creation_input_tokens ?? 0;
        rows.push({
          day,
          model: result.model ?? "unknown",
          inputTokens: (result.uncached_input_tokens ?? 0) + cacheRead + cacheCreation,
          outputTokens: result.output_tokens ?? 0,
          cachedTokens: cacheRead,
        });
      }
    }
    page = body.has_more ? (body.next_page ?? null) : null;
  } while (page);

  return rows;
}

export class HttpError extends Error {
  constructor(
    api: string,
    public status: number,
  ) {
    super(`${api}: HTTP ${status}`);
  }
}
