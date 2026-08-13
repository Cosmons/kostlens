package kostlens

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

// trackingKL returns a client wired to a capture ingest + a getter that
// flushes and returns every event received so far.
func trackingKL(t *testing.T) (*Client, func() []map[string]any) {
	t.Helper()
	var mu sync.Mutex
	var events []map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var payload struct {
			Events []map[string]any `json:"events"`
		}
		_ = json.NewDecoder(r.Body).Decode(&payload)
		mu.Lock()
		events = append(events, payload.Events...)
		mu.Unlock()
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("{}"))
	}))
	t.Cleanup(srv.Close)
	kl := New(Options{APIKey: "kl_test", BaseURL: srv.URL, FlushInterval: time.Hour})
	t.Cleanup(kl.Shutdown)
	return kl, func() []map[string]any {
		kl.Flush()
		mu.Lock()
		defer mu.Unlock()
		out := make([]map[string]any, len(events))
		copy(out, events)
		return out
	}
}

func postJSON(t *testing.T, client *http.Client, url, body string) *http.Response {
	t.Helper()
	resp, err := client.Post(url, "application/json", strings.NewReader(body))
	if err != nil {
		t.Fatalf("request failed: %v", err)
	}
	return resp
}

func TestOpenAIChatNonStreamIsTrackedAndBodyUntouched(t *testing.T) {
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"model":"gpt-x-2026","choices":[{"message":{"content":"hi"}}],` +
			`"usage":{"prompt_tokens":1000,"completion_tokens":300,` +
			`"prompt_tokens_details":{"cached_tokens":400},` +
			`"completion_tokens_details":{"reasoning_tokens":120}}}`))
	}))
	defer api.Close()

	kl, getEvents := trackingKL(t)
	client := WrapHTTPClient(nil, kl, MiddlewareOptions{Tags: map[string]string{"feature": "chat"}})

	resp := postJSON(t, client, api.URL+"/v1/chat/completions", `{"model":"gpt-x"}`)
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if !strings.Contains(string(body), `"content":"hi"`) {
		t.Fatalf("host body was disturbed: %s", body)
	}

	e := getEvents()[0]
	if e["provider"] != "openai" || e["model"] != "gpt-x-2026" {
		t.Fatalf("bad identity: %v", e)
	}
	if e["inputTokens"].(float64) != 1000 || e["cachedTokens"].(float64) != 400 ||
		e["outputTokens"].(float64) != 300 || e["reasoningTokens"].(float64) != 120 {
		t.Fatalf("bad token mapping: %v", e)
	}
	if e["tags"].(map[string]any)["feature"] != "chat" {
		t.Fatalf("missing static tag: %v", e)
	}
}

func TestOpenAIChatStreamInjectsUsageAndTracksFinalChunk(t *testing.T) {
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if !strings.Contains(string(body), `"include_usage":true`) {
			t.Errorf("stream_options was not injected: %s", body)
		}
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = w.Write([]byte(
			"data: {\"model\":\"gpt-x-2026\",\"choices\":[{\"delta\":{\"content\":\"he\"}}]}\n\n" +
				"data: {\"choices\":[{\"delta\":{\"content\":\"llo\"}}]}\n\n" +
				"data: {\"choices\":[],\"usage\":{\"prompt_tokens\":100,\"completion_tokens\":40}}\n\n" +
				"data: [DONE]\n\n"))
	}))
	defer api.Close()

	kl, getEvents := trackingKL(t)
	// Injection is opt-in in Go: the extra usage-only SSE event reaches the
	// host's own decoder, so only ask for it when the caller says so.
	client := WrapHTTPClient(nil, kl, MiddlewareOptions{EnableUsageInjection: true})

	resp := postJSON(t, client, api.URL+"/v1/chat/completions", `{"model":"gpt-x","stream":true}`)
	streamed, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if !strings.Contains(string(streamed), "llo") {
		t.Fatalf("host stream was disturbed: %s", streamed)
	}

	e := getEvents()[0]
	if e["stream"] != true || e["model"] != "gpt-x-2026" {
		t.Fatalf("bad stream identity: %v", e)
	}
	if e["inputTokens"].(float64) != 100 || e["outputTokens"].(float64) != 40 {
		t.Fatalf("final-chunk usage not captured: %v", e)
	}
}

func TestInjectionRejectedRetriesCleanAndHostStillStreams(t *testing.T) {
	var calls int
	var mu sync.Mutex
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		calls++
		mu.Unlock()
		body, _ := io.ReadAll(r.Body)
		if strings.Contains(string(body), "stream_options") {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"error":"unknown parameter stream_options"}`))
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = w.Write([]byte("data: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\n\ndata: [DONE]\n\n"))
	}))
	defer api.Close()

	kl, getEvents := trackingKL(t)
	client := WrapHTTPClient(nil, kl, MiddlewareOptions{EnableUsageInjection: true})

	resp := postJSON(t, client, api.URL+"/v1/chat/completions", `{"model":"gpt-compat","stream":true}`)
	streamed, _ := io.ReadAll(resp.Body)
	resp.Body.Close()

	if resp.StatusCode != http.StatusOK || !strings.Contains(string(streamed), "ok") {
		t.Fatalf("host paid for our injection: status=%d body=%s", resp.StatusCode, streamed)
	}
	mu.Lock()
	defer mu.Unlock()
	if calls != 2 {
		t.Fatalf("expected injected try + clean retry, got %d calls", calls)
	}
	if e := getEvents()[0]; e["status"] != "ok" || e["inputTokens"].(float64) != 0 {
		t.Fatalf("retry stream not tracked: %v", e)
	}
}

