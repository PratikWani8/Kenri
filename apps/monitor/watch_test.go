package monitor

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func handlerTransport(h http.Handler) roundTripFunc {
	return func(req *http.Request) (*http.Response, error) {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec.Result(), nil
	}
}

func response(status int, body string, header http.Header) *http.Response {
	if header == nil {
		header = http.Header{}
	}
	return &http.Response{
		StatusCode: status,
		Header:     header,
		Body:       io.NopCloser(strings.NewReader(body)),
	}
}

func TestRobotsCachedPerOrigin(t *testing.T) {
	var robotsHits atomic.Int32
	f := NewFetcher([]string{"example.gov.in"})
	f.Client.Transport = roundTripFunc(func(req *http.Request) (*http.Response, error) {
		if req.URL.Path == "/robots.txt" {
			robotsHits.Add(1)
			return response(200, "User-agent: *\nDisallow: /private\n", nil), nil
		}
		return response(200, "ok", http.Header{"Content-Type": {"text/plain"}}), nil
	})
	for _, u := range []string{
		"https://example.gov.in/a",
		"https://example.gov.in/b",
		"https://example.gov.in/c",
	} {
		if _, err := f.FetchDigest(context.Background(), u); err != nil {
			t.Fatalf("FetchDigest(%s): %v", u, err)
		}
	}
	if got := robotsHits.Load(); got != 1 {
		t.Fatalf("robots.txt fetched %d times, want 1 (per-origin cache)", got)
	}
	if _, err := f.FetchDigest(context.Background(), "https://example.gov.in/private/x"); err == nil {
		t.Fatal("expected cached robots rules to still disallow /private")
	}
}

func TestConditionalGET304ReturnsCachedDigest(t *testing.T) {
	var pageHits atomic.Int32
	f := NewFetcher([]string{"example.gov.in"})
	f.Client.Transport = roundTripFunc(func(req *http.Request) (*http.Response, error) {
		if req.URL.Path == "/robots.txt" {
			return response(404, "", nil), nil
		}
		pageHits.Add(1)
		if req.Header.Get("If-None-Match") == `"v1"` &&
			req.Header.Get("If-Modified-Since") == "Wed, 01 Jan 2025 00:00:00 GMT" {
			return response(http.StatusNotModified, "", nil), nil
		}
		h := http.Header{}
		h.Set("Content-Type", "text/plain")
		h.Set("ETag", `"v1"`)
		h.Set("Last-Modified", "Wed, 01 Jan 2025 00:00:00 GMT")
		return response(200, "benefit rules", h), nil
	})
	first, err := f.FetchDigest(context.Background(), "https://example.gov.in/page")
	if err != nil {
		t.Fatal(err)
	}
	second, err := f.FetchDigest(context.Background(), "https://example.gov.in/page")
	if err != nil {
		t.Fatal(err)
	}
	if first != second || first == "" {
		t.Fatalf("304 digest = %q, want cached %q", second, first)
	}
	if pageHits.Load() != 2 {
		t.Fatalf("page hits = %d, want 2 (second conditional)", pageHits.Load())
	}
	if etag, _, ok := f.Validators("https://example.gov.in/page"); !ok || etag != `"v1"` {
		t.Fatalf("validators etag = %q ok=%v", etag, ok)
	}
}

func TestDiffWatchAlertsAndStateRoundTrip(t *testing.T) {
	now := time.Date(2026, 12, 19, 0, 0, 0, 0, time.UTC)
	state := &WatchState{Version: 1, Entries: map[string]WatchEntry{
		"https://a.example/changed": {Digest: strings.Repeat("a", 64)},
		"https://a.example/same":    {Digest: strings.Repeat("b", 64)},
		"https://a.example/down":    {Digest: strings.Repeat("c", 64)},
	}}
	obs := []Observation{
		{URL: "https://a.example/changed", Digest: strings.Repeat("d", 64), Status: "ok", ReviewDue: "2026-12-25"},
		{URL: "https://a.example/same", Digest: strings.Repeat("b", 64), Status: "ok"},
		{URL: "https://a.example/new", Digest: strings.Repeat("e", 64), Status: "ok"},
		{URL: "https://a.example/down", Status: "boom"},
	}
	alerts := DiffWatch(state, obs, now)
	kinds := map[string]string{}
	for _, a := range alerts {
		kinds[a.URL+"/"+a.Type] = a.Detail
	}
	for _, want := range []string{
		"https://a.example/changed/changed",
		"https://a.example/changed/review_due",
		"https://a.example/new/new",
		"https://a.example/down/fetch_failed",
	} {
		if _, ok := kinds[want]; !ok {
			t.Errorf("missing alert %s in %v", want, alerts)
		}
	}
	if state.Entries["https://a.example/down"].Digest != strings.Repeat("c", 64) {
		t.Error("failed fetch overwrote baseline digest")
	}
	if state.Entries["https://a.example/changed"].Digest != strings.Repeat("d", 64) {
		t.Error("changed digest not folded into baseline")
	}

	path := filepath.Join(t.TempDir(), "state.json")
	if err := state.Save(path); err != nil {
		t.Fatal(err)
	}
	loaded, err := LoadWatchState(path)
	if err != nil {
		t.Fatal(err)
	}
	if loaded.Entries["https://a.example/new"].Digest != strings.Repeat("e", 64) {
		t.Fatalf("round trip lost entry: %+v", loaded.Entries)
	}
	fresh, err := LoadWatchState(filepath.Join(t.TempDir(), "missing.json"))
	if err != nil || len(fresh.Entries) != 0 {
		t.Fatalf("missing state = %+v, %v; want empty baseline", fresh, err)
	}
}

