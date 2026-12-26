package main

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"strings"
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
