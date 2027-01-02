package monitor

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"mime"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	MaxResponseBytes       = 2 << 20 // 2 MB
	MaxRobotsCacheSize     = 256
	MaxValidatorsCacheSize = 1024
	DefaultMaxRetries      = 2
	DefaultBaseRetryDelay  = 100 * time.Millisecond
	DefaultMaxRetryDelay   = 2 * time.Second
	maxRetryDrainBytes     = 4 << 10 // 4 KiB
	maxRetryDrainTime      = 500 * time.Millisecond
	UserAgent              = "KenriSourceMonitor/0.1 (+https://github.com/SynthReaper/Kenri)"
)

var blockedPrefixes = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),       // RFC 1122 "this network"
	netip.MustParsePrefix("10.0.0.0/8"),      // RFC 1918 private
	netip.MustParsePrefix("100.64.0.0/10"),   // RFC 6598 Carrier-Grade NAT
	netip.MustParsePrefix("127.0.0.0/8"),     // RFC 1122 loopback
	netip.MustParsePrefix("169.254.0.0/16"),  // RFC 3927 link-local
	netip.MustParsePrefix("172.16.0.0/12"),   // RFC 1918 private
	netip.MustParsePrefix("192.0.0.0/24"),    // RFC 6890 IETF protocol
	netip.MustParsePrefix("192.0.2.0/24"),    // RFC 5737 TEST-NET-1
	netip.MustParsePrefix("192.168.0.0/16"),  // RFC 1918 private
	netip.MustParsePrefix("198.18.0.0/15"),   // RFC 2544 benchmarking
	netip.MustParsePrefix("198.51.100.0/24"), // RFC 5737 TEST-NET-2
	netip.MustParsePrefix("203.0.113.0/24"),  // RFC 5737 TEST-NET-3
	netip.MustParsePrefix("224.0.0.0/4"),     // RFC 5771 multicast
	netip.MustParsePrefix("240.0.0.0/4"),     // RFC 1112 reserved (incl. broadcast)
	netip.MustParsePrefix("::/128"),          // IPv6 unspecified
	netip.MustParsePrefix("::1/128"),         // IPv6 loopback
	netip.MustParsePrefix("fc00::/7"),        // RFC 4193 IPv6 ULA
	netip.MustParsePrefix("fe80::/10"),       // RFC 4291 IPv6 link-local
	netip.MustParsePrefix("ff00::/8"),        // RFC 4291 IPv6 multicast
	netip.MustParsePrefix("2001:db8::/32"),   // RFC 3849 IPv6 documentation
	// IPv6 transition/translation prefixes embed an IPv4 address, so a
	// public-looking IPv6 literal can still reach a private IPv4 target.
	netip.MustParsePrefix("64:ff9b::/96"),   // RFC 6052 NAT64 well-known prefix
	netip.MustParsePrefix("64:ff9b:1::/48"), // RFC 8215 local-use NAT64 prefix
	netip.MustParsePrefix("2002::/16"),      // RFC 3056 6to4
	netip.MustParsePrefix("2001::/32"),      // RFC 4380 Teredo
}

// Fetcher performs allowlisted, SSRF-safe HTTP fetches of official source pages.
// It caches robots.txt per origin and HTTP validators (ETag /
// Last-Modified) per URL, so repeat checks are cheap conditional GETs.
type Fetcher struct {
	AllowedHosts map[string]bool
	Client       *http.Client
	// RobotsTTL bounds how long a cached robots.txt is reused.
	RobotsTTL time.Duration
	// MaxRetries caps retry attempts after HTTP 429 or 503 responses.
	MaxRetries int
	// BaseRetryDelay sets the initial backoff delay when Retry-After is absent.
	BaseRetryDelay time.Duration
	// MaxRetryDelay caps both Retry-After waits and exponential backoff.
	MaxRetryDelay time.Duration
	// JitterRand returns a float in [0, 1) for bounded retry backoff jitter.
	// Defaults to math/rand/v2.Float64 when nil.
	JitterRand func() float64

	mu          sync.Mutex
	robots      map[string]robotsEntry
	robotsCalls map[string]*robotsCall
	validators  map[string]validatorEntry
}

type validatorEntry struct {
	etag         string
	lastModified string
	digest       string
	lastUsed     time.Time
}

