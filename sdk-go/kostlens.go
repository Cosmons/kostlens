// Package kostlens is the Go SDK for KostLens (kostlens.com): track every
// AI/LLM call's tokens, cost and latency, tagged by customer and feature.
//
// THE SACRED RULE: this SDK must never break the host application. Every
// public entry point degrades to "events are lost", never to "the app
// crashed". Losing a receipt is acceptable; breaking production is not.
//
// Mirror of the TypeScript/Python clients: same camelCase event shape,
// same batching, same retry semantics (429/5xx and network errors requeue;
// other 4xx are poison batches - dropped and surfaced via OnError).
package kostlens

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"
)

var knownProviders = map[string]bool{
	"openai": true, "anthropic": true, "google": true, "groq": true,
	"openrouter": true, "azure": true, "bedrock": true, "deepseek": true,
	"xai": true, "moonshot": true, "zhipu": true, "mistral": true,
	"cohere": true, "other": true,
}

var knownStatuses = map[string]bool{
	"ok": true, "error": true, "timeout": true, "rate_limited": true,
}

// Tiers the server prices. Providers keep adding names (OpenAI has scale and
// auto that we do not model), and one the server rejects poisons the batch.
var knownTiers = map[string]bool{
	"standard": true, "batch": true, "flex": true, "priority": true, "fast": true,
}

// event is the wire shape - camelCase, matching the server's strict schema.
type event struct {
	ID                 string            `json:"id"`
	Ts                 string            `json:"ts"`
	Provider           string            `json:"provider"`
	Model              string            `json:"model"`
	Operation          string            `json:"operation,omitempty"`
	InputTokens        int               `json:"inputTokens"`
	OutputTokens       int               `json:"outputTokens"`
	CachedTokens       int               `json:"cachedTokens"`
	CacheWriteTokens   int               `json:"cacheWriteTokens"`
	CacheWrite1hTokens int               `json:"cacheWrite1hTokens"`
	ReasoningTokens    int               `json:"reasoningTokens"`
	LatencyMs          int               `json:"latencyMs,omitempty"`
	Status             string            `json:"status,omitempty"`
	Tier               string            `json:"tier,omitempty"`
	ErrorCode          string            `json:"errorCode,omitempty"`
	Stream             bool              `json:"stream,omitempty"`
	Tags               map[string]string `json:"tags,omitempty"`
}

// TrackInput describes one LLM call. Zero values are safe everywhere.
type TrackInput struct {
	Provider     string
	Model        string
	Operation    string // defaults to "chat"
	InputTokens  int
	OutputTokens int
	CachedTokens int
	// Tokens written INTO the cache: a subset of InputTokens, disjoint from
	// CachedTokens, and billed ABOVE the plain input rate. Leaving it zero
	// prices those tokens as ordinary input and understates the bill of
	// anybody using prompt caching.
	CacheWriteTokens int
	// Cache writes at the LONG lifetime, kept apart because they cost more: an
	// hour is billed at 2x input against 1.25x for five minutes. Two counts
	// and not one flag, because a single request can write both.
	CacheWrite1hTokens int
	ReasoningTokens    int
	LatencyMs          int
	Status             string // defaults to "ok"
	// Tier is how the provider billed the call: not a preference, a multiplier
	// on the whole bill. Flex halves it, priority multiplies it by 2.5 on
	// OpenAI, fast mode doubles it on Anthropic. A value the server does not
	// price is dropped rather than sent, since an unknown one would be rejected
	// and poison the whole batch.
	Tier      string
	ErrorCode string
	Stream    bool
	Tags      map[string]string
	Ts        time.Time // zero value = now
	ID        string    // empty = random UUID (idempotency key)
}

