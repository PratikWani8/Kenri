package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/SynthReaper/Kenri/apps/monitor"
)

type testDigestFetcher struct {
	digests map[string]string
}

func (f testDigestFetcher) FetchDigest(
	ctx context.Context,
	url string,
) (string, error) {
	digest, ok := f.digests[url]

	if !ok {
		return "", errors.New("source unavailable")
	}

	return digest, nil
}

func writeFreshnessFixture(t *testing.T) string {
	t.Helper()

	dir := t.TempDir()

	baseline := monitor.NormalizeAndHash(
		"Income cap: 800000",
	)

	data := `
schema_version: 1
id: test.freshness
version: 0.1.0
status: draft
review_due: 2027-01-01
sources:
  - id: official
    title: "Synthetic official source"
    url: "https://example.gov.in/scheme"
    snapshot_sha256: "` + baseline + `"
    retrieved: 2026-12-01
`

	path := filepath.Join(dir, "0.1.0.yaml")

	if err := os.WriteFile(
		path, []byte(data), 0600,
	); err != nil {
		t.Fatal(err)
	}

	return dir
}

func TestFreshnessOffline(t *testing.T) {
	dir := writeFreshnessFixture(t)

	var stdout, stderr bytes.Buffer

	code := runFreshness(
		[]string{
			"--as-of",
			"2026-12-08",
			dir,
		},
		&stdout,
		&stderr,
	)

	if code != 0 {
		t.Fatalf(
			"exit code = %d, stderr = %s",
			code,
			stderr.String(),
		)
	}

	output := stdout.String()

	expected := []string{
		"due_soon",
		"days_remaining=24",
		"rulepacks=1",
		"review_alerts=1",
		"source_alerts=0",
		"errors=0",
	}

	for _, want := range expected {
		if !strings.Contains(output, want) {
			t.Errorf(
				"missing %q in output:\n%s",
				want,
				output,
			)
		}
	}
}

func TestFreshnessSourceChanged(t *testing.T) {
	dir := writeFreshnessFixture(t)

	fetcher := testDigestFetcher{
		digests: map[string]string{
			"https://example.gov.in/scheme": monitor.NormalizeAndHash(
				"Income cap: 900000",
			),
		},
	}

	now := time.Date(
		2026, time.December, 8,
		0, 0, 0, 0,
		time.UTC,
	)

	var stdout, stderr bytes.Buffer

	code := checkFreshness(
		context.Background(),
		dir,
		now,
		fetcher,
		&stdout,
		&stderr,
	)

	if code != 0 {
		t.Fatalf(
			"exit code = %d, stderr = %s",
			code,
			stderr.String(),
		)
	}

	output := stdout.String()

	expected := []string{
		"SOURCE [test.freshness@0.1.0/official]: changed",
		"review_alerts=1",
		"source_alerts=1",
		"errors=0",
	}

	for _, want := range expected {
		if !strings.Contains(output, want) {
			t.Errorf(
				"missing %q in output:\n%s",
				want,
				output,
			)
		}
	}
}

func TestFreshnessSourceUnchanged(t *testing.T) {
	dir := writeFreshnessFixture(t)

	fetcher := testDigestFetcher{
		digests: map[string]string{
			"https://example.gov.in/scheme": monitor.NormalizeAndHash(
				"Income cap: 800000",
			),
		},
	}

	now := time.Date(
		2026, time.December, 8,
		0, 0, 0, 0,
		time.UTC,
	)

	var stdout, stderr bytes.Buffer

	code := checkFreshness(
		context.Background(),
		dir,
		now,
		fetcher,
		&stdout,
		&stderr,
	)

	if code != 0 {
		t.Fatalf(
			"exit code = %d, stderr = %s",
			code,
			stderr.String(),
		)
	}

	if !strings.Contains(
		stdout.String(),
		"source_alerts=0",
	) {
		t.Errorf(
			"unexpected output:\n%s",
			stdout.String(),
		)
	}
}

