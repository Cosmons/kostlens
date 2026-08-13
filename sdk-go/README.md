# kostlens (Go SDK)

Track every AI call your service makes: tokens, cost, latency, and the tags
that matter (feature, end user), with a middleware designed so it can't break
your app.

Part of [KostLens](https://kostlens.com), the financial layer for your AI usage.

## Install

```bash
go get github.com/kostlens/sdks/go
```

## Quickstart

In Go there is no monkey-patching, so the SDK is an `http.RoundTripper`. The
official `openai-go`, `anthropic-sdk-go` and Google genai clients all accept a
custom `*http.Client`, so one wrapper observes every call:

```go
import (
    "os"

    kostlens "github.com/kostlens/sdks/go"
    "github.com/openai/openai-go"
    "github.com/openai/openai-go/option"
)

kl := kostlens.New(kostlens.Options{APIKey: os.Getenv("KOSTLENS_KEY")})
defer kl.Shutdown()

httpc := kostlens.WrapHTTPClient(nil, kl, kostlens.MiddlewareOptions{
    Tags: map[string]string{"feature": "chat"},
})

client := openai.NewClient(option.WithHTTPClient(httpc))
// Every call through it is measured.
```

OpenAI, Anthropic, Gemini and OpenAI-compatible hosts (Groq, DeepSeek, Kimi,
OpenRouter...) are detected automatically; set `Provider` to label a compatible
server honestly.

## Per-request tags

The end user of *this* call rides the context:

```go
ctx = kostlens.ContextWithTags(ctx, map[string]string{"endUserId": userID})
```

Per-request tags merge over the static ones. `endUserId` powers
cost-per-customer, `feature` powers cost-per-feature.

## Streaming

Streams are relayed **byte-for-byte** to your decoder and settle exactly once
(EOF, error, or an early `Close`).

Token counts on streamed OpenAI chat only arrive when
`stream_options.include_usage` is set. Unlike the TypeScript and Python SDKs,
this SDK does **not** add it for you by default: the extra usage-only event
would reach your own decoder as a chunk with zero choices, and
`chunk.Choices[0]` is an index-out-of-range panic. Enable it only if your
streaming code tolerates that final chunk (openai-go's accumulator does):

```go
kostlens.MiddlewareOptions{EnableUsageInjection: true}
```

If you set `stream_options` yourself, usage is captured with no injection.

## The sacred rule

The SDK is designed so it can never break the host app. Every goroutine
recovers, `Track` never blocks on I/O, network failures and KostLens outages
degrade to "some events are lost", never to a failure in your request path.
Events are batched, retried with backoff on transient failures, and dropped
(with an `OnError` callback) when permanently rejected.

## Options

```go
kostlens.New(kostlens.Options{
    APIKey:        "kl_live_...",
    BaseURL:       "https://ingest.kostlens.com", // default
    FlushInterval: 5 * time.Second,
    MaxBatchSize:  100,
    MaxBufferSize: 5000,
    OnError:       func(err error) { log.Printf("kostlens: %v", err) },
})
```

Call `Shutdown()` before exit to flush what is buffered.

## Docs

Full documentation: [kostlens.com/docs](https://kostlens.com/docs/)

MIT © KostLens
