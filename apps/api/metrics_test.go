package main

import (
	"bytes"
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestMetricsRouteStatusClassAndPacketOutcomes(t *testing.T) {
	m := &Metrics{}
	m.RecordRequest("GET", "/v1/schemes", http.StatusOK)
	m.RecordRequest("POST", "/v1/evaluate", http.StatusBadRequest)
	m.RecordRequest("GET", "unknown", http.StatusNotFound)
	m.RecordPacketOutcome("ok")
	m.RecordPacketOutcome("timeout")
	m.RecordPacketOutcome("error")
	m.RecordPacketOutcome("not_found")
	m.RecordPacketOutcome("arbitrary_untrusted") // must be ignored

	out := m.Render()
	wants := []string{
		"# HELP kenri_http_requests_total",
		"# TYPE kenri_http_requests_by_route_total counter",
		`kenri_http_requests_by_route_total{method="GET",route="/v1/schemes",status_class="2xx"} 1`,
		`kenri_http_requests_by_route_total{method="POST",route="/v1/evaluate",status_class="4xx"} 1`,
		`kenri_http_requests_by_route_total{method="GET",route="unknown",status_class="4xx"} 1`,
		"# TYPE kenri_packet_worker_outcomes_total counter",
		`kenri_packet_worker_outcomes_total{outcome="ok"} 1`,
		`kenri_packet_worker_outcomes_total{outcome="timeout"} 1`,
		`kenri_packet_worker_outcomes_total{outcome="error"} 1`,
		`kenri_packet_worker_outcomes_total{outcome="not_found"} 1`,
	}
	for _, w := range wants {
		if !strings.Contains(out, w) {
			t.Errorf("/metrics missing %q in:\n%s", w, out)
		}
	}
	if strings.Contains(out, "arbitrary_untrusted") {
		t.Errorf("unsupported outcome leaked into /metrics:\n%s", out)
	}
}

func TestMiddlewareRecordsRouteMetricsAndMethodLog(t *testing.T) {
	var logs bytes.Buffer
	m := &Metrics{}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v1/schemes", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	})
	handler := WrapWithMiddleware(mux, nil, m, &logs)

	req := httptest.NewRequest(http.MethodGet, "/v1/schemes?token=secret", nil)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	logOut := logs.String()
	if !strings.Contains(logOut, "route=/v1/schemes status=200") || !strings.Contains(logOut, "method=GET") {
		t.Fatalf("unexpected log line: %q", logOut)
	}
	if strings.Contains(logOut, "secret") {
		t.Fatalf("query param leaked into log line: %q", logOut)
	}

	rendered := m.Render()
	if !strings.Contains(rendered, `kenri_http_requests_by_route_total{method="GET",route="/v1/schemes",status_class="2xx"} 1`) {
		t.Fatalf("missing route counter in:\n%s", rendered)
	}
	if strings.Contains(rendered, "secret") {
		t.Fatalf("query param leaked into /metrics:\n%s", rendered)
	}

	line := LogLine("/v1/evaluate", 200, 12*time.Millisecond, http.MethodPost)
	if !strings.Contains(line, "method=POST") {
		t.Fatalf("LogLine missing method=POST: %q", line)
	}
}

func TestMetricsBoundsUnsupportedMethods(t *testing.T) {
	m := &Metrics{}
	m.RecordRequest("CUSTOM1", "/healthz", http.StatusMethodNotAllowed)
	m.RecordRequest("CUSTOM2", "/healthz", http.StatusMethodNotAllowed)
	m.RecordRequest("GET|injected", "/healthz", http.StatusMethodNotAllowed)
	m.RecordRequest("", "/healthz", http.StatusMethodNotAllowed)

	out := m.Render()
	if !strings.Contains(out, `kenri_http_requests_by_route_total{method="OTHER",route="/healthz",status_class="4xx"} 4`) {
		t.Fatalf("expected unsupported methods to collapse into OTHER=4, got:\n%s", out)
	}
	for _, forbidden := range []string{"CUSTOM1", "CUSTOM2", "injected"} {
		if strings.Contains(out, forbidden) {
			t.Fatalf("unbounded method %q leaked into /metrics:\n%s", forbidden, out)
		}
	}
}

func TestMiddlewareAttributesRateLimitedRequestToMatchedRoute(t *testing.T) {
	var logs bytes.Buffer
	m := &Metrics{}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /v1/evaluate", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	})
	rl := NewRateLimiter(1)
	handler := WrapWithMiddleware(mux, rl, m, &logs)

	req1 := httptest.NewRequest(http.MethodPost, "/v1/evaluate", nil)
	handler.ServeHTTP(httptest.NewRecorder(), req1)

	req2 := httptest.NewRequest(http.MethodPost, "/v1/evaluate", nil)
	rec2 := httptest.NewRecorder()
	handler.ServeHTTP(rec2, req2)
	if rec2.Code != http.StatusTooManyRequests {
		t.Fatalf("expected 429, got %d", rec2.Code)
	}

	out := m.Render()
	if !strings.Contains(out, `kenri_http_requests_by_route_total{method="POST",route="/v1/evaluate",status_class="4xx"} 1`) {
		t.Fatalf("expected 429 attributed to /v1/evaluate, got:\n%s", out)
	}
	if strings.Contains(out, `route="unknown"`) {
		t.Fatalf("expected no unknown route for matched 429, got:\n%s", out)
	}
}

func TestMetricsAuthDisabledAndDedicatedServer(t *testing.T) {
	const secret = "metrics-secret-token-for-tests-0123"

	t.Run("auth token rejects missing/invalid and allows matching bearer", func(t *testing.T) {
		metrics := &Metrics{}
		metrics.TotalRequests.Add(4)
		mux := NewMuxWithConfig(APIConfig{
			CatalogRoot:      "../../rulepacks",
			Metrics:          metrics,
			MetricsAuthToken: secret,
		})

		for _, auth := range []string{"", "Basic abc", "Bearer wrong", "Bearer ", "Bearer " + secret + " extra", "Bearer\t" + secret} {
			req := httptest.NewRequest(http.MethodGet, "/metrics", nil)
			if auth != "" {
				req.Header.Set("Authorization", auth)
			}
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, req)
			if rec.Code != http.StatusUnauthorized {
				t.Fatalf("auth %q: status = %d, want 401", auth, rec.Code)
			}
			if rec.Header().Get("WWW-Authenticate") != "Bearer" {
				t.Fatalf("auth %q: missing WWW-Authenticate: Bearer", auth)
			}
			if strings.Contains(rec.Body.String(), "kenri_http_requests_total") || strings.Contains(rec.Body.String(), secret) {
				t.Fatalf("auth %q: leaked metrics or secret: %s", auth, rec.Body.String())
			}
		}

		for _, auth := range []string{"Bearer " + secret, "bearer " + secret, "BEARER   " + secret} {
			req := httptest.NewRequest(http.MethodGet, "/metrics", nil)
			req.Header.Set("Authorization", auth)
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, req)
			if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "kenri_http_requests_total 4") {
				t.Fatalf("authorized /metrics (%q): status=%d body=%s", auth, rec.Code, rec.Body.String())
			}
			if rec.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("authorized /metrics (%q) missing Cache-Control: no-store: %v", auth, rec.Header())
			}
		}

		// Go's GET pattern also matches HEAD; verify auth is enforced on HEAD too.
		headUnauth := httptest.NewRecorder()
		mux.ServeHTTP(headUnauth, httptest.NewRequest(http.MethodHead, "/metrics", nil))
		if headUnauth.Code != http.StatusUnauthorized {
			t.Fatalf("HEAD /metrics without auth: status=%d, want 401", headUnauth.Code)
		}
		headAuthReq := httptest.NewRequest(http.MethodHead, "/metrics", nil)
		headAuthReq.Header.Set("Authorization", "Bearer "+secret)
		headAuth := httptest.NewRecorder()
		mux.ServeHTTP(headAuth, headAuthReq)
		if headAuth.Code != http.StatusOK {
			t.Fatalf("HEAD /metrics with auth: status=%d, want 200", headAuth.Code)
		}
	})

	t.Run("disabled omits /metrics route on public mux", func(t *testing.T) {
		mux := NewMuxWithConfig(APIConfig{
			CatalogRoot:     "../../rulepacks",
			Metrics:         &Metrics{},
			MetricsDisabled: true,
		})
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/metrics", nil))
		if rec.Code != http.StatusNotFound {
			t.Fatalf("disabled /metrics: status = %d, want 404", rec.Code)
		}
	})

	t.Run("dedicated metrics server enforces auth, rate limit, logs, and route isolation", func(t *testing.T) {
		metrics := &Metrics{}
		metrics.TotalRequests.Add(2)
		var logs bytes.Buffer
		srv := newMetricsServer(":0", metrics, secret, NewRateLimiter(2), &logs)
		ts := httptest.NewServer(srv.Handler)
		defer ts.Close()

		resp, err := ts.Client().Get(ts.URL + "/metrics")
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("dedicated /metrics unauth status = %d, want 401", resp.StatusCode)
		}
		if !strings.Contains(logs.String(), "route=/metrics status=401") {
			t.Fatalf("dedicated /metrics 401 not logged: %q", logs.String())
		}

		req, _ := http.NewRequest(http.MethodGet, ts.URL+"/metrics", nil)
		req.Header.Set("Authorization", "Bearer "+secret)
		resp, err = ts.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("dedicated /metrics auth status = %d, want 200", resp.StatusCode)
		}
		if resp.Header.Get("X-Content-Type-Options") != "nosniff" || resp.Header.Get("Cache-Control") != "no-store" {
			t.Fatalf("dedicated /metrics missing security headers: %v", resp.Header)
		}

		// Third request exceeds limiter quota on auth-protected dedicated server.
		resp, err = ts.Client().Get(ts.URL + "/metrics")
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusTooManyRequests {
			t.Fatalf("dedicated /metrics 3rd request status = %d, want 429", resp.StatusCode)
		}
		if !strings.Contains(logs.String(), "route=/metrics status=429") {
			t.Fatalf("dedicated /metrics 429 missing route=/metrics: %q", logs.String())
		}

		// Public routes must not be served on the dedicated metrics listener.
		resp, err = ts.Client().Get(ts.URL + "/healthz")
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("dedicated /healthz status = %d, want 404", resp.StatusCode)
		}
	})

	t.Run("dedicated metrics server without auth skips rate limit", func(t *testing.T) {
		srv := newMetricsServer(":0", &Metrics{}, "", NewRateLimiter(1), nil)
		ts := httptest.NewServer(srv.Handler)
		defer ts.Close()
		for range 2 {
			resp, err := ts.Client().Get(ts.URL + "/metrics")
			if err != nil {
				t.Fatal(err)
			}
			resp.Body.Close()
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("unauthenticated dedicated /metrics status = %d, want 200", resp.StatusCode)
			}
		}
	})

	t.Run("rate limiting applies to /metrics through WithCORSPreflight and preserves route label", func(t *testing.T) {
		rl := NewRateLimiter(1)
		m := &Metrics{}
		var logs bytes.Buffer
		mux := NewMuxWithConfig(APIConfig{
			CatalogRoot:      "../../rulepacks",
			Metrics:          m,
			MetricsAuthToken: secret,
		})
		routeMux, _ := mux.(*http.ServeMux)
		handler := wrapWithMiddleware(WithCORSPreflight(mux, nil), rl, m, &logs, nil, true, routeMux)

		req1 := httptest.NewRequest(http.MethodGet, "/metrics", nil)
		req1.RemoteAddr = "10.0.0.2:5555"
		rec1 := httptest.NewRecorder()
		handler.ServeHTTP(rec1, req1)
		if rec1.Code != http.StatusUnauthorized {
			t.Fatalf("first /metrics expected 401, got %d", rec1.Code)
		}

		req2 := httptest.NewRequest(http.MethodGet, "/metrics", nil)
		req2.RemoteAddr = "10.0.0.2:5555"
		rec2 := httptest.NewRecorder()
		handler.ServeHTTP(rec2, req2)
		if rec2.Code != http.StatusTooManyRequests {
			t.Fatalf("second /metrics expected 429, got %d", rec2.Code)
		}
		if !strings.Contains(logs.String(), "route=/metrics status=429") {
			t.Fatalf("429 log missing route=/metrics: %q", logs.String())
		}
		if !strings.Contains(m.Render(), `kenri_http_requests_by_route_total{method="GET",route="/metrics",status_class="4xx"} 2`) {
			t.Fatalf("metrics missing /metrics 4xx count=2:\n%s", m.Render())
		}

		// Health probes remain exempt.
		reqH := httptest.NewRequest(http.MethodGet, "/healthz", nil)
		reqH.RemoteAddr = "10.0.0.2:5555"
		recH := httptest.NewRecorder()
		handler.ServeHTTP(recH, reqH)
		if recH.Code != http.StatusOK {
			t.Fatalf("/healthz expected 200 (exempt), got %d", recH.Code)
		}
	})

	t.Run("parseMetricsAuthToken rejects whitespace-only values", func(t *testing.T) {
		for _, tc := range []struct {
			raw     string
			want    string
			wantErr bool
		}{
			{"", "", false},
			{"  " + secret + " ", secret, false},
			{"   ", "", true},
			{"\n\t", "", true},
			{"too-short", "", true},
		} {
			got, err := parseMetricsAuthToken(tc.raw)
			if (err != nil) != tc.wantErr || got != tc.want {
				t.Errorf("parseMetricsAuthToken(%q) = (%q, %v), want (%q, err=%v)", tc.raw, got, err, tc.want, tc.wantErr)
			}
		}
	})

	t.Run("parseBoolEnv validates METRICS_DISABLED values", func(t *testing.T) {
		for _, tc := range []struct {
			raw     string
			want    bool
			wantErr bool
		}{
			{"", false, false},
			{"  true ", true, false},
			{"1", true, false},
			{"false", false, false},
			{"0", false, false},
			{"tru", false, true},
		} {
			got, err := parseBoolEnv("METRICS_DISABLED", tc.raw)
			if (err != nil) != tc.wantErr || got != tc.want {
				t.Errorf("parseBoolEnv(%q) = (%v, %v), want (%v, err=%v)", tc.raw, got, err, tc.want, tc.wantErr)
			}
		}
	})

	t.Run("serveAll shuts down both servers on context cancellation and on bind failure", func(t *testing.T) {
		reservePort := func(t *testing.T) string {
			t.Helper()
			ln, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			addr := ln.Addr().String()
			ln.Close()
			return addr
		}
		const probeHeader = "X-ServeAll-Test-Probe"
		probeHandler := func(id string) http.Handler {
			return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set(probeHeader, id)
				w.WriteHeader(http.StatusNoContent)
			})
		}

		// Retry if another process grabs a released ephemeral port before serveAll binds.
		var addr1, addr2 string
		var cancel context.CancelFunc
		var done chan error
		for attempt := range 5 {
			addr1, addr2 = reservePort(t), reservePort(t)
			var ctx context.Context
			ctx, cancel = context.WithCancel(context.Background())
			done = make(chan error, 1)
			go func(a1, a2 string) {
				done <- serveAll(ctx, newServer(a1, probeHandler("s1")), newServer(a2, probeHandler("s2")))
			}(addr1, addr2)

			ready := true
			client := &http.Client{Timeout: 100 * time.Millisecond}
			deadline := time.Now().Add(2 * time.Second)
			for _, pair := range [][2]string{{addr1, "s1"}, {addr2, "s2"}} {
				for {
					select {
					case err := <-done:
						cancel()
						if errors.Is(err, syscall.EADDRINUSE) && attempt < 4 {
							ready = false
							break
						}
						t.Fatalf("serveAll exited early while starting: %v", err)
					default:
					}
					if !ready {
						break
					}
					resp, err := client.Get("http://" + pair[0] + "/")
					if err == nil {
						got := resp.Header.Get(probeHeader)
						resp.Body.Close()
						if got == pair[1] {
							break
						}
					}
					if time.Now().After(deadline) {
						cancel()
						t.Fatalf("server %s did not start listening", pair[0])
					}
					time.Sleep(10 * time.Millisecond)
				}
				if !ready {
					break
				}
			}
			if ready {
				break
			}
		}
		cancel()
		select {
		case err := <-done:
			if err != nil {
				t.Fatalf("serveAll cancel returned error: %v", err)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("serveAll did not exit after cancel")
		}
		for _, addr := range []string{addr1, addr2} {
			if c, err := net.DialTimeout("tcp", addr, 100*time.Millisecond); err == nil {
				c.Close()
				t.Fatalf("server %s still accepting connections after cancel", addr)
			}
		}

		occupied, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		defer occupied.Close()

		ctx2, cancel2 := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel2()
		err = serveAll(ctx2, newServer("127.0.0.1:0", http.NotFoundHandler()), newServer(occupied.Addr().String(), http.NotFoundHandler()))
		if !errors.Is(err, syscall.EADDRINUSE) {
			t.Fatalf("expected EADDRINUSE from serveAll, got %v", err)
		}
		if ctx2.Err() != nil {
			t.Fatalf("serveAll waited for parent deadline instead of cancelling sibling: %v", ctx2.Err())
		}
	})
}
