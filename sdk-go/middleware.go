package kostlens

// HTTP middleware - the idiomatic Go answer to "wrap the SDK client".
// The official openai-go / anthropic-sdk-go / google genai clients all
// accept a custom *http.Client, so one RoundTripper observes every call
// (streaming included) without touching application code:
//
//	kl := kostlens.New(kostlens.Options{APIKey: key, BaseURL: url})
//	httpClient := kostlens.WrapHTTPClient(nil, kl, kostlens.MiddlewareOptions{
//		Tags: map[string]string{"feature": "chat"},
//	})
//	client := openai.NewClient(option.WithHTTPClient(httpClient))
//
// Per-request tags (cost per customer) ride the context:
//
//	ctx = kostlens.ContextWithTags(ctx, map[string]string{"endUserId": userID})
//
// The sacred rule applies: observer failures never disturb the request,
// the response, or the stream.

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"
)

// MiddlewareOptions configures the observing transport.
type MiddlewareOptions struct {
	// Provider label for OpenAI-COMPATIBLE servers when the host is not
	// recognized (model names collide across vendors). Defaults to the
	// host mapping, then "openai".
	Provider string
	// Tags applied to every tracked call (feature, endUserId, ...).
	Tags map[string]string

	// EnableUsageInjection adds stream_options.include_usage to streamed
	// chat calls so token counts arrive in the final SSE event.
	//
	// OFF BY DEFAULT, unlike the TypeScript and Python SDKs. There we can
	// drop the resulting usage-only chunk before the host's loop sees it;
	// here we relay the SSE stream byte-for-byte into the host's own
	// decoder, so that extra event would surface as a chunk with zero
	// choices - and `chunk.Choices[0]` is an index-out-of-range panic that
	// kills the process. The sacred rule wins over the token count.
	//
	// Turn it on only if your streaming code tolerates a final chunk with
	// no choices (openai-go's accumulator does). When the host sets
	// stream_options itself, usage is captured with no injection at all.
	EnableUsageInjection bool

	// Deprecated: injection is now opt-in, so this flag is a no-op. Kept so
	// existing code keeps compiling.
	DisableUsageInjection bool
}

// WrapHTTPClient returns a copy of base (or a default client) whose
// transport reports every recognized LLM call to kl.
func WrapHTTPClient(base *http.Client, kl *Client, opts MiddlewareOptions) *http.Client {
	var c http.Client
	if base != nil {
		c = *base
	}
	c.Transport = NewTransport(c.Transport, kl, opts)
	return &c
}

// NewTransport wraps an http.RoundTripper (nil = http.DefaultTransport).
func NewTransport(base http.RoundTripper, kl *Client, opts MiddlewareOptions) http.RoundTripper {
	if base == nil {
		base = http.DefaultTransport
	}
	return &transport{base: base, kl: kl, opts: opts}
}

type tagsCtxKey struct{}

// ContextWithTags attaches per-request tags (endUserId, feature, ...) that
// merge over - and win against - the static MiddlewareOptions.Tags.
func ContextWithTags(ctx context.Context, tags map[string]string) context.Context {
	return context.WithValue(ctx, tagsCtxKey{}, tags)
}

func tagsFromContext(ctx context.Context) map[string]string {
	tags, _ := ctx.Value(tagsCtxKey{}).(map[string]string)
	return tags
}

func mergeTags(static, perRequest map[string]string) map[string]string {
	if len(static) == 0 && len(perRequest) == 0 {
		return nil
	}
	merged := make(map[string]string, len(static)+len(perRequest))
	for k, v := range static {
		merged[k] = v
	}
	for k, v := range perRequest {
		merged[k] = v
	}
	return merged
}

type callKind int

const (
	kindNone callKind = iota
	kindOpenAIChat
	kindOpenAIResponses
	kindAnthropic
	kindGemini
)

// hostProviders maps API hosts of OpenAI-compatible vendors to honest labels.
var hostProviders = []struct{ needle, provider string }{
	{"deepseek", "deepseek"},
	{"x.ai", "xai"},
	{"groq", "groq"},
	{"moonshot", "moonshot"},
	{"mistral", "mistral"},
	// bigmodel.cn is the mainland endpoint, z.ai the international one -
	// same vendor, and only the first was recognised.
	{"bigmodel", "zhipu"},
	{"z.ai", "zhipu"},
	{"openrouter", "openrouter"},
	{"cohere", "cohere"},
}