func TestFreshnessFetchFailure(t *testing.T) {
	dir := writeFreshnessFixture(t)

	fetcher := testDigestFetcher{}

	var stdout, stderr bytes.Buffer

	code := checkFreshness(
		context.Background(),
		dir,
		time.Date(
			2026, time.December, 8,
			0, 0, 0, 0,
			time.UTC,
		),
		fetcher,
		&stdout,
		&stderr,
	)

	if code != 1 {
		t.Errorf("exit code = %d, want 1", code)
	}

	if !strings.Contains(
		stderr.String(),
		"SOURCE ERROR",
	) {
		t.Errorf(
			"expected source error, got %s",
			stderr.String(),
		)
	}

	if !strings.Contains(
		stdout.String(),
		"errors=1",
	) {
		t.Errorf(
			"unexpected summary: %s",
			stdout.String(),
		)
	}
}

func TestFreshnessInvalidArguments(t *testing.T) {
	tests := []struct {
		name string
		args []string
	}{
		{
			name: "missing_directory",
			args: []string{},
		},
		{
			name: "invalid_date",
			args: []string{
				"--as-of", "invalid", "./rulepacks",
			},
		},
		{
			name: "live_without_allowlist",
			args: []string{
				"--live", "./rulepacks",
			},
		},
		{
			name: "unknown_flag",
			args: []string{
				"--unknown",
			},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			var stdout, stderr bytes.Buffer

			code := runFreshness(
				tt.args,
				&stdout,
				&stderr,
			)

			if code != 2 {
				t.Errorf(
					"exit code = %d, want 2",
					code,
				)
			}
		})
	}
}

func TestFreshnessFailOnAlerts(t *testing.T) {
	dir := writeFreshnessFixture(t)

	tests := []struct {
		name string
		args []string
		want int
	}{
		{
			name: "alerts_without_flag_exits_0",
			args: []string{"--as-of", "2026-12-08", dir},
			want: 0,
		},
		{
			name: "alerts_with_flag_exits_1",
			args: []string{"--as-of", "2026-12-08", "--fail-on-alerts", dir},
			want: 1,
		},
		{
			name: "no_alerts_with_flag_exits_0",
			args: []string{"--as-of", "2026-01-01", "--fail-on-alerts", dir},
			want: 0,
		},
		{
			name: "alerts_with_json_and_fail_on_alerts_exits_1",
			args: []string{"--as-of", "2026-12-08", "--json", "--fail-on-alerts", dir},
			want: 1,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			var stdout, stderr bytes.Buffer
			got := runFreshness(tt.args, &stdout, &stderr)
			if got != tt.want {
				t.Fatalf("exit code = %d, want %d (stdout=%q, stderr=%q)", got, tt.want, stdout.String(), stderr.String())
			}
		})
	}
}

func TestFreshnessJSONOutput(t *testing.T) {
	dir := writeFreshnessFixture(t)

	t.Run("offline_with_review_alert", func(t *testing.T) {
		var stdout, stderr bytes.Buffer
		code := runFreshness([]string{"--as-of", "2026-12-08", "--json", dir}, &stdout, &stderr)
		if code != 0 {
			t.Fatalf("exit code = %d, want 0 (stderr=%s)", code, stderr.String())
		}
		var report freshnessReport
		if err := json.Unmarshal(stdout.Bytes(), &report); err != nil {
			t.Fatalf("invalid JSON on stdout: %v\noutput:\n%s", err, stdout.String())
		}
		if report.Rulepacks != 1 || report.ReviewAlerts != 1 || report.SourceAlerts != 0 || report.Errors != 0 {
			t.Fatalf("unexpected report counts: %+v", report)
		}
		if len(report.Findings) != 1 || report.Findings[0].ReviewAlert == nil {
			t.Fatalf("expected 1 finding with review_alert, got: %+v", report.Findings)
		}
		if report.Findings[0].SourceAlerts == nil || report.Findings[0].SourceErrors == nil {
			t.Fatalf("expected non-nil empty slices in JSON report: %+v", report.Findings[0])
		}
	})

	t.Run("source_changed_with_fail_on_alerts", func(t *testing.T) {
		fetcher := testDigestFetcher{
			digests: map[string]string{
				"https://example.gov.in/scheme": monitor.NormalizeAndHash("Income cap: 900000"),
			},
		}
		now := time.Date(2026, time.December, 8, 0, 0, 0, 0, time.UTC)
		var stdout, stderr bytes.Buffer
		code := checkFreshnessWithOptions(
			context.Background(),
			dir,
			now,
			fetcher,
			freshnessOptions{jsonOut: true, failOnAlerts: true},
			&stdout,
			&stderr,
		)
		if code != 1 {
			t.Fatalf("exit code = %d, want 1 (stderr=%s)", code, stderr.String())
		}
		var report freshnessReport
		if err := json.Unmarshal(stdout.Bytes(), &report); err != nil {
			t.Fatalf("invalid JSON on stdout: %v\noutput:\n%s", err, stdout.String())
		}
		if report.SourceAlerts != 1 || report.ReviewAlerts != 1 || report.Errors != 0 {
			t.Fatalf("unexpected report counts: %+v", report)
		}
		if len(report.Findings) != 1 || len(report.Findings[0].SourceAlerts) != 1 {
			t.Fatalf("expected 1 source alert, got: %+v", report.Findings)
		}
	})
}