type countingFetcher struct{ calls atomic.Int32 }

func (c *countingFetcher) FetchDigest(_ context.Context, raw string) (string, error) {
	c.calls.Add(1)
	if strings.Contains(raw, "bad") {
		return "", errors.New("nope")
	}
	return strings.Repeat("f", 64), nil
}

func TestCheckURLsPoolDedupOrderAndErrors(t *testing.T) {
	f := &countingFetcher{}
	urls := []string{
		"https://one.example/a",
		"https://two.example/b",
		"https://one.example/a", // duplicate: fetched once
		"https://two.example/bad",
	}
	got := CheckURLs(context.Background(), f, urls, 2, time.Millisecond)
	if len(got) != 3 {
		t.Fatalf("observations = %d, want 3 unique", len(got))
	}
	if got[0].URL != urls[0] || got[1].URL != urls[1] || got[2].URL != urls[3] {
		t.Fatalf("order not preserved: %+v", got)
	}
	if got[2].Status == "ok" {
		t.Fatal("bad URL should carry fetch error status")
	}
	if f.calls.Load() != 3 {
		t.Fatalf("fetch calls = %d, want 3", f.calls.Load())
	}
}

func TestStaleValidatorsClearedWhen200HasNone(t *testing.T) {
	var hits atomic.Int32
	f := NewFetcher([]string{"example.gov.in"})
	f.Client.Transport = roundTripFunc(func(req *http.Request) (*http.Response, error) {
		if req.URL.Path == "/robots.txt" {
			return response(404, "", nil), nil
		}
		switch hits.Add(1) {
		case 1:
			h := http.Header{}
			h.Set("Content-Type", "text/plain")
			h.Set("ETag", `"v1"`)
			return response(200, "v1", h), nil
		case 2:
			// Conditional GET, but the page changed and the server no
			// longer sends validators.
			if req.Header.Get("If-None-Match") != `"v1"` {
				t.Errorf("second request missing If-None-Match, got %q", req.Header.Get("If-None-Match"))
			}
			return response(200, "v2", http.Header{"Content-Type": {"text/plain"}}), nil
		default:
			if got := req.Header.Get("If-None-Match"); got != "" {
				t.Errorf("stale validator sent after validator-less 200: %q", got)
			}
			return response(200, "v2", http.Header{"Content-Type": {"text/plain"}}), nil
		}
	})
	for i := 0; i < 3; i++ {
		if _, err := f.FetchDigest(context.Background(), "https://example.gov.in/page"); err != nil {
			t.Fatal(err)
		}
	}
	if _, _, ok := f.Validators("https://example.gov.in/page"); ok {
		t.Fatal("validators should be cleared after a validator-less 200")
	}
}

func TestDiffWatchZeroValueState(t *testing.T) {
	// A zero-value WatchState (nil Entries) must not panic on assignment.
	state := &WatchState{}
	alerts := DiffWatch(state, []Observation{
		{URL: "https://a.example/new", Digest: strings.Repeat("e", 64), Status: "ok"},
	}, time.Date(2026, 12, 19, 0, 0, 0, 0, time.UTC))
	if len(alerts) != 1 || alerts[0].Type != AlertNew {
		t.Fatalf("alerts = %+v, want one new alert", alerts)
	}
	if state.Entries["https://a.example/new"].Digest == "" {
		t.Fatal("baseline entry not recorded")
	}
}

