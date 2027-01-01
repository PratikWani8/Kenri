package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// requestDurationBuckets defines fixed Prometheus histogram upper bounds (seconds).
var requestDurationBuckets = []float64{
	0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
}

type latencyHistogram struct {
	buckets []uint64
	count   uint64
	sum     float64
}

// Metrics tracks payload-free request counts and latency histograms (#65, #303, #433).
type Metrics struct {
	TotalRequests atomic.Int64
	RateLimited   atomic.Int64
	Panics        atomic.Int64

	mu             sync.Mutex
	byRoute        map[string]int64
	packetOutcomes map[string]int64
	durations      map[string]*latencyHistogram
}

func statusClass(status int) string {
	switch {
	case status >= 200 && status < 300:
		return "2xx"
	case status >= 300 && status < 400:
		return "3xx"
	case status >= 400 && status < 500:
		return "4xx"
	case status >= 500 && status < 600:
		return "5xx"
	default:
		return "other"
	}
}

func normalizeMethod(method string) string {
	switch method {
	case http.MethodGet,
		http.MethodHead,
		http.MethodPost,
		http.MethodPut,
		http.MethodPatch,
		http.MethodDelete,
		http.MethodConnect,
		http.MethodOptions,
		http.MethodTrace:
		return method
	default:
		return "OTHER"
	}
}

// RecordRequest increments the bounded (method, route, status_class) counter.
func (m *Metrics) RecordRequest(method, route string, status int) {
	if m == nil {
		return
	}
	method = normalizeMethod(method)
	if route == "" {
		route = "unknown"
	}
	key := method + "|" + route + "|" + statusClass(status)
	m.mu.Lock()
	if m.byRoute == nil {
		m.byRoute = make(map[string]int64)
	}
	m.byRoute[key]++
	m.mu.Unlock()
}

// RecordDuration observes a request duration in the bounded-bucket
// kenri_http_request_duration_seconds histogram keyed by normalized method and route.
func (m *Metrics) RecordDuration(method, route string, d time.Duration) {
	if m == nil {
		return
	}
	method = normalizeMethod(method)
	if route == "" {
		route = "unknown"
	}
	if d < 0 {
		d = 0
	}
	secs := d.Seconds()
	key := method + "|" + route

	m.mu.Lock()
	if m.durations == nil {
		m.durations = make(map[string]*latencyHistogram)
	}
	h := m.durations[key]
	if h == nil {
		h = &latencyHistogram{
			buckets: make([]uint64, len(requestDurationBuckets)),
		}
		m.durations[key] = h
	}
	h.count++
	h.sum += secs
	for i, bound := range requestDurationBuckets {
		if secs <= bound {
			h.buckets[i]++
		}
	}
	m.mu.Unlock()
}

// RecordPacketOutcome increments the packet-worker outcome counter for one of
// the four allowlisted outcomes: ok, timeout, error, not_found.
func (m *Metrics) RecordPacketOutcome(outcome string) {
	if m == nil {
		return
	}
	switch outcome {
	case "ok", "timeout", "error", "not_found":
	default:
		return
	}
	m.mu.Lock()
	if m.packetOutcomes == nil {
		m.packetOutcomes = make(map[string]int64)
	}
	m.packetOutcomes[outcome]++
	m.mu.Unlock()
}

