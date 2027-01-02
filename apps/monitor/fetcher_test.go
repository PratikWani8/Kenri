package monitor

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"testing"
)

func rawSHA256Hex(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func TestFetcherRejectsNonAllowlistAndLoopback(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("ok"))
	}))
	defer srv.Close()

	// Even if 127.0.0.1 is in AllowedHosts, SSRF IP guard must block loopback.
	f := NewFetcher([]string{"127.0.0.1", "localhost", "example.gov.in"})

	if _, err := f.FetchDigest(context.Background(), srv.URL); err == nil {
		t.Fatal("expected loopback IP to be blocked by SSRF guard")
	}
	if _, err := f.FetchDigest(context.Background(), "https://evil.example.com/page"); err == nil {
		t.Fatal("expected non-allowlisted host to be rejected")
	}
	if _, err := f.FetchDigest(context.Background(), "http://169.254.169.254/latest/meta-data/"); err == nil {
		t.Fatal("expected link-local metadata IP to be rejected")
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (fn roundTripFunc) RoundTrip(
	req *http.Request,
) (*http.Response, error) {
	return fn(req)
}

func TestFetchDigestContent(t *testing.T) {
	rawContent := `{"income_cap":800000}`

	tests := []struct {
		name        string
		body        string
		contentType string
		statusCode  int
		wantDigest  string
		wantError   bool
	}{
		{
			name:        "normalized_html",
			body:        `<p>Income cap: 800000</p>`,
			contentType: "text/html; charset=utf-8",
			statusCode:  http.StatusOK,
			wantDigest:  NormalizeAndHash("Income cap: 800000"),
		},
		{
			name: "cosmetic_html_changes",
			body: `<script>token=999</script>
			       <p>Income   cap: 800000</p>`,
			contentType: "text/html",
			statusCode:  http.StatusOK,
			wantDigest:  NormalizeAndHash("Income cap: 800000"),
		},
		{
			name:        "non_html_content",
			body:        rawContent,
			contentType: "application/json",
			statusCode:  http.StatusOK,
			wantDigest:  rawSHA256Hex(rawContent),
		},
		{
			name:        "oversized_response",
			body:        strings.Repeat("a", MaxResponseBytes+1),
			contentType: "text/html",
			statusCode:  http.StatusOK,
			wantError:   true,
		},
		{
			name:        "not_found",
			body:        "Not found",
			contentType: "text/plain",
			statusCode:  http.StatusNotFound,
			wantError:   true,
		},
		{
			name:        "service_unavailable",
			body:        "Unavailable",
			contentType: "text/plain",
			statusCode:  http.StatusServiceUnavailable,
			wantError:   true,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			f := NewFetcher(
				[]string{"example.gov.in"},
			)

			f.Client.Transport = roundTripFunc(
				func(req *http.Request) (*http.Response, error) {
					return &http.Response{
						StatusCode: tt.statusCode,
						Header: http.Header{
							"Content-Type": []string{
								tt.contentType,
							},
						},
						Body: io.NopCloser(
							strings.NewReader(tt.body),
						),
					}, nil
				},
			)

			got, err := f.FetchDigest(
				context.Background(),
				"https://example.gov.in/scheme",
			)

			if (err != nil) != tt.wantError {
				t.Fatalf(
					"error = %v, wantError = %v",
					err,
					tt.wantError,
				)
			}

			if !tt.wantError && got != tt.wantDigest {
				t.Errorf(
					"digest = %s, want %s",
					got,
					tt.wantDigest,
				)
			}
		})
	}
}