func TestFetchDigestRetries429And503BoundedWithRetryAfterCap(t *testing.T) {
	var pageHits atomic.Int32
	f := NewFetcher([]string{"example.gov.in"})
	f.MaxRetries = 2
	f.BaseRetryDelay = 5 * time.Millisecond
	f.MaxRetryDelay = 15 * time.Millisecond

	f.Client.Transport = handlerTransport(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/robots.txt" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		switch pageHits.Add(1) {
		case 1:
			w.Header().Set("Retry-After", "999")
			w.WriteHeader(http.StatusTooManyRequests)
			_, _ = w.Write([]byte("slow down"))
		case 2:
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte("busy"))
		default:
			w.Header().Set("Content-Type", "text/plain")
			_, _ = w.Write([]byte("recovered"))
		}
	}))

	start := time.Now()
	digest, err := f.FetchDigest(context.Background(), "https://example.gov.in/scheme")
	elapsed := time.Since(start)
	if err != nil {
		t.Fatalf("FetchDigest failed after transient 429/503: %v", err)
	}
	if digest == "" {
		t.Fatal("expected non-empty digest")
	}
	if pageHits.Load() != 3 {
		t.Fatalf("pageHits = %d, want 3 (initial + 2 retries)", pageHits.Load())
	}
	if elapsed >= 500*time.Millisecond {
		t.Fatalf("elapsed = %v, expected Retry-After to be capped by MaxRetryDelay", elapsed)
	}

	// Non-retryable 404 must not retry.
	var notFoundHits atomic.Int32
	f.Client.Transport = handlerTransport(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/robots.txt" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		notFoundHits.Add(1)
		w.WriteHeader(http.StatusNotFound)
	}))
	if _, err := f.FetchDigest(context.Background(), "https://example.gov.in/missing"); err == nil {
		t.Fatal("expected error for 404 response")
	}
	if notFoundHits.Load() != 1 {
		t.Fatalf("404 was retried %d times, want 1", notFoundHits.Load())
	}

	// Exhausting MaxRetries on persistent 503 fails after MaxRetries+1 attempts.
	var always503Hits atomic.Int32
	f.MaxRetries = 1
	f.Client.Transport = handlerTransport(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/robots.txt" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		always503Hits.Add(1)
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	if _, err := f.FetchDigest(context.Background(), "https://example.gov.in/down"); err == nil {
		t.Fatal("expected error after exhausting retries on 503")
	}
	if always503Hits.Load() != 2 {
		t.Fatalf("always503Hits = %d, want 2 (1 initial + 1 retry)", always503Hits.Load())
	}
}

func TestFetchDigestRetryRespectsContextCancel(t *testing.T) {
	var hits atomic.Int32
	f := NewFetcher([]string{"example.gov.in"})
	f.MaxRetries = 3
	f.BaseRetryDelay = 5 * time.Second
	f.MaxRetryDelay = 5 * time.Second
	f.Client.Transport = handlerTransport(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/robots.txt" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		hits.Add(1)
		w.Header().Set("Retry-After", "5")
		w.WriteHeader(http.StatusTooManyRequests)
	}))

	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Millisecond)
	defer cancel()

	start := time.Now()
	_, err := f.FetchDigest(ctx, "https://example.gov.in/slow")
	elapsed := time.Since(start)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("err = %v, want context.DeadlineExceeded", err)
	}
	if hits.Load() != 1 {
		t.Fatalf("hits = %d, want 1 before deadline fired", hits.Load())
	}
	if elapsed >= time.Second {
		t.Fatalf("cancel took %v, expected prompt abort during backoff wait", elapsed)
	}
}

func TestCheckRobotsSingleflightConcurrentOrigin(t *testing.T) {
	const workers = 8
	var robotsHits atomic.Int32
	entered := make(chan struct{})
	release := make(chan struct{})

	f := NewFetcher([]string{"example.gov.in"})
	f.Client.Transport = handlerTransport(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/robots.txt" {
			if robotsHits.Add(1) == 1 {
				close(entered)
				<-release
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("User-agent: *\nAllow: /\n"))
			return
		}
		w.Header().Set("Content-Type", "text/plain")
		_, _ = w.Write([]byte("ok " + r.URL.Path))
	}))

	urls := make([]string, workers)
	for i := 0; i < workers; i++ {
		urls[i] = "https://example.gov.in/p" + strconv.Itoa(i)
	}

	var results []Observation
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		results = CheckURLs(context.Background(), f, urls, workers, 0)
	}()

	<-entered
	// Give the sibling workers a brief window to pile onto the in-flight origin.
	time.Sleep(15 * time.Millisecond)
	close(release)
	wg.Wait()

	if got := robotsHits.Load(); got != 1 {
		t.Fatalf("concurrent /robots.txt fetches = %d, want 1 (singleflight)", got)
	}
	if len(results) != workers {
		t.Fatalf("observations = %d, want %d", len(results), workers)
	}
	for _, obs := range results {
		if obs.Status != "ok" {
			t.Fatalf("unexpected observation failure for %s: %s", obs.URL, obs.Status)
		}
	}
}

