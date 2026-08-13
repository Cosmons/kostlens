# @kostlens/track

Track every AI call your app makes: tokens, cost, latency, and the tags that
matter (feature, end user), with wrappers that **can never break your app**.

Part of [KostLens](https://kostlens.com), the financial layer for your AI usage.

## Install

```bash
npm install @kostlens/track
```

## Quickstart (2 lines)

```ts
import OpenAI from "openai";
import { KostLens, wrapOpenAI } from "@kostlens/track";

const kl = new KostLens({ apiKey: process.env.KOSTLENS_KEY! });
const openai = wrapOpenAI(new OpenAI(), kl, { tags: { feature: "chat" } });

// Use `openai` exactly as before. Streaming included.
```

Also available: `wrapAnthropic`, `wrapGoogleGenAI`, and `observeStream`.
Any OpenAI-compatible API (Groq, OpenRouter, DeepSeek, Kimi...) works through
`wrapOpenAI`. Pass `provider` to label the real vendor.

## Tag what matters

`endUserId` powers cost-per-customer; `feature` powers cost-per-feature.

`feature` rarely changes, so it goes on the client, wrapped once per module:

```ts
// module level, once
export const openai = wrapOpenAI(new OpenAI(), kl, { tags: { feature: "summarize" } });
```

`endUserId` changes on every request, so it goes on the request:

```ts
import { withTags } from "@kostlens/track";

// in the handler, where you know who the caller is
await withTags({ endUserId: user.id }, async () => {
  await openai.chat.completions.create({ ... });
});
```

Per-request tags merge OVER the wrap-site ones and win on a name clash, so the
`feature` above still applies. They nest, inner over outer. They do not outlive
the block, so a request that throws cannot leak its customer id into the next
one. Concurrent requests never see each other's tags: it is built on
`AsyncLocalStorage`, which follows the `await` chain rather than the clock.

This works for background work too, which is where per-customer cost usually
goes wrong. A nightly job has no request to hang tags on, so its spend lands
with no customer and the accounts that cost the most read as the cheapest:

```ts
for (const account of accounts) {
  await withTags({ endUserId: account.id }, () => summarise(account));
}
```

**Do not wrap the same client twice to change its tags.** Wrapping marks the
client object, so a second wrap hands back the first wrapper with its original
tags. That guard is what stops double wrapping from counting every call twice.
Before `withTags` existed, working around it meant a client per request.

## The sacred rule

The SDK can never break your host app. Network failures, bad keys or KostLens
outages degrade to "some events are lost", never to an exception in your
request path. Events are batched, retried on transient failures, and dropped
(with an `onError` callback) when permanently rejected.

## Options

```ts
new KostLens({
  apiKey: "kl_live_...",
  baseUrl: "https://ingest.kostlens.com", // default; override for self-hosted
  flushIntervalMs: 5000,
  maxBatchSize: 100,
  maxBufferSize: 5000,
  onError: (err) => console.warn("kostlens:", err),
});
```

## Docs

Full documentation: [kostlens.com/docs](https://kostlens.com/docs/)

MIT © KostLens
