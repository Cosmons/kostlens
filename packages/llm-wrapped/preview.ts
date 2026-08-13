// Dev-only preview: `yarn workspace llm-wrapped exec tsx preview.ts`
import { computeStats } from "./src/stats.js";
import { renderCard } from "./src/render.js";
import type { UsageRow } from "./src/providers.js";

const rows: UsageRow[] = [];
const models = [
  { model: "gpt-5.6-terra", scale: 9 },
  { model: "gpt-4o-mini", scale: 3 },
  { model: "gpt-5.6-luna", scale: 2 },
];
for (let d = 1; d <= 30; d++) {
  const day = `2026-06-${String(d).padStart(2, "0")}`;
  const wave = 1 + 0.5 * Math.sin(d / 3) + (d === 22 ? 2.4 : 0);
  for (const m of models) {
    rows.push({
      day,
      model: m.model,
      inputTokens: Math.round(1_200_000 * m.scale * wave),
      outputTokens: Math.round(140_000 * m.scale * wave),
      cachedTokens: Math.round(420_000 * m.scale * wave),
    });
  }
}

const strip = process.argv.includes("--no-ansi");
for (const line of renderCard(computeStats("openai", rows, 30))) {
  console.log(strip ? line.replace(/\[[0-9;]*m/g, "") : line);
}