// NewFetcher builds a Fetcher with DNS/IP SSRF protections on both initial and redirect hops.
// Blank allowlist entries are skipped, so a trailing comma in a configured allowlist
// cannot insert an empty host that a hostname-less URL would match.
func NewFetcher(allowedHosts []string) *Fetcher {
	allow := make(map[string]bool, len(allowedHosts))
	for _, h := range allowedHosts {
		host := strings.ToLower(strings.TrimSpace(h))
		if host == "" {
			continue
		}
		allow[host] = true
	}
	f := &Fetcher{
		AllowedHosts:   allow,
		RobotsTTL:      time.Hour,
		MaxRetries:     DefaultMaxRetries,
		BaseRetryDelay: DefaultBaseRetryDelay,
		MaxRetryDelay:  DefaultMaxRetryDelay,
		robots:         map[string]robotsEntry{},
		robotsCalls:    map[string]*robotsCall{},
		validators:     map[string]validatorEntry{},
	}
	dialer := &net.Dialer{Timeout: 5 * time.Second}
	tr := &http.Transport{
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			host, port, err := net.SplitHostPort(addr)
			if err != nil {
				return nil, err
			}
			ips, err := net.DefaultResolver.LookupIPAddr(ctx, host)
			if err != nil {
				return nil, err
			}
			if len(ips) == 0 {
				return nil, fmt.Errorf("no IP addresses for host %s", host)
			}
			var lastErr error
			for _, ip := range ips {
				if isBlockedIP(ip.IP) {
					continue
				}
				conn, err := dialer.DialContext(ctx, network, net.JoinHostPort(ip.IP.String(), port))
				if err == nil {
					return conn, nil
				}
				lastErr = err
			}
			if lastErr != nil {
				return nil, lastErr
			}
			return nil, fmt.Errorf("no reachable public IP for host %s", host)
		},
	}
	f.Client = &http.Client{
		Timeout:   10 * time.Second,
		Transport: tr,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 5 {
				return errors.New("too many redirects")
			}
			if err := f.validateURL(req.URL); err != nil {
				return err
			}
			if info, ok := req.Context().Value(redirectKey{}).(*RedirectInfo); ok {
				info.record(req, via)
			}
			return nil
		},
	}
	return f
}

func isBlockedIP(ip net.IP) bool {
	if ip == nil {
		return true
	}
	addr, ok := netip.AddrFromSlice(ip)
	if !ok {
		return true
	}
	addr = addr.Unmap()
	if !addr.IsGlobalUnicast() || addr.IsPrivate() || addr.IsLoopback() || addr.IsLinkLocalUnicast() || addr.IsLinkLocalMulticast() || addr.IsMulticast() || addr.IsUnspecified() {
		return true
	}
	for _, prefix := range blockedPrefixes {
		if prefix.Contains(addr) {
			return true
		}
	}
	return false
}

// evictOldest removes the least-recently-used entry when a cache reaches maxSize,
// breaking timestamp ties deterministically by lexicographically smallest key.
func evictOldest[V any](cache map[string]V, maxSize int, lastUsed func(V) time.Time) {
	if maxSize <= 0 || len(cache) < maxSize {
		return
	}
	var victim string
	var oldest time.Time
	for k, v := range cache {
		ts := lastUsed(v)
		if victim == "" || ts.Before(oldest) || (ts.Equal(oldest) && k < victim) {
			victim = k
			oldest = ts
		}
	}
	if victim != "" {
		delete(cache, victim)
	}
}

func (f *Fetcher) validateURL(u *url.URL) error {
	if u.Scheme != "https" && u.Scheme != "http" {
		return fmt.Errorf("unsupported scheme %q", u.Scheme)
	}
	host := strings.ToLower(u.Hostname())
	if host == "" {
		return fmt.Errorf("URL has no host")
	}
	if !f.AllowedHosts[host] {
		return fmt.Errorf("host %q not in allowlist", host)
	}
	// netip.ParseAddr also parses zone-scoped literals such as fe80::1%eth0,
	// which net.ParseIP rejects with nil, so the blocked-IP guard cannot be
	// skipped by putting a zone on an allowlisted literal.
	if addr, err := netip.ParseAddr(host); err == nil && isBlockedIP(net.IP(addr.Unmap().AsSlice())) {
		return fmt.Errorf("blocked IP literal %s", host)
	}
	return nil
}