// Render returns payload-free Prometheus text exposition for /metrics.
func (m *Metrics) Render() string {
	if m == nil {
		m = &Metrics{}
	}
	var b strings.Builder
	fmt.Fprintf(
		&b,
		"# HELP kenri_http_requests_total Total HTTP requests received.\n"+
			"# TYPE kenri_http_requests_total counter\n"+
			"kenri_http_requests_total %d\n"+
			"# HELP kenri_http_rate_limited_total Requests rejected by the rate limiter.\n"+
			"# TYPE kenri_http_rate_limited_total counter\n"+
			"kenri_http_rate_limited_total %d\n"+
			"# HELP kenri_http_panics_total Handler panics recovered by middleware.\n"+
			"# TYPE kenri_http_panics_total counter\n"+
			"kenri_http_panics_total %d\n",
		m.TotalRequests.Load(), m.RateLimited.Load(), m.Panics.Load(),
	)

	m.mu.Lock()
	routeKeys := make([]string, 0, len(m.byRoute))
	for k := range m.byRoute {
		routeKeys = append(routeKeys, k)
	}
	sort.Strings(routeKeys)
	if len(routeKeys) > 0 {
		b.WriteString("# HELP kenri_http_requests_by_route_total HTTP requests by method, normalized route, and status class.\n")
		b.WriteString("# TYPE kenri_http_requests_by_route_total counter\n")
		for _, k := range routeKeys {
			parts := strings.SplitN(k, "|", 3)
			fmt.Fprintf(&b, "kenri_http_requests_by_route_total{method=%q,route=%q,status_class=%q} %d\n",
				parts[0], parts[1], parts[2], m.byRoute[k])
		}
	}

	durationKeys := make([]string, 0, len(m.durations))
	for k := range m.durations {
		durationKeys = append(durationKeys, k)
	}
	sort.Strings(durationKeys)
	if len(durationKeys) > 0 {
		b.WriteString("# HELP kenri_http_request_duration_seconds HTTP request duration in seconds by method and normalized route.\n")
		b.WriteString("# TYPE kenri_http_request_duration_seconds histogram\n")
		for _, k := range durationKeys {
			parts := strings.SplitN(k, "|", 2)
			h := m.durations[k]
			for i, bound := range requestDurationBuckets {
				le := strconv.FormatFloat(bound, 'f', -1, 64)
				fmt.Fprintf(&b, "kenri_http_request_duration_seconds_bucket{method=%q,route=%q,le=%q} %d\n",
					parts[0], parts[1], le, h.buckets[i])
			}
			fmt.Fprintf(&b, "kenri_http_request_duration_seconds_bucket{method=%q,route=%q,le=\"+Inf\"} %d\n",
				parts[0], parts[1], h.count)
			fmt.Fprintf(&b, "kenri_http_request_duration_seconds_sum{method=%q,route=%q} %s\n",
				parts[0], parts[1], strconv.FormatFloat(h.sum, 'g', -1, 64))
			fmt.Fprintf(&b, "kenri_http_request_duration_seconds_count{method=%q,route=%q} %d\n",
				parts[0], parts[1], h.count)
		}
	}

	outcomeKeys := make([]string, 0, len(m.packetOutcomes))
	for k := range m.packetOutcomes {
		outcomeKeys = append(outcomeKeys, k)
	}
	sort.Strings(outcomeKeys)
	if len(outcomeKeys) > 0 {
		b.WriteString("# HELP kenri_packet_worker_outcomes_total Packet-worker execution outcomes.\n")
		b.WriteString("# TYPE kenri_packet_worker_outcomes_total counter\n")
		for _, k := range outcomeKeys {
			fmt.Fprintf(&b, "kenri_packet_worker_outcomes_total{outcome=%q} %d\n", k, m.packetOutcomes[k])
		}
	}
	m.mu.Unlock()
	return b.String()
}

// RateLimiter implements a simple per-IP token bucket (#63).
const defaultRateLimitWindow = time.Minute

type rateLimitBucket struct {
	count     int
	expiresAt time.Time
}

// RateLimiter implements a concurrency-safe,
// fixed-window per-IP rate limiter.
type RateLimiter struct {
	mu          sync.Mutex
	buckets     map[string]rateLimitBucket
	limit       int
	window      time.Duration
	now         func() time.Time
	nextCleanup time.Time
	maxBuckets  int
}

// DefaultMaxRateLimitBuckets bounds limiter memory under IP churn.
const DefaultMaxRateLimitBuckets = 10000

func NewRateLimiter(limit int) *RateLimiter {
	return NewRateLimiterWithWindow(
		limit,
		defaultRateLimitWindow,
	)
}

func NewRateLimiterWithWindow(
	limit int,
	window time.Duration,
) *RateLimiter {
	if window <= 0 {
		window = defaultRateLimitWindow
	}

	return &RateLimiter{
		buckets:    make(map[string]rateLimitBucket),
		limit:      limit,
		window:     window,
		now:        time.Now,
		maxBuckets: DefaultMaxRateLimitBuckets,
	}
}