// Options configures New. Only APIKey is required.
type Options struct {
	APIKey  string
	BaseURL string // default https://ingest.kostlens.com; override for self-hosted/dev
	// FlushInterval between automatic flushes. Default 5s.
	FlushInterval time.Duration
	// MaxBatchSize per request. Default 100; server hard cap is 500.
	MaxBatchSize int
	// MaxBufferSize before the oldest events are dropped. Default 5000.
	MaxBufferSize int
	// HTTPClient used for ingestion. Default: 10s-timeout client.
	HTTPClient *http.Client
	// OnError observes SDK-internal problems. Never called concurrently
	// with itself; panics inside it are swallowed.
	OnError func(error)
}

// Client buffers events and flushes them in batches from a goroutine.
type Client struct {
	endpoint      string
	apiKey        string
	maxBatchSize  int
	maxBufferSize int
	httpClient    *http.Client
	onError       func(error)

	mu         sync.Mutex
	buffer     []event
	warnedDrop bool

	flushMu sync.Mutex
	done    chan struct{}
	once    sync.Once
}

// New starts the client (and its background flusher). Always returns a
// usable client - misconfiguration surfaces via OnError, never a panic.
func New(opts Options) *Client {
	interval := opts.FlushInterval
	if interval <= 0 {
		interval = 5 * time.Second
	}
	batch := opts.MaxBatchSize
	if batch <= 0 {
		batch = 100
	}
	if batch > 500 {
		batch = 500
	}
	buffer := opts.MaxBufferSize
	if buffer <= 0 {
		buffer = 5000
	}
	httpClient := opts.HTTPClient
	if httpClient == nil {
		httpClient = &http.Client{Timeout: 10 * time.Second}
	}
	baseURL := opts.BaseURL
	if baseURL == "" {
		baseURL = "https://ingest.kostlens.com"
	}

	c := &Client{
		endpoint:      strings.TrimRight(baseURL, "/") + "/v1/events",
		apiKey:        opts.APIKey,
		maxBatchSize:  batch,
		maxBufferSize: buffer,
		httpClient:    httpClient,
		onError:       opts.OnError,
		done:          make(chan struct{}),
	}

	go func() {
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-ticker.C:
				c.Flush()
			case <-c.done:
				return
			}
		}
	}()

	return c
}

// Track records one LLM call. Non-blocking, never panics.
func (c *Client) Track(in TrackInput) {
	defer c.recover()

	provider := in.Provider
	if !knownProviders[provider] {
		provider = "other"
	}
	model := in.Model
	if model == "" {
		model = "unknown"
	}
	operation := in.Operation
	if operation == "" {
		operation = "chat"
	}
	status := in.Status
	if status == "" {
		status = "ok"
	}
	if !knownStatuses[status] {
		status = ""
	}
	tier := in.Tier
	if !knownTiers[tier] {
		tier = ""
	}
	ts := in.Ts
	if ts.IsZero() {
		ts = time.Now().UTC()
	}
	id := in.ID
	if id == "" {
		id = uuid4()
	}

	e := event{
		ID:                 id,
		Ts:                 ts.UTC().Format(time.RFC3339Nano),
		Provider:           provider,
		Model:              model,
		Operation:          operation,
		InputTokens:        clampCount(in.InputTokens),
		OutputTokens:       clampCount(in.OutputTokens),
		CachedTokens:       clampCount(in.CachedTokens),
		CacheWriteTokens:   clampCount(in.CacheWriteTokens),
		CacheWrite1hTokens: clampCount(in.CacheWrite1hTokens),
		ReasoningTokens:    clampCount(in.ReasoningTokens),
		LatencyMs:          clampCount(in.LatencyMs),
		Status:             status,
		Tier:               tier,
		ErrorCode:          in.ErrorCode,
		Stream:             in.Stream,
		Tags:               cleanTags(in.Tags),
	}

	shouldFlush := false
	c.mu.Lock()
	c.buffer = append(c.buffer, e)
	if overflow := len(c.buffer) - c.maxBufferSize; overflow > 0 {
		c.buffer = c.buffer[overflow:]
		if !c.warnedDrop {
			c.warnedDrop = true
			c.report(fmt.Errorf("kostlens: buffer full - oldest events are being dropped"))
		}
	}
	shouldFlush = len(c.buffer) >= c.maxBatchSize
	c.mu.Unlock()

	if shouldFlush {
		go c.Flush()
	}
}