func retryAfterDelay(header string, attempt int, baseDelay, maxDelay time.Duration) time.Duration {
	return retryAfterDelayWithJitter(header, attempt, baseDelay, maxDelay, nil)
}

func retryAfterDelayWithJitter(header string, attempt int, baseDelay, maxDelay time.Duration, randFloat func() float64) time.Duration {
	if maxDelay < 0 {
		maxDelay = 0
	}
	applyJitter := func(d time.Duration) time.Duration {
		if d <= 0 || randFloat == nil {
			return d
		}
		r := randFloat()
		if r < 0 {
			r = 0
		} else if r > 1 {
			r = 1
		}
		// Bounded jitter in [0.75*d, d] avoids thundering herds while never exceeding maxDelay.
		jitter := time.Duration(float64(d) * 0.25 * r)
		if jitter >= d {
			return 0
		}
		return d - jitter
	}
	trimmed := strings.TrimSpace(header)
	if trimmed != "" {
		if secs, err := strconv.Atoi(trimmed); err == nil {
			if secs <= 0 {
				return 0
			}
			delay := time.Duration(secs) * time.Second
			if maxDelay > 0 && delay > maxDelay {
				delay = maxDelay
			}
			return applyJitter(delay)
		}
		if ts, err := http.ParseTime(trimmed); err == nil {
			delay := time.Until(ts)
			if delay <= 0 {
				return 0
			}
			if maxDelay > 0 && delay > maxDelay {
				delay = maxDelay
			}
			return applyJitter(delay)
		}
	}
	if baseDelay <= 0 {
		return 0
	}
	delay := baseDelay
	for i := 0; i < attempt; i++ {
		if maxDelay > 0 && delay >= maxDelay {
			return applyJitter(maxDelay)
		}
		if delay > maxDelay/2 && maxDelay > 0 {
			return applyJitter(maxDelay)
		}
		delay *= 2
	}
	if maxDelay > 0 && delay > maxDelay {
		delay = maxDelay
	}
	return applyJitter(delay)
}

func (f *Fetcher) retryLimits() (maxRetries int, baseDelay, maxDelay time.Duration) {
	maxRetries = f.MaxRetries
	if maxRetries < 0 {
		maxRetries = 0
	}
	baseDelay = f.BaseRetryDelay
	if baseDelay <= 0 {
		baseDelay = DefaultBaseRetryDelay
	}
	maxDelay = f.MaxRetryDelay
	if maxDelay <= 0 {
		maxDelay = DefaultMaxRetryDelay
	}
	if baseDelay > maxDelay {
		baseDelay = maxDelay
	}
	return maxRetries, baseDelay, maxDelay
}

// drainAndClose reads a small leftover body before closing it, so the retry can
// reuse the connection. The timer closes a stalled body, so a slow server
// cannot hold up the retry.
func drainAndClose(body io.ReadCloser) {
	timer := time.AfterFunc(maxRetryDrainTime, func() { body.Close() })
	defer timer.Stop()
	_, _ = io.CopyN(io.Discard, body, maxRetryDrainBytes)
	body.Close()
}

func (f *Fetcher) doWithRetry(ctx context.Context, buildReq func() (*http.Request, error)) (*http.Response, error) {
	if f.Client == nil {
		return nil, fmt.Errorf("fetcher has no HTTP client")
	}
	maxRetries, baseDelay, maxDelay := f.retryLimits()
	jitterFn := f.JitterRand
	if jitterFn == nil {
		jitterFn = rand.Float64
	}
	for attempt := 0; ; attempt++ {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		req, err := buildReq()
		if err != nil {
			return nil, err
		}
		resp, err := f.Client.Do(req)
		if err != nil {
			return nil, err
		}
		retryable := resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode == http.StatusServiceUnavailable
		if !retryable || attempt >= maxRetries {
			return resp, nil
		}
		wait := retryAfterDelayWithJitter(resp.Header.Get("Retry-After"), attempt, baseDelay, maxDelay, jitterFn)
		drainAndClose(resp.Body)
		if wait > 0 {
			timer := time.NewTimer(wait)
			select {
			case <-ctx.Done():
				timer.Stop()
				return nil, ctx.Err()
			case <-timer.C:
			}
		} else if err := ctx.Err(); err != nil {
			return nil, err
		}
	}
}

