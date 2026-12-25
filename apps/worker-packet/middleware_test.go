package main

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func TestRecoveryReturnsJSON500WithoutPanicDetails(t *testing.T) {
	cases := []struct {
		name       string
		status     int
		wantCode   int
		wantLogged string
	}{
		{name: "panic before response", status: 0, wantCode: http.StatusInternalServerError, wantLogged: "status=500 "},
		{name: "panic after response", status: http.StatusAccepted, wantCode: http.StatusAccepted, wantLogged: "status=202 "},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var logs bytes.Buffer
			metrics := &WorkerMetrics{}
			handler := withRecoveryAndAccessLog(
				http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					if tc.status != 0 {
						w.WriteHeader(tc.status)
					}
					panic("test panic secret")
				}),
				metrics, &logs,
			)
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/render", nil))
			if rec.Code != tc.wantCode {
				t.Fatalf("code = %d, want %d (body %s)", rec.Code, tc.wantCode, rec.Body.String())
			}
			if strings.Contains(rec.Body.String(), "test panic") || strings.Contains(logs.String(), "test panic") {
				t.Error("panic details must not leak into body or logs")
			}
			if tc.status == 0 {
				if !strings.Contains(rec.Body.String(), `"internal_error"`) {
					t.Errorf("expected JSON internal_error body, got %s", rec.Body.String())
				}
				if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
					t.Errorf("Content-Type = %q, want application/json", ct)
				}
			}
			if !strings.Contains(logs.String(), tc.wantLogged) {
				t.Errorf("unexpected logged status: %s", logs.String())
			}
			if got := metrics.Panics.Load(); got != 1 {
				t.Errorf("panics metric = %d, want 1", got)
			}
		})
	}
}

func TestRecoveryRepanicsErrAbortHandler(t *testing.T) {
	handler := withRecoveryAndAccessLog(
		http.HandlerFunc(func(http.ResponseWriter, *http.Request) { panic(http.ErrAbortHandler) }),
		&WorkerMetrics{}, nil,
	)
	defer func() {
		if recovered := recover(); recovered != http.ErrAbortHandler {
			t.Fatalf("recovered %v, want http.ErrAbortHandler re-panicked", recovered)
		}
	}()
	handler.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/healthz", nil))
}

func TestAccessLogIsPayloadFree(t *testing.T) {
	root := t.TempDir()
	writeFile(t, filepath.Join(root, "sample.json"), `{
		"scheme_id": "in.example.merit-scholarship",
		"version": "0.2.0",
		"fields": {
			"applicant_dob": { "from": "dob", "required": true }
		}
	}`)
	idx, err := BuildTemplateIndex(root)
	if err != nil {
		t.Fatal(err)
	}
	var logs bytes.Buffer
	handler := NewMuxWithConfig(WorkerConfig{
		AuthToken: testWorkerToken,
		Index:     idx,
		Metrics:   &WorkerMetrics{},
		LogWriter: &logs,
	})

	body := `{"template":"sample.json","data":{"dob":"1999-12-31-secret-dob"}}`
	req := httptest.NewRequest(http.MethodPost, "/v1/render?applicant=secret-query", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+testWorkerToken)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("render status = %d, body %s", rec.Code, rec.Body.String())
	}

	unknown := httptest.NewRequest(http.MethodGet, "/v1/secret-path-segment", nil)
	handler.ServeHTTP(httptest.NewRecorder(), unknown)

	out := logs.String()
	for _, leak := range []string{testWorkerToken, "secret-dob", "secret-query", "secret-path-segment", "sample.json"} {
		if strings.Contains(out, leak) {
			t.Errorf("access log leaked %q: %s", leak, out)
		}
	}
	lines := strings.Split(strings.TrimSpace(out), "\n")
	if len(lines) != 2 {
		t.Fatalf("got %d log lines, want 2: %q", len(lines), out)
	}
	if !strings.HasPrefix(lines[0], "method=POST route=/v1/render status=200 latency_ms=") {
		t.Errorf("render log line = %q", lines[0])
	}
	if !strings.HasPrefix(lines[1], "method=GET route=other status=404 latency_ms=") {
		t.Errorf("unknown-path log line = %q", lines[1])
	}
}

func TestAccessLogConcurrentLinesStayWhole(t *testing.T) {
	var logs bytes.Buffer
	handler := withRecoveryAndAccessLog(
		http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNoContent) }),
		&WorkerMetrics{}, &logs,
	)
	const n = 50
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			handler.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/healthz", nil))
		}()
	}
	wg.Wait()
	lines := strings.Split(strings.TrimSpace(logs.String()), "\n")
	if len(lines) != n {
		t.Fatalf("got %d lines, want %d", len(lines), n)
	}
	for _, line := range lines {
		if !strings.HasPrefix(line, "method=GET route=/healthz status=204 latency_ms=") {
			t.Fatalf("malformed log line %q", line)
		}
	}
}

func TestMetricsExposePanicsCounter(t *testing.T) {
	m := &WorkerMetrics{}
	m.Panics.Add(2)
	if !strings.Contains(m.Render(), "kenri_worker_panics_total 2\n") {
		t.Fatalf("metrics output missing panics counter:\n%s", m.Render())
	}
}
