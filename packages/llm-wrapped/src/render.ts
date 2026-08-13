import type { WrappedStats } from "./stats.js";

/**
 * The card. ANSI-colored box, screenshot-friendly on dark terminals -
 * the whole point is that people paste this in Slack/X/Reddit.
 */

const ESC = "[";
const RESET = `${ESC}0m`;
const BOLD = `${ESC}1m`;
const DIM = `${ESC}2m`;
const CYAN = `${ESC}36m`;
const GREEN = `${ESC}32m`;
const YELLOW = `${ESC}33m`;
const MAGENTA = `${ESC}35m`;

const WIDTH = 56; // inner width
const SPARK = "▁▂▃▄▅▆▇█";

const stripAnsi = (s: string) => s.replace(/\[[0-9;]*m/g, "");
const pad = (s: string) => {
  const plain = stripAnsi(s);
  // Emoji render as two terminal cells but count as one code point.
  const wide = (plain.match(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu) ?? []).length;
  return s + " ".repeat(Math.max(0, WIDTH - plain.length - wide));
};

export const usd = (n: number) =>
  "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export const compactTokens = (n: number) => {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(n);
};

export function sparkline(values: number[], slots = 30): string {
  if (values.length === 0) return SPARK[0]!.repeat(slots);
  const take = values.slice(-slots);
  const max = Math.max(...take, 1e-9);
  const line = take
    .map((v) => SPARK[Math.min(SPARK.length - 1, Math.round((v / max) * (SPARK.length - 1)))]!)
    .join("");
  return line.padStart(Math.min(slots, Math.max(take.length, 1)), SPARK[0]!);
}

const prettyDay = (day: string) =>
  new Date(`${day}T12:00:00Z`).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });

export function renderCard(stats: WrappedStats): string[] {
  const rows: string[] = [];
  const line = (s = "") => rows.push(`│ ${pad(s)} │`);

  rows.push(`┌${"─".repeat(WIDTH + 2)}┐`);
  line(`${BOLD}${CYAN}✨ YOUR AI SPEND - WRAPPED ✨${RESET}`);
  line(`${DIM}${stats.provider} · last ${stats.days} days · list prices Jul 2026${RESET}`);
  line();
  line(`Total spend       ${BOLD}${usd(stats.totalUsd)}${RESET}`);
  line(`Projected month   ${usd(stats.projectedMonthUsd)}`);
  line(
    `Tokens            ${compactTokens(stats.inputTokens)} in · ${compactTokens(stats.outputTokens)} out`,
  );
  line(`Cache hits        ${GREEN}${stats.cachedPct.toFixed(0)}% of input${RESET}`);
  line();
  line(`${CYAN}${sparkline(stats.dailyUsd.map((d) => d.usd))}${RESET}  ${DIM}daily spend${RESET}`);
  if (stats.priciestDay) {
    line(
      `Priciest day      ${YELLOW}${prettyDay(stats.priciestDay.day)} - ${usd(stats.priciestDay.usd)}${RESET}`,
    );
  }
  line();
  line(`${BOLD}Top models${RESET}`);
  const maxUsd = Math.max(...stats.topModels.map((m) => m.usd), 1e-9);
  stats.topModels.forEach((m, i) => {
    const bar = "█".repeat(Math.max(1, Math.round((m.usd / maxUsd) * 14)));
    const name = m.model.length > 20 ? `${m.model.slice(0, 19)}...` : m.model;
    line(
      `${i + 1}. ${name.padEnd(20)} ${MAGENTA}${bar.padEnd(14)}${RESET} ${usd(m.usd)} ${DIM}(${Math.round(m.share * 100)}%)${RESET}`,
    );
  });
  if (stats.topModels.length === 0) line(`${DIM}no priced usage found in this window${RESET}`);
  if (stats.unknownModels.length > 0) {
    line();
    line(
      `${DIM}not priced (unknown models): ${stats.unknownModels.slice(0, 3).join(", ")}${stats.unknownModels.length > 3 ? "..." : ""}${RESET}`,
    );
  }
  line();
  line(`${BOLD}Who do these tokens belong to?${RESET}`);
  line(`Per-customer costs, alerts & budgets → ${CYAN}kostlens.com${RESET}`);
  rows.push(`└${"─".repeat(WIDTH + 2)}┘`);
  return rows;
}