// windowResetSeconds is the ceiling of the limiter window. The fallback returns
// below reuse it so a sub-second window never reports a zero reset, which would
// tell a client to retry immediately.
func (rl *RateLimiter) windowResetSeconds() int {
	secs := int(math.Ceil(rl.window.Seconds()))
	if secs < 0 {
		return 0
	}
	return secs
}

func (rl *RateLimiter) Allow(ip string) bool {
	allowed, _, _ := rl.AllowWithInfo(ip)
	return allowed
}

// AllowWithInfo reports whether the request is allowed plus the remaining
// quota and seconds until the caller's window resets, for X-RateLimit-*.
func (rl *RateLimiter) AllowWithInfo(ip string) (allowed bool, remaining int, resetSeconds int) {
	rl.mu.Lock()
	defer rl.mu.Unlock()

	now := rl.now()

	// Periodically remove expired client buckets.
	if !now.Before(rl.nextCleanup) {
		for key, bucket := range rl.buckets {
			if !now.Before(bucket.expiresAt) {
				delete(rl.buckets, key)
			}
		}
		rl.nextCleanup = now.Add(rl.window)
	}

	if rl.limit <= 0 {
		return false, 0, rl.windowResetSeconds()
	}

	bucket, exists := rl.buckets[ip]
	if !exists || !now.Before(bucket.expiresAt) {
		if !exists && rl.maxBuckets > 0 && len(rl.buckets) >= rl.maxBuckets {
			// Bound memory: sweep expired buckets once, then fail closed
			// for brand-new clients rather than growing without limit.
			for key, b := range rl.buckets {
				if !now.Before(b.expiresAt) {
					delete(rl.buckets, key)
				}
			}
			if len(rl.buckets) >= rl.maxBuckets {
				return false, 0, rl.windowResetSeconds()
			}
		}
		bucket = rateLimitBucket{expiresAt: now.Add(rl.window)}
	}

	// Round up: with one second left, "0" would tell a client to retry
	// immediately and disagree with the Retry-After header on a 429.
	reset := int(math.Ceil(bucket.expiresAt.Sub(now).Seconds()))
	if reset < 0 {
		reset = 0
	}
	if bucket.count >= rl.limit {
		rl.buckets[ip] = bucket
		return false, 0, reset
	}

	bucket.count++
	rl.buckets[ip] = bucket
	return true, rl.limit - bucket.count, reset
}

// TrustedProxies holds CIDRs whose X-Forwarded-For header may be trusted.
type TrustedProxies struct {
	nets []*net.IPNet
}

// ParseTrustedProxies parses a comma-separated CIDR list (bare IPs are
// treated as /32 or /128). Empty input means trust nobody.
func ParseTrustedProxies(spec string) (*TrustedProxies, error) {
	tp := &TrustedProxies{}
	for _, part := range strings.Split(spec, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		if !strings.Contains(part, "/") {
			if ip := net.ParseIP(part); ip != nil {
				if ip.To4() != nil {
					part += "/32"
				} else {
					part += "/128"
				}
			}
		}
		_, network, err := net.ParseCIDR(part)
		if err != nil {
			return nil, fmt.Errorf("invalid trusted proxy CIDR %q: %w", part, err)
		}
		tp.nets = append(tp.nets, network)
	}
	return tp, nil
}

func (tp *TrustedProxies) trusts(ip string) bool {
	if tp == nil {
		return false
	}
	parsed := net.ParseIP(ip)
	if parsed == nil {
		return false
	}
	for _, network := range tp.nets {
		if network.Contains(parsed) {
			return true
		}
	}
	return false
}

// clientIPForRequest returns the peer IP, honouring X-Forwarded-For only
// when the direct peer is a configured trusted proxy.
func clientIPForRequest(r *http.Request, trusted *TrustedProxies) string {
	peer := clientIP(r.RemoteAddr)
	if trusted.trusts(peer) {
		if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
			first := strings.TrimSpace(strings.Split(xff, ",")[0])
			if ip := net.ParseIP(first); ip != nil {
				return ip.String()
			}
		}
	}
	return peer
}

// clientIP extracts the network peer IP without its port.
// Forwarded headers are not trusted.
func clientIP(remoteAddr string) string {
	host, _, err := net.SplitHostPort(remoteAddr)

	if err != nil {
		host = remoteAddr
	}

	if ip := net.ParseIP(host); ip != nil {
		return ip.String()
	}

	return host
}