func hostProvider(host string) string {
	for _, h := range hostProviders {
		if strings.Contains(host, h.needle) {
			return h.provider
		}
	}
	return ""
}

type transport struct {
	base http.RoundTripper
	kl   *Client
	opts MiddlewareOptions
}

func (t *transport) detect(req *http.Request) (callKind, string, string) {
	path := req.URL.Path
	host := req.URL.Host

	if strings.Contains(host, "generativelanguage") ||
		strings.Contains(path, ":generateContent") ||
		strings.Contains(path, ":streamGenerateContent") {
		model := ""
		if i := strings.Index(path, "/models/"); i >= 0 {
			model = path[i+len("/models/"):]
			if j := strings.IndexByte(model, ':'); j >= 0 {
				model = model[:j]
			}
		}
		return kindGemini, "google", model
	}
	if strings.Contains(path, "/chat/completions") {
		provider := t.opts.Provider
		if provider == "" {
			provider = hostProvider(host)
		}
		if provider == "" {
			provider = "openai"
		}
		return kindOpenAIChat, provider, ""
	}
	if strings.HasSuffix(path, "/responses") {
		provider := t.opts.Provider
		if provider == "" {
			provider = "openai"
		}
		return kindOpenAIResponses, provider, ""
	}
	if strings.Contains(path, "/v1/messages") {
		return kindAnthropic, "anthropic", ""
	}
	return kindNone, "", ""
}

type reqEnvelope struct {
	Model         string          `json:"model"`
	Stream        bool            `json:"stream"`
	StreamOptions json.RawMessage `json:"stream_options"`
}

func setBody(req *http.Request, body []byte) {
	req.Body = io.NopCloser(bytes.NewReader(body))
	req.ContentLength = int64(len(body))
	req.GetBody = func() (io.ReadCloser, error) {
		return io.NopCloser(bytes.NewReader(body)), nil
	}
}

func injectStreamOptions(raw []byte) ([]byte, bool) {
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil, false
	}
	m["stream_options"] = map[string]any{"include_usage": true}
	out, err := json.Marshal(m)
	if err != nil {
		return nil, false
	}
	return out, true
}

func (t *transport) RoundTrip(req *http.Request) (*http.Response, error) {
	kind, provider, urlModel := t.detect(req)
	if kind == kindNone || t.kl == nil {
		return t.base.RoundTrip(req)
	}

	tags := mergeTags(t.opts.Tags, tagsFromContext(req.Context()))
	start := time.Now()

	var raw []byte
	if req.Body != nil {
		raw, _ = io.ReadAll(req.Body)
		req.Body.Close()
	}
	var env reqEnvelope
	_ = json.Unmarshal(raw, &env)
	model := env.Model
	if model == "" {
		model = urlModel
	}
	if model == "" {
		model = "unknown"
	}
	isStream := env.Stream || strings.Contains(req.URL.Path, ":streamGenerateContent")

	trackErr := func(status, code string) {
		t.kl.Track(TrackInput{
			Provider: provider, Model: model, LatencyMs: msSince(start),
			Status: status, ErrorCode: code, Stream: isStream, Tags: tags,
		})
	}

	// Usage on streamed chat only arrives with include_usage. Injecting it
	// adds an extra usage-only SSE event to a stream the host decodes
	// itself, so it is opt-in here (see EnableUsageInjection).
	sendBody := raw
	injected := false
	if kind == kindOpenAIChat && env.Stream && env.StreamOptions == nil &&
		t.opts.EnableUsageInjection {
		if withUsage, ok := injectStreamOptions(raw); ok {
			sendBody = withUsage
			injected = true
		}
	}

	out := req.Clone(req.Context())
	if raw != nil {
		setBody(out, sendBody)
	}

	resp, err := t.base.RoundTrip(out)
	if err != nil {
		trackErr("error", "network_error")
		return resp, err
	}

	if injected && resp.StatusCode == http.StatusBadRequest {
		// The server may have rejected OUR param - the host never pays for
		// our injection: retry once with the untouched body.
		io.Copy(io.Discard, resp.Body)
		resp.Body.Close()
		retry := req.Clone(req.Context())
		setBody(retry, raw)
		resp, err = t.base.RoundTrip(retry)
		if err != nil {
			trackErr("error", "network_error")
			return resp, err
		}
	}

	if resp.StatusCode >= 400 {
		if resp.StatusCode == http.StatusTooManyRequests {
			trackErr("rate_limited", "http_429")
		} else {
			trackErr("error", fmt.Sprintf("http_%d", resp.StatusCode))
		}
		return resp, nil // response passes through untouched
	}

	contentType := resp.Header.Get("Content-Type")
	if isStream || strings.Contains(contentType, "text/event-stream") {
		state := &usageState{kind: kind, model: model}
		resp.Body = newSSEObserver(resp.Body, state.onData, func(streamErr error) {
			if streamErr != nil {
				trackErr("error", "stream_interrupted")
				return
			}
			t.kl.Track(state.finish(provider, start, tags, true))
		})
		return resp, nil
	}

	body, readErr := io.ReadAll(resp.Body)
	resp.Body.Close()
	resp.Body = io.NopCloser(bytes.NewReader(body))
	if readErr != nil {
		trackErr("error", "body_read_error")
		return resp, nil
	}
	state := &usageState{kind: kind, model: model}
	state.onData(body)
	t.kl.Track(state.finish(provider, start, tags, false))
	return resp, nil
}

