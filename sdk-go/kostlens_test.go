package kostlens

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"
)

type ingestCall struct {
	auth   string
	events []map[string]any
}

// scriptedIngest returns statuses in order (last one repeats forever).
func scriptedIngest(t *testing.T, statuses ...int) (*httptest.Server, func() []ingestCall) {
	t.Helper()
	var mu sync.Mutex
	var calls []ingestCall
	i := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var payload struct {
			Events []map[string]any `json:"events"`
		}
		_ = json.NewDecoder(r.Body).Decode(&payload)
		mu.Lock()
		calls = append(calls, ingestCall{auth: r.Header.Get("Authorization"), events: payload.Events})
		status := statuses[min(i, len(statuses)-1)]
		i++
		mu.Unlock()
		w.WriteHeader(status)
		_, _ = w.Write([]byte("{}"))
	}))
	t.Cleanup(srv.Close)
	return srv, func() []ingestCall {
		mu.Lock()
		defer mu.Unlock()
		out := make([]ingestCall, len(calls))
		copy(out, calls)
		return out
	}
}

func quietClient(srv *httptest.Server, opts Options) *Client {
	opts.APIKey = "kl_test"
	opts.BaseURL = srv.URL
	if opts.FlushInterval == 0 {
		opts.FlushInterval = time.Hour // keep the ticker out of the way
	}
	return New(opts)
}

func waitFor(t *testing.T, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("condition not met in time")
}

func TestTrackFlushSendsCamelCaseWithAuth(t *testing.T) {
	srv, calls := scriptedIngest(t, 200)
	kl := quietClient(srv, Options{})
	defer kl.Shutdown()

	kl.Track(TrackInput{
		Provider: "openai", Model: "gpt-test",
		InputTokens: 100, OutputTokens: 40, CachedTokens: 25, LatencyMs: 12,
		Tags: map[string]string{"feature": "chat", "empty": ""},
	})
	kl.Flush()

	got := calls()
	if len(got) != 1 {
		t.Fatalf("expected 1 ingest call, got %d", len(got))
	}
	if got[0].auth != "Bearer kl_test" {
		t.Fatalf("bad auth header: %q", got[0].auth)
	}
	e := got[0].events[0]
	if e["inputTokens"].(float64) != 100 || e["cachedTokens"].(float64) != 25 {
		t.Fatalf("bad token mapping: %v", e)
	}
	if e["status"] != "ok" || e["latencyMs"].(float64) != 12 {
		t.Fatalf("bad status/latency: %v", e)
	}
	if !strings.HasSuffix(e["ts"].(string), "Z") {
		t.Fatalf("ts is not UTC ISO: %v", e["ts"])
	}
	tags := e["tags"].(map[string]any)
	if tags["feature"] != "chat" {
		t.Fatalf("missing tag: %v", tags)
	}
	if _, exists := tags["empty"]; exists {
		t.Fatalf("empty tag should be dropped: %v", tags)
	}
	uuidRe := regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)
	if !uuidRe.MatchString(e["id"].(string)) {
		t.Fatalf("id is not a v4 uuid: %v", e["id"])
	}
}

func TestUnknownProviderAndNegativeCountsAreSanitized(t *testing.T) {
	srv, calls := scriptedIngest(t, 200)
	kl := quietClient(srv, Options{})
	defer kl.Shutdown()

	kl.Track(TrackInput{Provider: "acme-ai", Model: "m", InputTokens: -5})
	kl.Flush()

	e := calls()[0].events[0]
	if e["provider"] != "other" || e["inputTokens"].(float64) != 0 {
		t.Fatalf("sanitization failed: %v", e)
	}
}

func TestTransient500RequeuesThenDelivers(t *testing.T) {
	srv, calls := scriptedIngest(t, 500, 200)
	kl := quietClient(srv, Options{})
	defer kl.Shutdown()

	kl.Track(TrackInput{Provider: "openai", Model: "m"})
	kl.Flush() // 500 → requeued
	kl.Flush() // 200 → delivered
	kl.Flush() // nothing left

	got := calls()
	if len(got) != 2 {
		t.Fatalf("expected exactly 2 calls, got %d", len(got))
	}
	if len(got[1].events) != 1 {
		t.Fatalf("event lost on retry: %v", got[1].events)
	}
}

func TestPoisonBatch400IsDroppedAndSurfaced(t *testing.T) {
	srv, calls := scriptedIngest(t, 400)
	var mu sync.Mutex
	var errs []error
	kl := quietClient(srv, Options{OnError: func(err error) {
		mu.Lock()
		errs = append(errs, err)
		mu.Unlock()
	}})
	defer kl.Shutdown()

	kl.Track(TrackInput{Provider: "openai", Model: "m"})
	kl.Flush()
	kl.Flush()

	if got := calls(); len(got) != 1 {
		t.Fatalf("poison batch was retried: %d calls", len(got))
	}
	mu.Lock()
	defer mu.Unlock()
	if len(errs) == 0 || !strings.Contains(errs[0].Error(), "HTTP 400") {
		t.Fatalf("problem not surfaced: %v", errs)
	}
}

func TestBufferCapDropsOldestAndWarnsOnce(t *testing.T) {
	srv, calls := scriptedIngest(t, 200)
	var mu sync.Mutex
	var errs []error
	kl := quietClient(srv, Options{MaxBufferSize: 3, OnError: func(err error) {
		mu.Lock()
		errs = append(errs, err)
		mu.Unlock()
	}})
	defer kl.Shutdown()

	for _, m := range []string{"m0", "m1", "m2", "m3", "m4"} {
		kl.Track(TrackInput{Provider: "openai", Model: m})
	}
	kl.Flush()

	events := calls()[0].events
	models := make([]string, len(events))
	for i, e := range events {
		models[i] = e["model"].(string)
	}
	if strings.Join(models, ",") != "m2,m3,m4" {
		t.Fatalf("expected newest kept, got %v", models)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(errs) != 1 {
		t.Fatalf("expected exactly one drop warning, got %d", len(errs))
	}
}

func TestReachingBatchSizeFlushesAutomatically(t *testing.T) {
	srv, calls := scriptedIngest(t, 200)
	kl := quietClient(srv, Options{MaxBatchSize: 2})
	defer kl.Shutdown()

	kl.Track(TrackInput{Provider: "openai", Model: "a"})
	if len(calls()) != 0 {
		t.Fatal("flushed too early")
	}
	kl.Track(TrackInput{Provider: "openai", Model: "b"})

	waitFor(t, func() bool { return len(calls()) == 1 })
	if events := calls()[0].events; len(events) != 2 {
		t.Fatalf("expected batch of 2, got %d", len(events))
	}
}