const (
	requestIDHeader = "X-Request-Id"
	maxRequestIDLen = 64
)

type requestIDContextKey struct{}

var requestIDFallbackSeq atomic.Uint64

// isValidRequestID reports whether raw is a non-empty bounded ASCII token
// containing only safe identifier characters ([A-Za-z0-9._-]).
func isValidRequestID(raw string) bool {
	if len(raw) == 0 || len(raw) > maxRequestIDLen {
		return false
	}
	for i := 0; i < len(raw); i++ {
		c := raw[i]
		if (c >= 'a' && c <= 'z') ||
			(c >= 'A' && c <= 'Z') ||
			(c >= '0' && c <= '9') ||
			c == '-' || c == '_' || c == '.' {
			continue
		}
		return false
	}
	return true
}

// ResolveRequestID returns raw if it is a valid bounded ASCII request ID,
// otherwise generates a fresh 32-character hex request ID.
func ResolveRequestID(raw string) string {
	raw = strings.TrimSpace(raw)
	if isValidRequestID(raw) {
		return raw
	}
	var buf [16]byte
	if _, err := rand.Read(buf[:]); err == nil {
		return hex.EncodeToString(buf[:])
	}
	seq := requestIDFallbackSeq.Add(1)
	return fmt.Sprintf("req-%x-%x", time.Now().UnixNano(), seq)
}

func withRequestID(ctx context.Context, id string) context.Context {
	return context.WithValue(ctx, requestIDContextKey{}, id)
}

func requestIDFromContext(ctx context.Context) string {
	if ctx == nil {
		return ""
	}
	if v, ok := ctx.Value(requestIDContextKey{}).(string); ok {
		return v
	}
	return ""
}

func requestIDFromRequest(r *http.Request) string {
	if r == nil {
		return ""
	}
	if id := requestIDFromContext(r.Context()); id != "" {
		return id
	}
	return ResolveRequestID(r.Header.Get(requestIDHeader))
}

// LogLine formats an allowlisted structured log entry with zero request-body PII (#64, #303, #433).
// Optional trailing arguments are method (index 0) and requestID (index 1).
func LogLine(route string, status int, latency time.Duration, method ...string) string {
	m := "UNKNOWN"
	if len(method) > 0 && method[0] != "" {
		m = method[0]
	}
	base := fmt.Sprintf("route=%s status=%d latency_ms=%d method=%s", route, status, latency.Milliseconds(), m)
	if len(method) > 1 && isValidRequestID(method[1]) {
		return base + " request_id=" + method[1]
	}
	return base
}

// WrapWithMiddleware applies rate limiting, metrics,
// and concurrency-safe allowlisted logging.
func WrapWithMiddleware(
	next http.Handler,
	rl *RateLimiter,
	m *Metrics,
	logWriter io.Writer,
) http.Handler {
	return WrapWithMiddlewareOptions(next, rl, m, logWriter, nil)
}

// WrapWithMiddlewareOptions is WrapWithMiddleware plus trusted-proxy
// handling for client IP extraction.
func WrapWithMiddlewareOptions(
	next http.Handler,
	rl *RateLimiter,
	m *Metrics,
	logWriter io.Writer,
	trusted *TrustedProxies,
) http.Handler {
	return wrapWithMiddleware(next, rl, m, logWriter, trusted, false, nil)
}