// Flush sends everything buffered. Safe to call at any time; never panics.
func (c *Client) Flush() {
	defer c.recover()
	if !c.flushMu.TryLock() {
		return
	}
	defer c.flushMu.Unlock()

	for {
		c.mu.Lock()
		n := len(c.buffer)
		if n == 0 {
			c.mu.Unlock()
			return
		}
		if n > c.maxBatchSize {
			n = c.maxBatchSize
		}
		batch := make([]event, n)
		copy(batch, c.buffer[:n])
		c.buffer = c.buffer[n:]
		c.mu.Unlock()

		if !c.send(batch) {
			// Transient failure: requeue at the front and try again later.
			c.mu.Lock()
			c.buffer = append(batch, c.buffer...)
			c.mu.Unlock()
			return
		}
	}
}

// Shutdown flushes and stops the background flusher. Call on graceful exit.
func (c *Client) Shutdown() {
	defer c.recover()
	c.once.Do(func() { close(c.done) })
	c.Flush()
}

// send reports true when the batch is settled (delivered or poison-dropped).
func (c *Client) send(batch []event) bool {
	body, err := json.Marshal(map[string]any{"events": batch})
	if err != nil {
		c.report(err)
		return true // unserializable batch can never succeed - drop
	}
	req, err := http.NewRequest(http.MethodPost, c.endpoint, bytes.NewReader(body))
	if err != nil {
		c.report(err)
		return true
	}
	req.Header.Set("Authorization", "Bearer "+c.apiKey)
	req.Header.Set("Content-Type", "application/json")

	res, err := c.httpClient.Do(req)
	if err != nil {
		c.report(err) // network down etc. - retry later
		return false
	}
	defer res.Body.Close()

	if res.StatusCode >= 200 && res.StatusCode < 300 {
		return true
	}
	if res.StatusCode == http.StatusTooManyRequests || res.StatusCode >= 500 {
		return false // retry later
	}
	// Other 4xx: poison batch (bad key / bad payload). Retrying forever
	// would wedge the queue - drop it and surface the problem.
	c.report(fmt.Errorf("kostlens: ingest rejected batch: HTTP %d", res.StatusCode))
	return true
}

func (c *Client) report(err error) {
	defer func() { _ = recover() }() // the error hook must not hurt the host
	if c.onError != nil {
		c.onError(err)
	}
}

func (c *Client) recover() {
	if r := recover(); r != nil {
		c.report(fmt.Errorf("kostlens: recovered: %v", r))
	}
}

func clampCount(n int) int {
	if n < 0 {
		return 0
	}
	return n
}

func cleanTags(tags map[string]string) map[string]string {
	if len(tags) == 0 {
		return nil
	}
	clean := make(map[string]string, len(tags))
	for k, v := range tags {
		if k == "" || v == "" {
			continue
		}
		if len(v) > 500 {
			v = v[:500]
		}
		clean[k] = v
	}
	if len(clean) == 0 {
		return nil
	}
	return clean
}

// uuid4 without dependencies: 16 random bytes with version/variant bits.
func uuid4() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		// Extremely unlikely; a timestamp-salted fallback keeps us alive.
		return fmt.Sprintf("00000000-0000-4000-8000-%012x", time.Now().UnixNano()&0xffffffffffff)
	}
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	dst := make([]byte, 32)
	hex.Encode(dst, b[:])
	return fmt.Sprintf("%s-%s-%s-%s-%s", dst[0:8], dst[8:12], dst[12:16], dst[16:20], dst[20:32])
}
