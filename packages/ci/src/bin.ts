#!/usr/bin/env node
import { runCheck } from "./index.js";

function arg(name: string): string | undefined {
  const idx = process.argv.indexOf(`--${name}`);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

const key = arg("key") ?? process.env.KOSTLENS_KEY;
const maxUsd = Number(arg("max-usd"));

if (!key || !Number.isFinite(maxUsd)) {
  console.error(
    "usage: kostlens-ci --max-usd 5 [--hours 24] [--feature chat] " +
      "[--url https://ingest.kostlens.com] [--key kl_live_...]\n" +
      "the key can also come from the KOSTLENS_KEY env var",
  );
  process.exit(2);
}

try {
  const result = await runCheck({
    url: arg("url") ?? process.env.KOSTLENS_INGEST_URL ?? "https://ingest.kostlens.com",
    key,
    maxUsd,
    hours: Number(arg("hours") ?? 24),
    feature: arg("feature"),
  });
  for (const line of result.lines) console.log(line);
  process.exit(result.ok ? 0 : 1);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(2);
}