func wrapWithMiddleware(
	next http.Handler,
	rl *RateLimiter,
	m *Metrics,
	logWriter io.Writer,
	trusted *TrustedProxies,
	rateLimitMetrics bool,
	routeMux *http.ServeMux,
) http.Handler {
	var logMu sync.Mutex

	return http.HandlerFunc(
		func(w http.ResponseWriter, r *http.Request) {
			start := time.Now()
			reqID := ResolveRequestID(r.Header.Get(requestIDHeader))
			r = r.WithContext(withRequestID(r.Context(), reqID))

			recorder := &statusRecorder{
				ResponseWriter: w,
				status:         http.StatusOK,
			}

			setSecurityHeaders(recorder)
			recorder.Header().Set(requestIDHeader, reqID)
			completed := false

			if m != nil {
				m.TotalRequests.Add(1)
			}

			defer func() {
				elapsed := time.Since(start)
				status := recorder.status

				// A handler that aborted before committing
				// a response has no actual HTTP status.
				if !completed && !recorder.wroteHeader {
					status = 0
				}

				route := logRoute(r)
				if m != nil {
					m.RecordRequest(r.Method, route, status)
					m.RecordDuration(r.Method, route, elapsed)
				}

				if logWriter == nil {
					return
				}

				line := LogLine(
					route,
					status,
					elapsed,
					r.Method,
					reqID,
				)

				if !completed {
					line += " outcome=aborted"
				}

				logMu.Lock()
				defer logMu.Unlock()

				_, _ = fmt.Fprintln(logWriter, line)
			}()

			// Recover handler panics into a safe JSON 500. Registered after
			// the logging defer so it runs first and the log sees status 500.
			defer func() {
				if recovered := recover(); recovered != nil {
					// http.ErrAbortHandler is how a handler aborts a response on
					// purpose; net/http expects it to propagate, not to become a
					// JSON 500.
					if recovered == http.ErrAbortHandler {
						panic(recovered)
					}
					if m != nil {
						m.Panics.Add(1)
					}
					if !recorder.wroteHeader {
						writeError(recorder, http.StatusInternalServerError, "internal_error", "internal server error")
					}
					completed = true
				}
			}()

			if rl != nil && !isRateLimitExempt(r.URL.Path, rateLimitMetrics) {
				allowed, remaining, reset := rl.AllowWithInfo(clientIPForRequest(r, trusted))
				recorder.Header().Set("X-RateLimit-Limit", strconv.Itoa(rl.limit))
				recorder.Header().Set("X-RateLimit-Remaining", strconv.Itoa(remaining))
				recorder.Header().Set("X-RateLimit-Reset", strconv.Itoa(reset))
				if !allowed {
					if m != nil {
						m.RateLimited.Add(1)
					}
					if r.Pattern == "" {
						mux := routeMux
						if mux == nil {
							mux, _ = next.(*http.ServeMux)
						}
						if mux != nil {
							_, pattern := mux.Handler(r)
							if pattern != "" {
								r.Pattern = pattern
							}
						}
					}

					// Same value as X-RateLimit-Reset, so the two headers agree.
					recorder.Header().Set(
						"Retry-After",
						fmt.Sprintf("%d", reset),
					)

					writeError(
						recorder,
						http.StatusTooManyRequests,
						"rate_limited",
						"too many requests",
					)

					completed = true
					return
				}
			}

			next.ServeHTTP(recorder, r)

			completed = true
		},
	)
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
func isRateLimitExempt(path string, rateLimitMetrics bool) bool {
	switch path {
	case "/healthz", "/readyz":
		return true
	case "/metrics":
		return !rateLimitMetrics
	default:
		return false
	}
}

func logRoute(r *http.Request) string {
	switch r.Pattern {
	case "GET /v1/schemes":
		return "/v1/schemes"

	case "GET /v1/schemes/{id}/versions":
		return "/v1/schemes/{id}/versions"

	case "POST /v1/evaluate":
		return "/v1/evaluate"

	case "POST /v1/screen":
		return "/v1/screen"

	case "POST /v1/packets":
		return "/v1/packets"

	case "GET /healthz":
		return "/healthz"

	case "GET /readyz":
		return "/readyz"

	case "GET /metrics":
		return "/metrics"

	default:
		return "unknown"
	}
}

// setSecurityHeaders applies baseline HTTP security headers across all responses
// (JSON endpoints, /metrics, errors, and CORS preflights).
func setSecurityHeaders(w http.ResponseWriter) {
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("X-Frame-Options", "DENY")
}

const corsExposeHeaders = "Retry-After, X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset, X-Request-Id"

// canonicalizeCORSOrigin validates and canonicalizes a single http/https origin
// by lowercasing scheme/host and stripping scheme-default ports (:80, :443).
func canonicalizeCORSOrigin(raw string) (string, error) {
	origin := strings.TrimSpace(raw)
	if origin == "*" {
		return "", fmt.Errorf("wildcard CORS origin '*' is not allowed")
	}
	parsed, err := url.Parse(origin)
	scheme := ""
	if parsed != nil {
		scheme = strings.ToLower(parsed.Scheme)
	}
	if err != nil || (scheme != "http" && scheme != "https") ||
		parsed.Hostname() == "" || parsed.User != nil ||
		parsed.Path != "" || parsed.RawQuery != "" || parsed.Fragment != "" {
		return "", fmt.Errorf("invalid CORS origin %q: expected scheme://host[:port]", origin)
	}
	host := strings.ToLower(parsed.Hostname())
	if strings.Contains(host, ":") {
		host = "[" + host + "]"
	}
	port := parsed.Port()
	if port != "" && !((scheme == "http" && port == "80") || (scheme == "https" && port == "443")) {
		host = host + ":" + port
	}
	return scheme + "://" + host, nil
}

// ParseCORSAllowedOrigins parses a comma-separated list of explicit http/https
// origins from CORS_ALLOWED_ORIGINS. Wildcard "*" is always rejected.
func ParseCORSAllowedOrigins(raw string) ([]string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil, nil
	}
	parts := strings.Split(raw, ",")
	origins := make([]string, 0, len(parts))
	seen := make(map[string]struct{}, len(parts))
	for _, part := range parts {
		origin := strings.TrimSpace(part)
		if origin == "" {
			continue
		}
		normalized, err := canonicalizeCORSOrigin(origin)
		if err != nil {
			return nil, err
		}
		if _, exists := seen[normalized]; !exists {
			seen[normalized] = struct{}{}
			origins = append(origins, normalized)
		}
	}
	return origins, nil
}