func TestFetcherSourceChange(t *testing.T) {
	body := `<p>Income cap: 800000</p>`

	f := NewFetcher([]string{"example.gov.in"})

	f.Client.Transport = roundTripFunc(
		func(req *http.Request) (*http.Response, error) {
			return &http.Response{
				StatusCode: http.StatusOK,
				Header: http.Header{
					"Content-Type": []string{"text/html"},
				},
				Body: io.NopCloser(
					strings.NewReader(body),
				),
			}, nil
		},
	)

	ctx := context.Background()
	url := "https://example.gov.in/scheme"

	baseline, err := f.FetchDigest(ctx, url)
	if err != nil {
		t.Fatal(err)
	}

	// Keep identical HTML for the unchanged case under raw source hashing.
	unchanged, err := CheckSourceDiff(
		ctx, f, url, baseline,
	)

	if err != nil {
		t.Fatal(err)
	}

	if unchanged.Status != SourceUnchanged {
		t.Fatalf(
			"expected unchanged, got %s",
			unchanged.Status,
		)
	}

	body = `<p>Income cap: 900000</p>`

	changed, err := CheckSourceDiff(
		ctx, f, url, baseline,
	)

	if err != nil {
		t.Fatal(err)
	}

	if changed.Status != SourceChanged {
		t.Fatalf(
			"expected changed, got %s",
			changed.Status,
		)
	}

	if !changed.NeedsReview() {
		t.Fatal("changed source must require review")
	}
}
func TestFetchDigestMatchesNormalizedBaseline(t *testing.T) {
	const sourceURL = "https://example.gov.in/scheme"

	baseline := NormalizeAndHash(
		`<p>Income cap: 800000</p>`,
	)

	body := `<html>
		<body>
			<script>var token = "123";</script>
			<p>Income   cap: 800000</p>
		</body>
	</html>`

	f := NewFetcher([]string{"example.gov.in"})

	f.Client.Transport = roundTripFunc(
		func(req *http.Request) (*http.Response, error) {
			return &http.Response{
				StatusCode: http.StatusOK,
				Header: http.Header{
					"Content-Type": []string{
						"text/html; charset=utf-8",
					},
				},
				Body: io.NopCloser(
					strings.NewReader(body),
				),
			}, nil
		},
	)

	ctx := context.Background()

	digest, err := f.FetchDigest(ctx, sourceURL)
	if err != nil {
		t.Fatal(err)
	}

	if digest != baseline {
		t.Fatalf(
			"digest = %s, want normalized baseline %s",
			digest,
			baseline,
		)
	}

	alert, err := CheckSourceDiff(
		ctx,
		f,
		sourceURL,
		baseline,
	)

	if err != nil {
		t.Fatal(err)
	}

	if alert.Status != SourceUnchanged {
		t.Fatalf(
			"expected unchanged source, got %s",
			alert.Status,
		)
	}

	// A meaningful policy change must still trigger an alert.
	body = `<p>Income cap: 900000</p>`

	alert, err = CheckSourceDiff(
		ctx,
		f,
		sourceURL,
		baseline,
	)

	if err != nil {
		t.Fatal(err)
	}

	if alert.Status != SourceChanged {
		t.Fatalf(
			"expected changed source, got %s",
			alert.Status,
		)
	}
}

func TestIsBlockedIPBlocksReservedAndAllowsPublic(t *testing.T) {
	blocked := []string{
		"100.64.0.1",
		"100.127.255.254",
		"198.18.0.1",
		"198.19.255.254",
		"10.0.0.1",
		"172.16.0.1",
		"192.168.1.1",
		"127.0.0.1",
		"169.254.169.254",
		"0.0.0.0",
		"224.0.0.1",
		"240.0.0.1",
		"::1",
		"::",
		"fc00::1",
		"fe80::1",
		"ff02::1",
		"2001:db8::1",
		"::ffff:100.64.0.1",
		"::ffff:127.0.0.1",
		// IPv6 transition/translation prefixes embedding an IPv4 target.
		"64:ff9b::7f00:1",                      // NAT64 well-known, embeds 127.0.0.1
		"64:ff9b::a9fe:a9fe",                   // NAT64 well-known, embeds 169.254.169.254
		"64:ff9b:1::1",                         // local-use NAT64
		"64:ff9b:1:ffff::1",                    // local-use NAT64, edge of the /48
		"2002:7f00:1::1",                       // 6to4, embeds 127.0.0.1
		"2002:a9fe:a9fe::1",                    // 6to4, embeds 169.254.169.254
		"2001::1",                              // Teredo
		"2001:0:4136:e378:8000:63bf:3fff:fdd2", // Teredo
	}
	for _, raw := range blocked {
		ip := net.ParseIP(raw)
		if ip == nil {
			t.Fatalf("failed to parse test IP %q", raw)
		}
		if !isBlockedIP(ip) {
			t.Errorf("expected %s to be blocked", raw)
		}
	}

	allowed := []string{
		"8.8.8.8",
		"1.1.1.1",
		"100.63.255.255",
		"100.128.0.1",
		"198.17.255.255",
		"198.20.0.1",
		"2606:4700:4700::1111",
		"2001:4860:4860::8888", // public IPv6 outside the Teredo /32
		"2003::1",              // public IPv6 outside the 6to4 /16
	}
	for _, raw := range allowed {
		ip := net.ParseIP(raw)
		if ip == nil {
			t.Fatalf("failed to parse test IP %q", raw)
		}
		if isBlockedIP(ip) {
			t.Errorf("expected public IP %s to be allowed", raw)
		}
	}
}