func TestAnthropicStreamSumsBucketsAndLastDeltaWins(t *testing.T) {
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = w.Write([]byte(
			"data: {\"type\":\"message_start\",\"message\":{\"model\":\"claude-4\"," +
				"\"usage\":{\"input_tokens\":600,\"cache_read_input_tokens\":300," +
				"\"cache_creation_input_tokens\":100," +
				"\"cache_creation\":{\"ephemeral_5m_input_tokens\":40,\"ephemeral_1h_input_tokens\":60}," +
				"\"service_tier\":\"fast\"," +
				"\"output_tokens\":1}}}\n\n" +
				"data: {\"type\":\"message_delta\",\"usage\":{\"output_tokens\":120}}\n\n" +
				"data: {\"type\":\"message_delta\",\"usage\":{\"output_tokens\":250}}\n\n" +
				"data: {\"type\":\"message_stop\"}\n\n"))
	}))
	defer api.Close()

	kl, getEvents := trackingKL(t)
	client := WrapHTTPClient(nil, kl, MiddlewareOptions{})

	resp := postJSON(t, client, api.URL+"/v1/messages", `{"model":"claude-x","stream":true}`)
	_, _ = io.ReadAll(resp.Body)
	resp.Body.Close()

	e := getEvents()[0]
	if e["provider"] != "anthropic" || e["model"] != "claude-4" {
		t.Fatalf("bad identity: %v", e)
	}
	if e["inputTokens"].(float64) != 1000 || e["cachedTokens"].(float64) != 300 ||
		e["outputTokens"].(float64) != 250 {
		t.Fatalf("bucket math wrong: %v", e)
	}
	// The write, reported AS a write. Anthropic bills a cache write above the
	// input rate, so sending it inside inputTokens without saying what it is
	// prices it cheap and understates every cache user's bill. Asserted on the
	// STREAMING path because the buckets arrive in message_start, which is the
	// half that is easy to leave behind.
	// Split across BOTH lifetimes, which is the case a single "how long was
	// this call" flag could never have answered: an hour costs 2x input and
	// five minutes 1.25x, and one request can write both.
	if e["cacheWriteTokens"].(float64) != 40 || e["cacheWrite1hTokens"].(float64) != 60 {
		t.Fatalf("cache write not split by lifetime: %v", e)
	}
	// Fast mode doubles the rate on Opus. Reporting it as standard halves the
	// bill, which is the direction nobody notices.
	if e["tier"] != "fast" {
		t.Fatalf("service tier not carried: %v", e)
	}
}

func TestGeminiNonStreamParsesModelFromURL(t *testing.T) {
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"candidates":[{"content":{"parts":[{"text":"hi"}]}}],` +
			`"usageMetadata":{"promptTokenCount":1000,"candidatesTokenCount":200,` +
			`"cachedContentTokenCount":300,"thoughtsTokenCount":50}}`))
	}))
	defer api.Close()

	kl, getEvents := trackingKL(t)
	client := WrapHTTPClient(nil, kl, MiddlewareOptions{})

	resp := postJSON(t, client,
		api.URL+"/v1beta/models/gemini-3.5-flash:generateContent", `{"contents":[]}`)
	_, _ = io.ReadAll(resp.Body)
	resp.Body.Close()

	e := getEvents()[0]
	if e["provider"] != "google" || e["model"] != "gemini-3.5-flash" {
		t.Fatalf("bad identity: %v", e)
	}
	if e["outputTokens"].(float64) != 250 || e["reasoningTokens"].(float64) != 50 {
		t.Fatalf("thoughts not added to output: %v", e)
	}
}

func TestContextTagsAndProviderOverride(t *testing.T) {
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"model":"deepseek-chat","usage":{"prompt_tokens":10,"completion_tokens":5}}`))
	}))
	defer api.Close()

	kl, getEvents := trackingKL(t)
	client := WrapHTTPClient(nil, kl, MiddlewareOptions{
		Provider: "deepseek",
		Tags:     map[string]string{"feature": "chat"},
	})

	ctx := ContextWithTags(context.Background(), map[string]string{"endUserId": "cus_42"})
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost,
		api.URL+"/v1/chat/completions", strings.NewReader(`{"model":"deepseek-chat"}`))
	req.Header.Set("Content-Type", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.ReadAll(resp.Body)
	resp.Body.Close()

	e := getEvents()[0]
	if e["provider"] != "deepseek" {
		t.Fatalf("provider override ignored: %v", e)
	}
	tags := e["tags"].(map[string]any)
	if tags["feature"] != "chat" || tags["endUserId"] != "cus_42" {
		t.Fatalf("tags not merged: %v", tags)
	}
}

