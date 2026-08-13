import { costUsd, findPrice } from "./prices.js";
import type { UsageRow } from "./providers.js";

/** Everything the card needs, computed once from the raw day×model rows. */
export interface WrappedStats {
  provider: string;
  days: number;
  totalUsd: number;
  projectedMonthUsd: number;
  inputTokens: number;
  outputTokens: number;
  cachedPct: number;
  dailyUsd: { day: string; usd: number }[];
  priciestDay: { day: string; usd: number } | null;
  topModels: { model: string; usd: number; share: number }[];
  unknownModels: string[];
}

export function computeStats(provider: string, rows: UsageRow[], days: number): WrappedStats {
  const byDay = new Map<string, number>();
  const byModel = new Map<string, number>();
  const unknown = new Set<string>();
  let totalUsd = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens = 0;

  for (const row of rows) {
    inputTokens += row.inputTokens;
    outputTokens += row.outputTokens;
    cachedTokens += row.cachedTokens;

    const price = findPrice(provider, row.model);
    if (!price) {
      unknown.add(row.model);
      continue;
    }
    const usd = costUsd(row, price);
    totalUsd += usd;
    byDay.set(row.day, (byDay.get(row.day) ?? 0) + usd);
    byModel.set(row.model, (byModel.get(row.model) ?? 0) + usd);
  }

  const dailyUsd = [...byDay.entries()]
    .map(([day, usd]) => ({ day, usd }))
    .sort((a, b) => a.day.localeCompare(b.day));
  const priciestDay = dailyUsd.reduce<{ day: string; usd: number } | null>(
    (best, d) => (best === null || d.usd > best.usd ? d : best),
    null,
  );
  const topModels = [...byModel.entries()]
    .map(([model, usd]) => ({ model, usd, share: totalUsd > 0 ? usd / totalUsd : 0 }))
    .sort((a, b) => b.usd - a.usd)
    .slice(0, 3);

  const activeDays = Math.max(dailyUsd.length, 1);
  return {
    provider,
    days,
    totalUsd,
    projectedMonthUsd: (totalUsd / activeDays) * 30,
    inputTokens,
    outputTokens,
    cachedPct: inputTokens > 0 ? (cachedTokens / inputTokens) * 100 : 0,
    dailyUsd,
    priciestDay,
    topModels,
    unknownModels: [...unknown].sort(),
  };
}
