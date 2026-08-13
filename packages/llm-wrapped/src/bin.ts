#!/usr/bin/env node
import { createInterface } from "node:readline/promises";
import { fetchAnthropicUsage, fetchOpenAIUsage, HttpError } from "./providers.js";
import { computeStats } from "./stats.js";
import { loadLivePrices } from "./prices.js";
import { renderCard } from "./render.js";

function arg(name: string): string | undefined {
  const idx = process.argv.indexOf(`--${name}`);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

let key = arg("key") ?? process.env.OPENAI_ADMIN_KEY ?? process.env.ANTHROPIC_ADMIN_KEY;

if (!key && process.stdin.isTTY) {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  console.log("llm-wrapped needs a provider ADMIN key (read-only usage access).");
  console.log("OpenAI: platform.openai.com → Settings → Organization → Admin keys");
  console.log("Anthropic: console.anthropic.com → Settings → Admin keys\n");
  const answer = rl.question("Paste your admin key: ");
  // Mute the echo right after the prompt is written: a pasted admin key must
  // not end up in the terminal scrollback or a screen recording.
  (rl as unknown as { _writeToOutput: (chunk: string) => void })._writeToOutput = () => {};
  key = (await answer).trim();
  rl.close();
  process.stdout.write("\n");
}

if (!key) {
  console.error(
    "usage: npx llm-wrapped [--key sk-admin-...] [--provider openai|anthropic] [--days 30]\n" +
      "or set OPENAI_ADMIN_KEY / ANTHROPIC_ADMIN_KEY",
  );
  process.exit(2);
}

const provider = arg("provider") ?? (key.startsWith("sk-ant-") ? "anthropic" : "openai");
const days = Math.min(Math.max(Number(arg("days") ?? 30), 1), 90);
const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

try {
  // Best effort, in parallel with the usage call: if it fails we still
  // print a card, just priced from the embedded snapshot.
  const [rows] = await Promise.all([
    provider === "anthropic"
      ? await fetchAnthropicUsage(fetch, key, since)
      : await fetchOpenAIUsage(fetch, key, since),
    loadLivePrices(),
  ]);
  const stats = computeStats(provider, rows, days);
  console.log();
  for (const line of renderCard(stats)) console.log(line);
  console.log();
  process.exit(0);
} catch (error) {
  if (error instanceof HttpError && (error.status === 401 || error.status === 403)) {
    console.error(
      "That key was rejected. This tool needs an ADMIN key (org-level, read-only\n" +
        "usage access) - a regular project API key won't work.",
    );
    process.exit(1);
  }
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
