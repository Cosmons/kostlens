import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * THE PRODUCT MUST NOT LOOK MACHINE-WRITTEN.
 *
 * Em dashes, curly quotes and the single-character ellipsis are the most
 * recognisable typographic signature of generated text. Whoever evaluates
 * KostLens reads the landing page, the emails and the screen; whoever one day
 * audits or buys the code reads the rest. This is not fussiness: it is a first
 * impression, and there is no second one.
 *
 * The rule applies to the WHOLE repository rather than to each file's review,
 * because the character gets in by itself. It comes from copy and paste, from the
 * editor's autocorrect, from a snippet of documentation. None of those moments
 * involves anyone asking whether that dash is a hyphen or an em dash.
 *
 * What to use instead: hyphen, straight quote, three dots. Where the em dash was
 * genuinely doing work, a comma or a colon almost always reads better.
 */
const FORBIDDEN = [
  { code: 0x2013, name: "en dash", use: "-" },
  { code: 0x2014, name: "em dash", use: "-" },
  { code: 0x2018, name: "left single quote", use: "'" },
  { code: 0x2019, name: "right single quote", use: "'" },
  { code: 0x201c, name: "left double quote", use: '"' },
  { code: 0x201d, name: "right double quote", use: '"' },
  { code: 0x2026, name: "ellipsis", use: "..." },
] as const;

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

const TEXT_FILE =
  /\.(ts|tsx|js|mjs|cjs|astro|css|md|json|sh|sql|ya?ml|txt|html|py|go|service|example)$/;

/**
 * The list comes from git, not from walking a folder.
 *
 * That way node_modules, build output and everything .gitignore already handles
 * stay out for free, and a new file joins the check without anyone having to
 * remember to register its folder here.
 */
function trackedTextFiles(): string[] {
  const out = execFileSync("git", ["ls-files", "-z"], { cwd: REPO_ROOT, encoding: "utf8" });
  return out.split("\0").filter((f) => f.length > 0 && TEXT_FILE.test(f));
}

describe("repository typography", () => {
  it("has no em dash, curly quote or single-character ellipsis", async () => {
    const pattern = new RegExp(
      "[" + FORBIDDEN.map((f) => "\\u" + f.code.toString(16).padStart(4, "0")).join("") + "]",
    );
    const offenders: string[] = [];

    for (const file of trackedTextFiles()) {
      // This file names the characters by CODE, never literally, so it is not the
      // repository's only offender. It is still skipped for safety: if someone
      // one day pastes an example in here, the test should catch that in review
      // rather than accuse itself and get switched off.
      if (file.endsWith("typography.test.ts")) continue;

      let text: string;
      try {
        text = await readFile(path.join(REPO_ROOT, file), "utf8");
      } catch {
        continue; // a binary or a broken link is not this test's business
      }
      if (!pattern.test(text)) continue;

      text.split(/\r?\n/).forEach((line, i) => {
        for (const f of FORBIDDEN) {
          if (!line.includes(String.fromCharCode(f.code))) continue;
          offenders.push(`${file}:${i + 1} has ${f.name}, use ${JSON.stringify(f.use)}`);
        }
      });
    }

    expect(offenders).toEqual([]);
  });
});
