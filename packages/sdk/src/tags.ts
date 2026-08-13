import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Per-request tags, without wrapping a new client for every request.
 *
 * THE PROBLEM THIS SOLVES. Tags used to live only where the client is wrapped.
 * That is right for `feature`, which is decided per module and never changes,
 * and wrong for `endUserId`, which changes on every request. The only way to
 * vary it was to build a fresh client inside the handler, because `isWrapped`
 * deliberately refuses to wrap the same instance twice: a second wrap would
 * report every call once per layer and double the customer's spend.
 *
 * So the guard that stops double counting is the same guard that made
 * per-customer attribution awkward, in the product whose entire promise IS
 * per-customer attribution. A nightly job looping over ten thousand accounts
 * had to construct ten thousand clients.
 *
 * The Go middleware never had this problem, because Go carries a request
 * context and `ContextWithTags` rides on it. This is that same idea for
 * TypeScript, using AsyncLocalStorage, which survives `await` the way the
 * context does.
 *
 *   for (const account of accounts) {
 *     await withTags({ endUserId: account.id }, async () => {
 *       await openai.chat.completions.create(...);   // module-level client
 *     });
 *   }
 *
 * MERGE ORDER matches Go exactly: the per-request tags go on top of the ones
 * given at the wrap site and win on a key collision. `feature` set once at the
 * wrap site therefore survives, while `endUserId` set here overrides anything
 * static with the same name.
 *
 * NESTING merges too, inner over outer, so a handler can set `endUserId` and
 * an inner block can add `feature` without either erasing the other.
 *
 * WHAT THIS COSTS, said out loud. The import is static, so from here on the
 * package needs a runtime with async_hooks. That is Node, which is what tsup
 * already targets (`node18`) and what package.json already declares
 * (`engines.node >= 18`). A browser bundle would now fail to build, but the
 * browser was never a real target: nobody puts an ingest key and a provider
 * key in a browser, whatever the defensive `unref` and `randomUUID` guards in
 * client.ts suggest. The failure is loud, at somebody's build, rather than
 * quiet at runtime, which is the half of the sacred rule that matters.
 *
 * The first draft of this note also promised Deno, Bun, Workers and Edge. It
 * was written from memory and then contradicted by the build itself: esbuild
 * rewrites `node:async_hooks` to bare `async_hooks` for `platform: node`, and
 * `external` does not stop it. Node resolves both spellings; the others were
 * never tested here, so the claim came out rather than the prefix going in.
 */
export type Tags = Record<string, string | undefined>;

const ambient = new AsyncLocalStorage<Tags>();

/**
 * Runs `fn` with `tags` attached to every tracked call it makes, including
 * anything it awaits. Returns whatever `fn` returns, so an async function
 * stays awaitable and a sync one stays sync.
 */
export function withTags<T>(tags: Tags, fn: () => T): T {
  return ambient.run({ ...ambient.getStore(), ...tags }, fn);
}

/**
 * The tags a call should actually carry: the wrap-site ones with the ambient
 * ones on top.
 *
 * Called at CALL time and never at wrap time, which is the whole point: the
 * ambient store only has a value inside `withTags`, and the wrapper is
 * normally built long before any request arrives.
 *
 * Returns the wrap-site object untouched when nothing is ambient, so the
 * common path allocates nothing.
 */
export function resolveTags(atWrapSite: Tags | undefined): Tags | undefined {
  const perRequest = ambient.getStore();
  if (perRequest === undefined) return atWrapSite;
  return { ...atWrapSite, ...perRequest };
}