func msSince(start time.Time) int {
	return int(time.Since(start).Milliseconds())
}

// ---------- usage parsing (mirrors the TS/Python token conventions) ----------

type openAIChatUsage struct {
	PromptTokens        int `json:"prompt_tokens"`
	CompletionTokens    int `json:"completion_tokens"`
	PromptTokensDetails struct {
		CachedTokens int `json:"cached_tokens"`
	} `json:"prompt_tokens_details"`
	CompletionTokensDetails struct {
		ReasoningTokens int `json:"reasoning_tokens"`
	} `json:"completion_tokens_details"`
}

type openAIResponsesUsage struct {
	InputTokens        int `json:"input_tokens"`
	OutputTokens       int `json:"output_tokens"`
	InputTokensDetails struct {
		CachedTokens int `json:"cached_tokens"`
	} `json:"input_tokens_details"`
	OutputTokensDetails struct {
		ReasoningTokens int `json:"reasoning_tokens"`
	} `json:"output_tokens_details"`
}

type anthropicUsage struct {
	InputTokens              int `json:"input_tokens"`
	OutputTokens             int `json:"output_tokens"`
	CacheReadInputTokens     int `json:"cache_read_input_tokens"`
	CacheCreationInputTokens int `json:"cache_creation_input_tokens"`
	// The same total, split by how long the entry was asked to live. An hour
	// costs 2x input against 1.25x for five minutes, so reading only the total
	// bills the dearer one at the cheaper rate.
	CacheCreation struct {
		Ephemeral5m int `json:"ephemeral_5m_input_tokens"`
		Ephemeral1h int `json:"ephemeral_1h_input_tokens"`
	} `json:"cache_creation"`
	// Anthropic puts it INSIDE usage, unlike OpenAI which puts it at the top.
	ServiceTier string `json:"service_tier"`
}

/*
How each vendor names its tiers, mapped onto the ones we price.

Read from the RESPONSE and never from the request: OpenAI documents that the
tier actually used can differ from the one asked for, and `fast` comes back as
`priority`. Names we hold no multiplier for (OpenAI's `scale`, reserved
capacity) are absent on purpose: a missing tier prices the call at face value,
which is honest, while a guessed multiplier is a number nobody can justify.

`batch` cannot arrive through this middleware at all. The Batch APIs are
separate endpoints that take an uploaded file, so that half of the bill comes
in through the usage connector instead.
*/
var openAITiers = map[string]string{
	"default": "standard", "auto": "standard",
	"flex": "flex", "priority": "priority", "fast": "priority",
}

var anthropicTiers = map[string]string{
	"standard": "standard", "batch": "batch",
	"flex": "flex", "flex_discount": "flex",
	"priority": "priority", "priority_on_demand": "priority", "fast": "fast",
}

type geminiUsage struct {
	PromptTokenCount        int `json:"promptTokenCount"`
	CandidatesTokenCount    int `json:"candidatesTokenCount"`
	CachedContentTokenCount int `json:"cachedContentTokenCount"`
	ThoughtsTokenCount      int `json:"thoughtsTokenCount"`
}

