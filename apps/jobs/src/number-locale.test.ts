import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * A NUMBER ON AN ENGLISH SCREEN MUST NOT BE SPELLED BY THE MACHINE THAT RAN.
 *
 * `(1944).toLocaleString()` with no argument takes the locale from wherever it
 * happens to execute. On the server that is the VPS, on the dashboard it is
 * whoever opened the tab. So the same page reads "1,944" here and "1.944"
 * there, on a site written in English, decided by an environment variable
 * nobody set on purpose.
 *
 * It is not hypothetical. It shipped twice this month, and the second time on
 * the same screen as `usd()`, which does pass a locale: a Brazilian browser saw
 * "$1,234.56" and "1.944 events" side by side, one number with a comma and one
 * with a dot, both correct according to their own rule.
 *
 * WHAT TO WRITE INSTEAD: on the dashboard, `compact()` or `usd()` from lib/api,
 * which exist so the decision lives in one file. Anywhere else, pass "en-US".
 *
 * A LINTER CANNOT DO THIS ONE, which is why it is here and not in an eslint
 * config. Most of the landing is `.astro`, and parsing that needs a plugin and
 * a dependency to check a single call shape. The repository already reads every
 * tracked text file for the typography rule, so this costs nothing and covers
 * the file types eslint would not see.
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const SOURCE_FILE = /\.(ts|tsx|js|mjs|cjs|astro)$/;
/** `.toLocaleString()` with an empty argument list, and nothing else. */
const BARE_CALL = /\.toLocaleString\(\s*\)/;

function trackedSourceFiles(): string[] {
  const out = execFileSync("git", ["ls-files", "-z"], { cwd: REPO_ROOT, encoding: "utf8" });
  return out.split("\0").filter((f) => f.length > 0 && SOURCE_FILE.test(f));
}

describe("number formatting", () => {
  it("never leaves the thousands separator to the machine's locale", async () => {
    const offenders: string[] = [];

    for (const file of trackedSourceFiles()) {
      // Names the call shape in a regex and in prose, so it would otherwise be
      // the repository's only offender.
      if (file.endsWith("number-locale.test.ts")) continue;

      let text: string;
      try {
        text = await readFile(path.join(REPO_ROOT, file), "utf8");
      } catch {
        continue;
      }
      if (!BARE_CALL.test(text)) continue;

      text.split(/\r?\n/).forEach((line, i) => {
        if (BARE_CALL.test(line)) {
          offenders.push(`${file}:${i + 1} formats a number with no locale`);
        }
      });
    }

    expect(offenders).toEqual([]);
  });
});