func TestRetryAfterDelayBoundsAndParsing(t *testing.T) {
	maxDelay := 500 * time.Millisecond
	baseDelay := 100 * time.Millisecond

	if got := retryAfterDelay("0", 0, baseDelay, maxDelay); got != 0 {
		t.Fatalf("Retry-After=0 -> %v, want 0", got)
	}
	if got := retryAfterDelay("120", 0, baseDelay, maxDelay); got != maxDelay {
		t.Fatalf("Retry-After=120 -> %v, want cap %v", got, maxDelay)
	}
	future := time.Now().Add(10 * time.Second).UTC().Format(http.TimeFormat)
	if got := retryAfterDelay(future, 0, baseDelay, maxDelay); got != maxDelay {
		t.Fatalf("future HTTP-date -> %v, want cap %v", got, maxDelay)
	}
	past := time.Now().Add(-10 * time.Second).UTC().Format(http.TimeFormat)
	if got := retryAfterDelay(past, 0, baseDelay, maxDelay); got != 0 {
		t.Fatalf("past HTTP-date -> %v, want 0", got)
	}
	if got := retryAfterDelay("", 1, baseDelay, maxDelay); got != 200*time.Millisecond {
		t.Fatalf("empty Retry-After attempt 1 -> %v, want 200ms", got)
	}
	if got := retryAfterDelay("bogus", 4, baseDelay, maxDelay); got != maxDelay {
		t.Fatalf("attempt 4 exponential backoff -> %v, want cap %v", got, maxDelay)
	}
}

func TestWatchStateSaveCreatesParentDirs(t *testing.T) {
	state := &WatchState{Version: 1, Entries: map[string]WatchEntry{
		"https://a.example/x": {Digest: strings.Repeat("a", 64)},
	}}
	path := filepath.Join(t.TempDir(), "nested", "deeper", "state.json")
	if err := state.Save(path); err != nil {
		t.Fatalf("Save into missing directory: %v", err)
	}
	loaded, err := LoadWatchState(path)
	if err != nil {
		t.Fatal(err)
	}
	if loaded.Entries["https://a.example/x"].Digest != strings.Repeat("a", 64) {
		t.Fatalf("round trip lost entry: %+v", loaded.Entries)
	}
}

func TestWatchStateSaveLeavesNoTempFiles(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "state.json")
	state := &WatchState{Version: 1, Entries: map[string]WatchEntry{}}
	for i := 0; i < 2; i++ {
		if err := state.Save(path); err != nil {
			t.Fatal(err)
		}
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 || entries[0].Name() != "state.json" {
		names := []string{}
		for _, e := range entries {
			names = append(names, e.Name())
		}
		t.Fatalf("dir holds %v; want only state.json", names)
	}
}

