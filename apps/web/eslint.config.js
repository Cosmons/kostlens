import tseslint from "typescript-eslint";
import reactHooks from "eslint-plugin-react-hooks";

/**
 * One rule set, for one class of bug: hooks.
 *
 * This exists because a `useMemo` was added BELOW an early return in
 * Overview.tsx. React counts hooks per render, the loading render returned
 * before reaching it, and the render after it called one hook more than the
 * previous one. Every dashboard died on an error boundary at once, and the diff
 * that caused it looked completely ordinary: a memo placed where the value it
 * needed was already known to exist, which is where anyone would put it.
 *
 * Typecheck cannot see it, because the types are all correct. A test cannot see
 * it without rendering React. This linter can, and it is the tool written for
 * precisely this rule, so it is worth the dependency.
 *
 * DELIBERATELY NOT A STYLE CONFIG. No formatting rules, no import ordering, no
 * opinions about arrow functions. Those generate noise, and noise is how a
 * linter becomes something people pass with `--fix` without reading. The whole
 * job here is to stop the dashboard from going white.
 */
export default tseslint.config(
  { ignores: ["dist/**"] },
  {
    files: ["src/**/*.{ts,tsx}"],
    // Only the PARSER from typescript-eslint, none of its rules. Without it
    // every file fails on the first type annotation; with its recommended set
    // we would inherit a few hundred style opinions nobody asked for.
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
    // The plugin object directly, not the legacy preset: its "recommended"
    // entry still declares plugins as an array of strings, which flat config
    // rejects outright.
    plugins: { "react-hooks": reactHooks },
    rules: {
      // Both are errors and not warnings: a warning in a repo with no linter
      // habit is a message nobody reads.
      "react-hooks/rules-of-hooks": "error",
      /**
       * A stale dependency array in this product does not look like a bug, it
       * looks like the wrong month's money. The screen keeps rendering numbers
       * fetched for a project or a period the user already left.
       */
      "react-hooks/exhaustive-deps": "error",
    },
  },
);