// FetchDigest fetches an allowlisted URL and returns a SHA-256 digest.
// HTML responses are normalized before hashing.
// Non-HTML responses are hashed as raw bytes.

func (f *Fetcher) FetchDigest(ctx context.Context, rawURL string) (string, error) {
	u, err := url.Parse(rawURL)
	if err != nil {
		return "", err
	}
	if err := f.validateURL(u); err != nil {
		return "", err
	}
	allowed, err := f.CheckRobots(ctx, rawURL)
	if err != nil {
		return "", fmt.Errorf("robots check failed: %w", err)
	}
	if !allowed {
		return "", fmt.Errorf("disallowed by robots.txt")
	}

	f.mu.Lock()
	cached, hasCached := f.validators[rawURL]
	if hasCached {
		cached.lastUsed = time.Now()
		f.validators[rawURL] = cached
	}
	f.mu.Unlock()
	resp, err := f.doWithRetry(ctx, func() (*http.Request, error) {
		// Ignore robots.txt redirects and discard any preceding retry attempt.
		if info, ok := ctx.Value(redirectKey{}).(*RedirectInfo); ok {
			*info = RedirectInfo{}
		}
		req, reqErr := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
		if reqErr != nil {
			return nil, reqErr
		}
		req.Header.Set("User-Agent", UserAgent)
		if hasCached && cached.digest != "" {
			if cached.etag != "" {
				req.Header.Set("If-None-Match", cached.etag)
			}
			if cached.lastModified != "" {
				req.Header.Set("If-Modified-Since", cached.lastModified)
			}
		}
		return req, nil
	})
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotModified && hasCached && cached.digest != "" {
		return cached.digest, nil
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", fmt.Errorf("unexpected HTTP status %d", resp.StatusCode)
	}
	body, err := io.ReadAll(
		io.LimitReader(resp.Body, MaxResponseBytes+1),
	)
	if err != nil {
		return "", err
	}

	if len(body) > MaxResponseBytes {
		return "", fmt.Errorf(
			"source response exceeds %d bytes",
			MaxResponseBytes,
		)
	}

	contentType, _, _ := mime.ParseMediaType(
		resp.Header.Get("Content-Type"),
	)

	var digest string
	if contentType == "text/html" ||
		contentType == "application/xhtml+xml" {
		digest = NormalizeAndHash(string(body))
	} else {
		sum := sha256.Sum256(body)
		digest = hex.EncodeToString(sum[:])
	}
	etag, lm := resp.Header.Get("ETag"), resp.Header.Get("Last-Modified")
	f.mu.Lock()
	if etag != "" || lm != "" {
		if f.validators == nil {
			f.validators = map[string]validatorEntry{}
		}
		if _, exists := f.validators[rawURL]; !exists {
			evictOldest(f.validators, MaxValidatorsCacheSize, func(v validatorEntry) time.Time { return v.lastUsed })
		}
		f.validators[rawURL] = validatorEntry{etag: etag, lastModified: lm, digest: digest, lastUsed: time.Now()}
	} else {
		// A 200 with no validators supersedes any cached entry; keeping
		// it would let a later 304 return the stale digest.
		delete(f.validators, rawURL)
	}
	f.mu.Unlock()
	return digest, nil
}

// SeedValidators primes the conditional-GET cache from persisted state so a
// fresh process can still send If-None-Match / If-Modified-Since.
func (f *Fetcher) SeedValidators(url, etag, lastModified, digest string) {
	if digest == "" || (etag == "" && lastModified == "") {
		return
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.validators == nil {
		f.validators = map[string]validatorEntry{}
	}
	if _, exists := f.validators[url]; !exists {
		evictOldest(f.validators, MaxValidatorsCacheSize, func(v validatorEntry) time.Time { return v.lastUsed })
	}
	f.validators[url] = validatorEntry{etag: etag, lastModified: lastModified, digest: digest, lastUsed: time.Now()}
}

// Validators returns the cached validators for a URL, if any.
func (f *Fetcher) Validators(url string) (etag, lastModified string, ok bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	v, ok := f.validators[url]
	if ok {
		v.lastUsed = time.Now()
		f.validators[url] = v
	}
	return v.etag, v.lastModified, ok
}