func TestFetcherCachesAreBounded(t *testing.T) {
	f := NewFetcher([]string{"example.gov.in"})
	for i := 0; i < MaxValidatorsCacheSize+25; i++ {
		f.SeedValidators("https://example.gov.in/"+strconv.Itoa(i), "etag", "", "digest")
	}
	if len(f.validators) > MaxValidatorsCacheSize {
		t.Fatalf("validators cache exceeded max size: %d > %d", len(f.validators), MaxValidatorsCacheSize)
	}
	for i := 0; i < MaxRobotsCacheSize+20; i++ {
		f.storeRobots("https://origin-"+strings.Repeat("a", i+1)+".example", robotsEntry{allowAll: true})
	}
	if len(f.robots) > MaxRobotsCacheSize {
		t.Fatalf("robots cache exceeded max size: %d > %d", len(f.robots), MaxRobotsCacheSize)
	}
}

// #642: a blank allowlist entry must not become a blank host key, and a
// zone-scoped IPv6 literal must still reach the blocked-IP guard.

func TestNewFetcherSkipsBlankAllowlistEntries(t *testing.T) {
	f := NewFetcher([]string{"example.gov.in", "", "   ", "second.example"})

	for _, blank := range []string{"", " "} {
		if _, ok := f.AllowedHosts[blank]; ok {
			t.Fatalf("blank allowlist entry %q became a key in AllowedHosts: %v", blank, f.AllowedHosts)
		}
	}
	if !f.AllowedHosts["example.gov.in"] || !f.AllowedHosts["second.example"] {
		t.Fatalf("real allowlist entries were lost: %v", f.AllowedHosts)
	}
}

func TestValidateURLRejectsEmptyHostname(t *testing.T) {
	f := NewFetcher([]string{"example.gov.in"})
	// Put the blank key back by hand: NewFetcher no longer creates it, so without
	// this the test would pass on the allowlist fix alone and would not notice the
	// explicit empty-hostname guard being deleted.
	f.AllowedHosts[""] = true

	u, err := url.Parse("https:///path")
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	if u.Hostname() != "" {
		t.Fatalf("expected an empty hostname, got %q", u.Hostname())
	}
	if err := f.validateURL(u); err == nil {
		t.Fatal("validateURL accepted a URL with no hostname because the allowlist held a blank entry")
	}
}

func TestValidateURLRejectsZoneScopedIPv6Literal(t *testing.T) {
	f := NewFetcher([]string{"fe80::1%eth0"})

	u, err := url.Parse("https://[fe80::1%25eth0]/")
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	if err := f.validateURL(u); err == nil {
		t.Fatal("validateURL accepted a zone-scoped link-local IPv6 literal")
	}
}

func TestValidateURLAcceptsAllowlistedHost(t *testing.T) {
	f := NewFetcher([]string{"Example.GOV.in"})

	u, err := url.Parse("https://example.gov.in:443/page")
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	if err := f.validateURL(u); err != nil {
		t.Fatalf("allowlisted host rejected: %v", err)
	}
}