func buildCORSAllowlist(allowedOrigins []string) map[string]struct{} {
	allow := make(map[string]struct{}, len(allowedOrigins))
	for _, o := range allowedOrigins {
		o = strings.TrimSpace(o)
		if o == "" || o == "*" {
			continue
		}
		if normalized, err := canonicalizeCORSOrigin(o); err == nil {
			allow[normalized] = struct{}{}
		}
	}
	return allow
}

// WithCORSHeaders applies baseline security headers and strict allowlisted CORS
// response headers (including Access-Control-Expose-Headers for rate-limit
// metadata). Keep this outermost so middleware-generated 429 and recovered 500
// responses retain CORS and security headers for allowed browser callers.
func WithCORSHeaders(next http.Handler, allowedOrigins []string) http.Handler {
	allow := buildCORSAllowlist(allowedOrigins)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		setSecurityHeaders(w)
		if len(allow) == 0 {
			next.ServeHTTP(w, r)
			return
		}
		origin := r.Header.Get("Origin")
		if origin == "" {
			next.ServeHTTP(w, r)
			return
		}
		w.Header().Add("Vary", "Origin")
		if _, ok := allow[origin]; ok {
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Access-Control-Expose-Headers", corsExposeHeaders)
		}
		next.ServeHTTP(w, r)
	})
}

// WithCORSPreflight handles CORS OPTIONS preflight requests against the strict
// origin allowlist. Wrap this inside WrapWithMiddlewareOptions so preflights
// remain rate-limited, counted in metrics, and logged.
func WithCORSPreflight(next http.Handler, allowedOrigins []string) http.Handler {
	allow := buildCORSAllowlist(allowedOrigins)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if len(allow) == 0 {
			next.ServeHTTP(w, r)
			return
		}
		origin := r.Header.Get("Origin")
		if origin == "" {
			next.ServeHTTP(w, r)
			return
		}
		isPreflight := r.Method == http.MethodOptions && r.Header.Get("Access-Control-Request-Method") != ""
		if !isPreflight {
			next.ServeHTTP(w, r)
			return
		}
		if _, ok := allow[origin]; !ok {
			writeError(w, http.StatusForbidden, "cors_origin_denied", "origin not allowed")
			return
		}
		w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "Content-Type, X-Request-Id")
		w.Header().Set("Access-Control-Max-Age", "600")
		w.WriteHeader(http.StatusNoContent)
	})
}

// WithCORS enforces an opt-in strict origin allowlist (headers + preflight).
// When allowedOrigins is empty, no Access-Control-Allow-Origin header is
// emitted. Wildcard "*" is never accepted or emitted.
func WithCORS(next http.Handler, allowedOrigins []string) http.Handler {
	return WithCORSHeaders(WithCORSPreflight(next, allowedOrigins), allowedOrigins)
}