// usageState accumulates whatever chunks (or the single body) reveal.
type usageState struct {
	kind  callKind
	model string
	// The provider's own name for how it billed the call, kept raw until
	// finish() maps it: the two vendors use different words for the same tier.
	tierRaw   string
	chat      *openAIChatUsage
	responses *openAIResponsesUsage
	anth      *anthropicUsage
	anthOut   *int
	gemini    *geminiUsage
}

func (s *usageState) onData(data []byte) {
	switch s.kind {
	case kindOpenAIChat:
		var chunk struct {
			Model       string           `json:"model"`
			ServiceTier string           `json:"service_tier"`
			Usage       *openAIChatUsage `json:"usage"`
		}
		if json.Unmarshal(data, &chunk) == nil {
			if chunk.Model != "" {
				s.model = chunk.Model
			}
			// Top level, not inside usage, and on every chunk: last one wins.
			if chunk.ServiceTier != "" {
				s.tierRaw = chunk.ServiceTier
			}
			if chunk.Usage != nil {
				s.chat = chunk.Usage // final chunk carries the totals
			}
		}
	case kindOpenAIResponses:
		var chunk struct {
			Model       string                `json:"model"`
			ServiceTier string                `json:"service_tier"`
			Usage       *openAIResponsesUsage `json:"usage"`
			Response    *struct {
				Model       string                `json:"model"`
				ServiceTier string                `json:"service_tier"`
				Usage       *openAIResponsesUsage `json:"usage"`
			} `json:"response"`
		}
		if json.Unmarshal(data, &chunk) == nil {
			if chunk.Response != nil { // streamed terminal event
				if chunk.Response.Model != "" {
					s.model = chunk.Response.Model
				}
				if chunk.Response.ServiceTier != "" {
					s.tierRaw = chunk.Response.ServiceTier
				}
				if chunk.Response.Usage != nil {
					s.responses = chunk.Response.Usage
				}
			} else {
				if chunk.Model != "" {
					s.model = chunk.Model
				}
				if chunk.ServiceTier != "" {
					s.tierRaw = chunk.ServiceTier
				}
				if chunk.Usage != nil {
					s.responses = chunk.Usage
				}
			}
		}
	case kindAnthropic:
		var chunk struct {
			Model   string          `json:"model"`
			Usage   json.RawMessage `json:"usage"`
			Message *struct {
				Model string          `json:"model"`
				Usage *anthropicUsage `json:"usage"`
			} `json:"message"`
		}
		if json.Unmarshal(data, &chunk) == nil {
			if chunk.Message != nil && chunk.Message.Usage != nil { // message_start
				s.anth = chunk.Message.Usage
				if chunk.Message.Model != "" {
					s.model = chunk.Message.Model
				}
			} else if chunk.Usage != nil {
				if chunk.Model != "" { // non-streamed response
					s.model = chunk.Model
					var usage anthropicUsage
					if json.Unmarshal(chunk.Usage, &usage) == nil {
						s.anth = &usage
					}
				} else { // message_delta: cumulative output - last wins
					var delta struct {
						OutputTokens *int `json:"output_tokens"`
					}
					if json.Unmarshal(chunk.Usage, &delta) == nil && delta.OutputTokens != nil {
						s.anthOut = delta.OutputTokens
					}
				}
			}
		}
	case kindGemini:
		var chunk struct {
			UsageMetadata *geminiUsage `json:"usageMetadata"`
		}
		// Gemini repeats usageMetadata as it firms up - the last one wins.
		if json.Unmarshal(data, &chunk) == nil && chunk.UsageMetadata != nil {
			s.gemini = chunk.UsageMetadata
		}
	}
}

