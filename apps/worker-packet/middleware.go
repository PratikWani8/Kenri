package main

import (
	"fmt"
	"io"
	"net/http"
	"sync"
	"time"
)

// accessLogLine formats one payload-free access log entry. It carries only the
// method, an allowlisted route, the status and the latency: never the query
// string, request body, headers or auth token.
func accessLogLine(method, route string, status int, latency time.Duration) string {
	return fmt.Sprintf("method=%s route=%s status=%d latency_ms=%d", method, route, status, latency.Milliseconds())
}

// logRoute maps a request to a fixed route label so unknown paths (which may
// carry user input) are never written to the log verbatim.
func logRoute(r *http.Request) string {
	switch r.URL.Path {
	case "/healthz", "/readyz", "/metrics", "/v1/render":
		return r.URL.Path
	default:
		return "other"
	}
}

func logMethod(r *http.Request) string {
	switch r.Method {
	case http.MethodGet, http.MethodHead, http.MethodPost, http.MethodPut,
		http.MethodPatch, http.MethodDelete, http.MethodOptions:
		return r.Method
	default:
		return "OTHER"
	}
}

// withRecoveryAndAccessLog wraps next with panic recovery and, when logWriter
// is non-nil, one payload-free access log line per request. A panic before the
// response is committed becomes a JSON 500 with a generic message; the panic
// value is never written to the response or the log.
func withRecoveryAndAccessLog(next http.Handler, metrics *WorkerMetrics, logWriter io.Writer) http.Handler {
	var logMu sync.Mutex
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		rec := &statusRecorder{ResponseWriter: w, status: http.StatusOK}

		defer func() {
			if logWriter == nil {
				return
			}
			status := rec.status
			if !rec.wroteHeader {
				status = 0
			}
			line := accessLogLine(logMethod(r), logRoute(r), status, time.Since(start))
			logMu.Lock()
			defer logMu.Unlock()
			_, _ = fmt.Fprintln(logWriter, line)
		}()

		// Registered after the logging defer so it runs first and the log
		// sees the recovered 500.
		defer func() {
			if recovered := recover(); recovered != nil {
				if recovered == http.ErrAbortHandler {
					panic(recovered)
				}
				if metrics != nil {
					metrics.Panics.Add(1)
				}
				if !rec.wroteHeader {
					writeError(rec, http.StatusInternalServerError, "internal_error", "internal server error")
				}
			}
		}()

		next.ServeHTTP(rec, r)
	})
}

// statusRecorder captures the final HTTP response status.
type statusRecorder struct {
	http.ResponseWriter
	status      int
	wroteHeader bool
}

func (sr *statusRecorder) WriteHeader(code int) {
	if sr.wroteHeader {
		return
	}
	// Informational responses do not finalize the status.
	if code >= 100 && code < 200 && code != http.StatusSwitchingProtocols {
		sr.ResponseWriter.WriteHeader(code)
		return
	}
	sr.status = code
	sr.wroteHeader = true
	sr.ResponseWriter.WriteHeader(code)
}

func (sr *statusRecorder) Write(data []byte) (int, error) {
	if !sr.wroteHeader {
		sr.WriteHeader(http.StatusOK)
	}
	return sr.ResponseWriter.Write(data)
}

func (sr *statusRecorder) Unwrap() http.ResponseWriter {
	return sr.ResponseWriter
}