func TestDiffWatchClearsRemovedValidatorsAndPreservesNewOr304(t *testing.T) {
	now := time.Date(2026, 12, 27, 0, 0, 0, 0, time.UTC)
	digest := strings.Repeat("a", 64)
	statePath := filepath.Join(t.TempDir(), "state.json")

	t.Run("fresh 200 without validators clears previous values across save", func(t *testing.T) {
		state := &WatchState{Version: 1, Entries: map[string]WatchEntry{
			"https://example.gov.in/page": {
				Digest:       digest,
				ETag:         `"old-etag"`,
				LastModified: "Wed, 01 Jan 2025 00:00:00 GMT",
			},
		}}
		alerts := DiffWatch(state, []Observation{
			{URL: "https://example.gov.in/page", Digest: digest, Status: "ok"},
		}, now)
		if len(alerts) != 0 {
			t.Fatalf("expected no alerts for unchanged digest, got %+v", alerts)
		}
		entry := state.Entries["https://example.gov.in/page"]
		if entry.ETag != "" || entry.LastModified != "" {
			t.Fatalf("expected cleared validators, got etag=%q last_modified=%q", entry.ETag, entry.LastModified)
		}

		if err := state.Save(statePath); err != nil {
			t.Fatal(err)
		}
		reloaded, err := LoadWatchState(statePath)
		if err != nil {
			t.Fatal(err)
		}
		reloadedEntry := reloaded.Entries["https://example.gov.in/page"]
		if reloadedEntry.ETag != "" || reloadedEntry.LastModified != "" {
			t.Fatalf("stale validators reappeared after reload: %+v", reloadedEntry)
		}
	})

	t.Run("fresh 200 with new ETag and Last-Modified retains new values", func(t *testing.T) {
		state := &WatchState{Version: 1, Entries: map[string]WatchEntry{
			"https://example.gov.in/page": {
				Digest:       digest,
				ETag:         `"old-etag"`,
				LastModified: "Wed, 01 Jan 2025 00:00:00 GMT",
			},
		}}
		DiffWatch(state, []Observation{
			{
				URL:     "https://example.gov.in/page",
				Digest:  digest,
				ETag:    `"new-etag"`,
				LastMod: "Thu, 02 Jan 2025 00:00:00 GMT",
				Status:  "ok",
			},
		}, now)
		entry := state.Entries["https://example.gov.in/page"]
		if entry.ETag != `"new-etag"` || entry.LastModified != "Thu, 02 Jan 2025 00:00:00 GMT" {
			t.Fatalf("expected new validators retained, got etag=%q last_modified=%q", entry.ETag, entry.LastModified)
		}
	})

	t.Run("304 preserves cached digest and validators through CheckURLs", func(t *testing.T) {
		f := NewFetcher([]string{"example.gov.in"})
		f.Client.Transport = roundTripFunc(func(req *http.Request) (*http.Response, error) {
			if req.URL.Path == "/robots.txt" {
				return response(404, "", nil), nil
			}
			if req.Header.Get("If-None-Match") == `"v1"` {
				return response(http.StatusNotModified, "", nil), nil
			}
			h := http.Header{}
			h.Set("Content-Type", "text/plain")
			h.Set("ETag", `"v1"`)
			h.Set("Last-Modified", "Wed, 01 Jan 2025 00:00:00 GMT")
			return response(200, "stable content", h), nil
		})
		state := &WatchState{Version: 1, Entries: map[string]WatchEntry{}}
		obs1 := CheckURLs(context.Background(), f, []string{"https://example.gov.in/p"}, 1, 0)
		DiffWatch(state, obs1, now)
		first := state.Entries["https://example.gov.in/p"]
		if first.ETag != `"v1"` || first.LastModified != "Wed, 01 Jan 2025 00:00:00 GMT" {
			t.Fatalf("unexpected initial entry: %+v", first)
		}

		obs2 := CheckURLs(context.Background(), f, []string{"https://example.gov.in/p"}, 1, 0)
		alerts := DiffWatch(state, obs2, now)
		if len(alerts) != 0 {
			t.Fatalf("expected no alerts on 304, got %+v", alerts)
		}
		second := state.Entries["https://example.gov.in/p"]
		if second.Digest != first.Digest || second.ETag != `"v1"` || second.LastModified != "Wed, 01 Jan 2025 00:00:00 GMT" {
			t.Fatalf("304 did not preserve digest/validators: %+v", second)
		}
	})
}

type cancelSpyFetcher struct {
	robotsCalls int
	fetchCalls  int
	cancelFn    func()
}

func (s *cancelSpyFetcher) CheckRobots(context.Context, string) (bool, error) {
	s.robotsCalls++
	if s.cancelFn != nil {
		s.cancelFn()
	}
	return true, nil
}

func (s *cancelSpyFetcher) FetchDigest(context.Context, string) (string, error) {
	s.fetchCalls++
	return "unused", nil
}

func TestCheckURLsSkipsRobotsAndFetchWhenCancelled(t *testing.T) {
	t.Run("already cancelled skips both CheckRobots and FetchDigest", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		spy := &cancelSpyFetcher{}
		obs := CheckURLs(ctx, spy, []string{"https://example.gov.in/a"}, 1, 0)
		if spy.robotsCalls != 0 || spy.fetchCalls != 0 {
			t.Fatalf("expected 0 calls when cancelled, got robots=%d fetch=%d", spy.robotsCalls, spy.fetchCalls)
		}
		if len(obs) != 1 || obs[0].Status != context.Canceled.Error() {
			t.Fatalf("unexpected observations: %+v", obs)
		}
	})

	t.Run("cancelled during CheckRobots skips FetchDigest even with zero delay", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		spy := &cancelSpyFetcher{cancelFn: cancel}
		obs := CheckURLs(ctx, spy, []string{"https://example.gov.in/a"}, 1, 0)
		if spy.robotsCalls != 1 || spy.fetchCalls != 0 {
			t.Fatalf("expected robots=1 fetch=0, got robots=%d fetch=%d", spy.robotsCalls, spy.fetchCalls)
		}
		if len(obs) != 1 || obs[0].Status != context.Canceled.Error() {
			t.Fatalf("unexpected observations: %+v", obs)
		}
	})
}