func (s *usageState) finish(provider string, start time.Time, tags map[string]string, stream bool) TrackInput {
	in := TrackInput{
		Provider: provider, Model: s.model, LatencyMs: msSince(start),
		Status: "ok", Stream: stream, Tags: tags,
	}
	switch s.kind {
	case kindOpenAIChat:
		in.Tier = openAITiers[s.tierRaw]
		if s.chat != nil {
			in.InputTokens = s.chat.PromptTokens
			in.OutputTokens = s.chat.CompletionTokens
			in.CachedTokens = s.chat.PromptTokensDetails.CachedTokens
			in.ReasoningTokens = s.chat.CompletionTokensDetails.ReasoningTokens
		}
	case kindOpenAIResponses:
		in.Tier = openAITiers[s.tierRaw]
		if s.responses != nil {
			in.InputTokens = s.responses.InputTokens
			in.OutputTokens = s.responses.OutputTokens
			in.CachedTokens = s.responses.InputTokensDetails.CachedTokens
			in.ReasoningTokens = s.responses.OutputTokensDetails.ReasoningTokens
		}
	case kindAnthropic:
		if s.anth != nil {
			// Three disjoint buckets summed; only cache reads are discounted.
			in.InputTokens = s.anth.InputTokens + s.anth.CacheReadInputTokens +
				s.anth.CacheCreationInputTokens
			in.CachedTokens = s.anth.CacheReadInputTokens
			// Carried through as a WRITE. Anthropic bills a cache write above
			// the input rate, so folding it into plain input prices it cheap
			// and understates the bill of everyone using prompt caching.
			// The long-lived slice when the response splits it out; the short
			// slice is whatever the total has left, so a response carrying only
			// the flat number lands entirely on the five-minute rate, which is
			// both the default and the safe assumption.
			// Fast mode doubles the rate on Opus, batch halves it. Reporting a
			// fast call as standard understates the bill by half.
			in.Tier = anthropicTiers[s.anth.ServiceTier]
			in.CacheWrite1hTokens = s.anth.CacheCreation.Ephemeral1h
			in.CacheWriteTokens = s.anth.CacheCreationInputTokens - s.anth.CacheCreation.Ephemeral1h
			if in.CacheWriteTokens < 0 {
				in.CacheWriteTokens = 0
			}
			in.OutputTokens = s.anth.OutputTokens
		}
		if s.anthOut != nil {
			in.OutputTokens = *s.anthOut
		}
	case kindGemini:
		if s.gemini != nil {
			in.InputTokens = s.gemini.PromptTokenCount
			in.CachedTokens = s.gemini.CachedContentTokenCount
			in.OutputTokens = s.gemini.CandidatesTokenCount + s.gemini.ThoughtsTokenCount
			in.ReasoningTokens = s.gemini.ThoughtsTokenCount
		}
	}
	return in
}

// ---------- SSE observation ----------

// sseObserver relays the stream byte-for-byte to the host while scanning
// for "data:" lines. It settles exactly once - on EOF, on a read error, or
// when the host closes early - and callback panics never reach the host.
// Read and Close routinely run on different goroutines (context cancellation,
// a supervisor's defer), so carry/settled are guarded.
type sseObserver struct {
	inner   io.ReadCloser
	onData  func([]byte)
	settle  func(error)
	mu      sync.Mutex
	carry   []byte
	settled bool
}

func newSSEObserver(inner io.ReadCloser, onData func([]byte), settle func(error)) *sseObserver {
	return &sseObserver{inner: inner, onData: onData, settle: settle}
}

func (o *sseObserver) Read(p []byte) (int, error) {
	n, err := o.inner.Read(p)
	if n > 0 {
		o.scan(p[:n])
	}
	if err == io.EOF {
		o.doSettle(nil)
	} else if err != nil {
		o.doSettle(err)
	}
	return n, err
}

func (o *sseObserver) Close() error {
	o.doSettle(nil) // host stopped early - report what we saw
	return o.inner.Close()
}

func (o *sseObserver) scan(chunk []byte) {
	defer func() { _ = recover() }() // observer bugs must not break the stream
	o.mu.Lock()
	o.carry = append(o.carry, chunk...)
	var payloads [][]byte
	for {
		idx := bytes.IndexByte(o.carry, '\n')
		if idx < 0 {
			break
		}
		line := bytes.TrimRight(o.carry[:idx], "\r")
		o.carry = o.carry[idx+1:]
		if payload, ok := bytes.CutPrefix(line, []byte("data:")); ok {
			payloads = append(payloads, bytes.TrimSpace(payload))
		}
	}
	o.mu.Unlock()
	// Callbacks run outside the lock: host code must never block our reader.
	for _, payload := range payloads {
		o.onData(payload)
	}
}

func (o *sseObserver) doSettle(err error) {
	o.mu.Lock()
	if o.settled {
		o.mu.Unlock()
		return
	}
	o.settled = true
	o.mu.Unlock()
	defer func() { _ = recover() }()
	o.settle(err)
}