func TestErrorStatusesAreTrackedAndPassedThrough(t *testing.T) {
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusTooManyRequests)
		_, _ = w.Write([]byte(`{"error":"slow down"}`))
	}))
	defer api.Close()

	kl, getEvents := trackingKL(t)
	client := WrapHTTPClient(nil, kl, MiddlewareOptions{})

	resp := postJSON(t, client, api.URL+"/v1/chat/completions", `{"model":"gpt-x"}`)
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusTooManyRequests || !strings.Contains(string(body), "slow down") {
		t.Fatalf("error response was disturbed: %d %s", resp.StatusCode, body)
	}

	e := getEvents()[0]
	if e["status"] != "rate_limited" || e["errorCode"] != "http_429" {
		t.Fatalf("429 not mapped: %v", e)
	}
}

func TestEarlyCloseStillSettlesOnce(t *testing.T) {
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = w.Write([]byte(
			"data: {\"model\":\"gpt-x-2026\",\"choices\":[{\"delta\":{\"content\":\"he\"}}]}\n\n" +
				"data: {\"choices\":[{\"delta\":{\"content\":\"llo\"}}]}\n\n"))
	}))
	defer api.Close()

	kl, getEvents := trackingKL(t)
	client := WrapHTTPClient(nil, kl, MiddlewareOptions{})

	resp := postJSON(t, client, api.URL+"/v1/chat/completions", `{"model":"gpt-x","stream":true}`)
	buf := make([]byte, 32)
	_, _ = resp.Body.Read(buf) // host reads a little...
	resp.Body.Close()          // ...and abandons the stream

	events := getEvents()
	if len(events) != 1 {
		t.Fatalf("expected exactly one settle, got %d", len(events))
	}
	if events[0]["stream"] != true {
		t.Fatalf("abandoned stream not marked: %v", events[0])
	}
}

func TestUnrelatedRequestsPassThroughUntracked(t *testing.T) {
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("pong"))
	}))
	defer api.Close()

	kl, getEvents := trackingKL(t)
	client := WrapHTTPClient(nil, kl, MiddlewareOptions{})

	resp, err := client.Get(api.URL + "/health")
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if string(body) != "pong" {
		t.Fatalf("passthrough disturbed: %s", body)
	}
	if len(getEvents()) != 0 {
		t.Fatal("unrelated request was tracked")
	}
}

func TestHostProviderMapping(t *testing.T) {
	cases := map[string]string{
		"api.deepseek.com": "deepseek",
		"api.x.ai":         "xai",
		"api.groq.com":     "groq",
		"api.moonshot.ai":  "moonshot",
		"api.mistral.ai":   "mistral",
		"openrouter.ai":    "openrouter",
		"api.openai.com":   "",
		// Same vendor, two endpoints: only the mainland one was recognised.
		"open.bigmodel.cn": "zhipu",
		"api.z.ai":         "zhipu",
	}
	for host, want := range cases {
		if got := hostProvider(host); got != want {
			t.Fatalf("hostProvider(%q) = %q, want %q", host, got, want)
		}
	}
}

func TestStreamInjectionIsOptInSoTheHostStreamIsNeverAltered(t *testing.T) {
	var seen string
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		seen = string(body)
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = w.Write([]byte("data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\ndata: [DONE]\n\n"))
	}))
	defer api.Close()

	kl, getEvents := trackingKL(t)
	client := WrapHTTPClient(nil, kl, MiddlewareOptions{}) // defaults

	resp := postJSON(t, client, api.URL+"/v1/chat/completions", `{"model":"gpt-x","stream":true}`)
	streamed, _ := io.ReadAll(resp.Body)
	resp.Body.Close()

	// By default we must not add a parameter that makes the upstream append
	// an event the host's decoder never expected (Choices[0] would panic).
	if strings.Contains(seen, "stream_options") {
		t.Fatalf("injected by default: %s", seen)
	}
	if !strings.Contains(string(streamed), "hi") {
		t.Fatalf("host stream was disturbed: %s", streamed)
	}
	// The call is still tracked, just without token counts.
	if e := getEvents()[0]; e["stream"] != true || e["status"] != "ok" {
		t.Fatalf("stream not tracked: %v", e)
	}
}