type freshnessTransport struct{ http.Handler }

func (tr freshnessTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	w := httptest.NewRecorder()
	tr.ServeHTTP(w, r)
	return w.Result(), nil
}

func TestFreshnessExplainsPermanentRedirectWithUnchangedDigest(t *testing.T) {
	f := monitor.NewFetcher([]string{"example.gov.in"})
	f.Client.Transport = freshnessTransport{http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/robots.txt":
			w.WriteHeader(http.StatusNotFound)
		case "/scheme":
			http.Redirect(w, r, "/updated", http.StatusPermanentRedirect)
		case "/updated":
			w.Header().Set("Content-Type", "text/html")
			w.Write([]byte("Income cap: 800000"))
		default:
			t.Errorf("unexpected URL %s", r.URL)
		}
	})}
	var out, errs bytes.Buffer
	code := checkFreshnessWithOptions(context.Background(), writeFreshnessFixture(t), time.Date(2026, 6, 8, 0, 0, 0, 0, time.UTC), f, freshnessOptions{failOnAlerts: true}, &out, &errs)
	if code != 1 || errs.Len() != 0 {
		t.Fatalf("exit %d: %s", code, errs.String())
	}
	for _, want := range []string{"unchanged url=", "308 https://example.gov.in/scheme -> https://example.gov.in/updated", "SUGGESTED CANONICAL", "review_alerts=0 source_alerts=1"} {
		if !strings.Contains(out.String(), want) {
			t.Errorf("missing %q in %s", want, out.String())
		}
	}
}

func TestFreshnessCancelled(t *testing.T) {
	root := writeFreshnessFixture(t)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	var out, stderr bytes.Buffer
	if code := checkFreshnessWithOptions(ctx, root, time.Now(), testDigestFetcher{}, freshnessOptions{}, &out, &stderr); code != 1 || !strings.Contains(stderr.String(), "context canceled") {
		t.Fatalf("code=%d stderr=%s", code, stderr.String())
	}
}

type countingDigest struct{ calls int }

func (f *countingDigest) FetchDigest(context.Context, string) (string, error) {
	f.calls++
	return monitor.NormalizeAndHash("Income cap: 800000"), nil
}
func TestFreshnessSharesFetchAcrossVersions(t *testing.T) {
	root := writeFreshnessFixture(t)
	data, err := os.ReadFile(filepath.Join(root, "0.1.0.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "0.2.0.yaml"), bytes.ReplaceAll(data, []byte("0.1.0"), []byte("0.2.0")), 0600); err != nil {
		t.Fatal(err)
	}
	var out, stderr bytes.Buffer
	f := &countingDigest{}
	if code := checkFreshnessWithOptions(context.Background(), root, time.Now(), f, freshnessOptions{}, &out, &stderr); code != 0 || f.calls != 1 || !strings.Contains(out.String(), "rulepacks=2") {
		t.Fatalf("code=%d calls=%d %s %s", code, f.calls, out.String(), stderr.String())
	}
}

func TestFreshnessDiscoveryFailureJSON(t *testing.T) {
	t.Run("missing_root_emits_json_report", func(t *testing.T) {
		missing := filepath.Join(t.TempDir(), "does-not-exist")
		var stdout, stderr bytes.Buffer
		code := runFreshness([]string{"--json", missing}, &stdout, &stderr)
		if code != 1 {
			t.Fatalf("exit code = %d, want 1", code)
		}
		var report freshnessReport
		if err := json.Unmarshal(stdout.Bytes(), &report); err != nil {
			t.Fatalf("expected valid JSON on stdout, got error %v (stdout=%q)", err, stdout.String())
		}
		if report.Errors != 1 || len(report.Findings) != 1 || !strings.Contains(report.Findings[0].LoadError, "find rulepacks") {
			t.Fatalf("unexpected report: %+v", report)
		}
	})

	t.Run("empty_dir_emits_json_report", func(t *testing.T) {
		empty := t.TempDir()
		var stdout, stderr bytes.Buffer
		code := runFreshness([]string{"--json", empty}, &stdout, &stderr)
		if code != 1 {
			t.Fatalf("exit code = %d, want 1", code)
		}
		var report freshnessReport
		if err := json.Unmarshal(stdout.Bytes(), &report); err != nil {
			t.Fatalf("expected valid JSON on stdout, got error %v (stdout=%q)", err, stdout.String())
		}
		if report.Errors != 1 || len(report.Findings) != 1 || report.Findings[0].LoadError != "no rulepacks found" {
			t.Fatalf("unexpected report: %+v", report)
		}
	})

	t.Run("non_json_missing_root_keeps_stdout_empty", func(t *testing.T) {
		missing := filepath.Join(t.TempDir(), "does-not-exist")
		var stdout, stderr bytes.Buffer
		code := runFreshness([]string{missing}, &stdout, &stderr)
		if code != 1 || stdout.Len() != 0 || !strings.Contains(stderr.String(), "find rulepacks") {
			t.Fatalf("code=%d stdout=%q stderr=%q", code, stdout.String(), stderr.String())
		}
	})
}

func TestFreshnessEmptyAndWhitespaceSourceURL(t *testing.T) {
	cases := []struct {
		name string
		url  string
	}{
		{name: "empty_url", url: `""`},
		{name: "whitespace_url", url: `"     "`},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			data := `
schema_version: 1
id: test.emptyurl
version: 0.1.0
status: draft
review_due: 2027-01-01
sources:
  - id: blank
    title: "Blank source"
    url: ` + tc.url + `
    retrieved: 2026-12-01
`
			if err := os.WriteFile(filepath.Join(dir, "0.1.0.yaml"), []byte(data), 0600); err != nil {
				t.Fatal(err)
			}
			var stdout, stderr bytes.Buffer
			code := checkFreshnessWithOptions(
				context.Background(),
				dir,
				time.Date(2026, 12, 8, 0, 0, 0, 0, time.UTC),
				testDigestFetcher{},
				freshnessOptions{jsonOut: true},
				&stdout,
				&stderr,
			)
			if code != 1 {
				t.Fatalf("exit code = %d, want 1", code)
			}
			var report freshnessReport
			if err := json.Unmarshal(stdout.Bytes(), &report); err != nil {
				t.Fatalf("invalid JSON: %v (stdout=%q)", err, stdout.String())
			}
			if report.Errors != 1 || len(report.Findings) != 1 || len(report.Findings[0].SourceErrors) != 1 {
				t.Fatalf("unexpected report: %+v", report)
			}
			if !strings.Contains(report.Findings[0].SourceErrors[0], "source URL is required") {
				t.Fatalf("expected 'source URL is required', got %q", report.Findings[0].SourceErrors[0])
			}
			if strings.Contains(stderr.String(), "source check failed: ") {
				t.Fatalf("unexpected ambiguous error in stderr: %q", stderr.String())
			}
		})
	}
}
