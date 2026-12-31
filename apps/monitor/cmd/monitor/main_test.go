package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/SynthReaper/Kenri/apps/monitor"
)

type stubFetcher struct {
	digests map[string]string
}

func (s stubFetcher) FetchDigest(ctx context.Context, rawURL string) (string, error) {
	d, ok := s.digests[rawURL]
	if !ok {
		return "", errors.New("missing stub digest")
	}
	return d, nil
}

func writeFixtureFile(t *testing.T) string {
	t.Helper()

	unchanged := monitor.NormalizeAndHash("<p>Unchanged page</p>")
	oldHash := monitor.NormalizeAndHash("<p>Income cap: 800000</p>")

	programs := []monitor.LiveProgram{
		{
			ID:           "id-unchanged",
			Slug:         "unchanged-scheme",
			Source:       "https://www.gov.uk/unchanged",
			ReviewBy:     "2027-06-01",
			SnapshotHash: unchanged,
			RulepackSpec: json.RawMessage(`{"id":"uk.gov.unchanged"}`),
		},
		{
			ID:           "id-modified",
			Slug:         "modified-scheme",
			Source:       "https://www.gov.uk/modified",
			ReviewBy:     "2027-06-01",
			SnapshotHash: oldHash,
			RulepackSpec: json.RawMessage(`{"id":"uk.gov.modified"}`),
		},
		{
			ID:           "id-expiring",
			Slug:         "near-expiry-scheme",
			Source:       "https://www.gov.uk/expiring",
			ReviewBy:     "2026-12-25",
			SnapshotHash: unchanged,
			RulepackSpec: json.RawMessage(`{"id":"uk.gov.near_expiry"}`),
		},
	}

	raw, err := json.Marshal(programs)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "live_programs.json")
	if err := os.WriteFile(path, raw, 0600); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestRunCLIOutputsActionableSchemesAndURLs(t *testing.T) {
	fixture := writeFixtureFile(t)
	fetcher := stubFetcher{
		digests: map[string]string{
			"https://www.gov.uk/unchanged": monitor.NormalizeAndHash("<p>Unchanged page</p>"),
			"https://www.gov.uk/modified":  monitor.NormalizeAndHash("<p>Income cap: 950000</p>"),
			"https://www.gov.uk/expiring":  monitor.NormalizeAndHash("<p>Unchanged page</p>"),
		},
	}

	var stdout, stderr bytes.Buffer
	code := run(
		[]string{"--input", fixture, "--as-of", "2026-12-13", "--live"},
		&stdout,
		&stderr,
		fetcher,
	)

	if code != 0 {
		t.Fatalf("exit code = %d, stderr = %s", code, stderr.String())
	}

	out := stdout.String()
	for _, want := range []string{
		"SOURCE [uk.gov.modified]: changed url=https://www.gov.uk/modified",
		"REVIEW [uk.gov.near_expiry]: due_soon review_by=2026-12-25 days_remaining=12 url=https://www.gov.uk/expiring",
		"programs=3 flagged=2 review_alerts=1 source_alerts=1 errors=0",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("missing %q in output:\n%s", want, out)
		}
	}
	if strings.Contains(out, "uk.gov.unchanged") {
		t.Errorf("unchanged scheme should not appear in alert lines:\n%s", out)
	}
}

func TestRunCLIRequiresAllowedHostsWhenLiveWithoutOverride(t *testing.T) {
	fixture := writeFixtureFile(t)
	var stdout, stderr bytes.Buffer
	code := run([]string{"--input", fixture, "--live"}, &stdout, &stderr, nil)
	if code != 2 {
		t.Fatalf("exit code = %d, want 2", code)
	}
	if !strings.Contains(stderr.String(), "--allowed-hosts") {
		t.Errorf("expected --allowed-hosts error, got: %s", stderr.String())
	}
}

func TestRunCLIFailOnAlerts(t *testing.T) {
	fixture := writeFixtureFile(t)
	var stdout, stderr bytes.Buffer
	code := run(
		[]string{"--input", fixture, "--as-of", "2026-12-13", "--fail-on-alerts"},
		&stdout,
		&stderr,
		nil,
	)
	if code != 1 {
		t.Fatalf("exit code = %d, want 1", code)
	}
}

type failingWriter struct{}

func (failingWriter) Write([]byte) (int, error) {
	return 0, errors.New("write failed")
}

func TestRunCLITextReportWriteFailureReturns1(t *testing.T) {
	fixture := writeFixtureFile(t)
	var stderr bytes.Buffer
	code := run(
		[]string{"--input", fixture, "--as-of", "2026-12-13"},
		failingWriter{},
		&stderr,
		nil,
	)
	if code != 1 {
		t.Fatalf("exit code = %d, want 1", code)
	}
	if !strings.Contains(stderr.String(), "write report:") {
		t.Errorf("expected write report error on stderr, got: %s", stderr.String())
	}
}

func TestExtractSourceURLsFromRulepack(t *testing.T) {
	path := filepath.Join(t.TempDir(), "rulepack.yaml")
	data := `schema_version: 1
id: test.pack
review_due: 2026-12-20
sources:
  - id: notif
    title: "Official guidelines"
    url: "https://example.org/eligibility#guidance" # keep fragment
    retrieved: 2026-12-04
  - url: 'https://example.org/other#fragment'
official_url: https://example.org/official
source: not-a-url
`
	if err := os.WriteFile(path, []byte(data), 0o600); err != nil {
		t.Fatal(err)
	}

	got, err := extractSourceURLsFromRulepack(path)
	if err != nil {
		t.Fatal(err)
	}
	// official_url lives in scheme.yaml, not a rulepack; rpfile.Load
	// sources are the canonical official URLs.
	want := []string{
		"https://example.org/eligibility#guidance",
		"https://example.org/other#fragment",
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("extractSourceURLsFromRulepack() = %#v, want %#v", got, want)
	}
}

func TestExtractSourceURLsPreservesFragmentAndStripsWhitespaceComment(t *testing.T) {
	path := filepath.Join(t.TempDir(), "rulepack.yaml")
	data := `schema_version: 1
id: test.pack
sources:
  - url: "https://example.org/page#section"
  - url: https://example.org/page # note
`
	if err := os.WriteFile(path, []byte(data), 0o600); err != nil {
		t.Fatal(err)
	}

	got, err := extractSourceURLsFromRulepack(path)
	if err != nil {
		t.Fatal(err)
	}
	want := []string{
		"https://example.org/page#section",
		"https://example.org/page",
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("extractSourceURLsFromRulepack() = %#v, want %#v", got, want)
	}
}

func TestExtractSourceURLsFromRulepackListItem(t *testing.T) {
	path := filepath.Join(t.TempDir(), "rulepack.yaml")
	data := `schema_version: 1
id: test.pack
sources:
  - url: https://example.org/list-item
`
	if err := os.WriteFile(path, []byte(data), 0o600); err != nil {
		t.Fatal(err)
	}

	got, err := extractSourceURLsFromRulepack(path)
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"https://example.org/list-item"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("extractSourceURLsFromRulepack() = %#v, want %#v", got, want)
	}
}

func TestRunReturnsFailureAfterWritingRulepackError(t *testing.T) {
	var stdout, stderr bytes.Buffer
	code := run(
		[]string{"-rulepacks=" + filepath.Join(t.TempDir(), "missing.yaml")},
		&stdout,
		&stderr,
	)

	if code != 1 {
		t.Fatalf("run() exit code = %d, want 1", code)
	}
	var payload struct {
		Results    []map[string]string `json:"results"`
		ExitReason string              `json:"exit_reason"`
	}
	if err := json.Unmarshal(stdout.Bytes(), &payload); err != nil {
		t.Fatalf("unmarshal rulepack error output: %v (stdout=%q)", err, stdout.String())
	}
	if payload.Results == nil || len(payload.Results) != 0 {
		t.Fatalf("results = %#v, want empty array", payload.Results)
	}
	if payload.ExitReason != "error" {
		t.Fatalf("exit_reason = %q, want %q", payload.ExitReason, "error")
	}
	if !strings.Contains(stderr.String(), "error loading rulepack") {
		t.Fatalf("run() stderr = %q, want rulepack error", stderr.String())
	}
}

func TestRunWatchStateDiffAndFailOnAlert(t *testing.T) {
	dir := t.TempDir()
	pack := filepath.Join(dir, "pack.yaml")
	data := "schema_version: 1\nid: test.pack\nreview_due: 2027-06-01\nsources:\n  - id: official\n    url: \"https://example.org/page\"\n"
	if err := os.WriteFile(pack, []byte(data), 0o600); err != nil {
		t.Fatal(err)
	}
	state := filepath.Join(dir, "state.json")
	fetcher := stubFetcher{digests: map[string]string{
		"https://example.org/page": monitor.NormalizeAndHash("v1"),
	}}
	var stdout, stderr bytes.Buffer
	code := run([]string{"--rulepacks", pack, "--state", state, "--fail-on-alert", "--per-host-delay", "0"}, &stdout, &stderr, fetcher)
	if code != 1 {
		t.Fatalf("first run exit = %d, want 1 (new-source alert), stderr=%s out=%s", code, stderr.String(), stdout.String())
	}
	if !strings.Contains(stdout.String(), `"type": "new"`) {
		t.Fatalf("missing new alert in %s", stdout.String())
	}
	stdout.Reset()
	code = run([]string{"--rulepacks", pack, "--state", state, "--fail-on-alert", "--per-host-delay", "0"}, &stdout, &stderr, fetcher)
	if code != 0 {
		t.Fatalf("second run exit = %d, want 0 (unchanged), out=%s", code, stdout.String())
	}
}

func TestRunStatelessFetchFailureExitBehavior(t *testing.T) {
	okURL := "https://example.org/ok"
	badURL := "https://example.org/bad"
	fetcher := stubFetcher{digests: map[string]string{
		okURL: monitor.NormalizeAndHash("ok"),
	}}

	t.Run("all fetches succeed with fail-on-alerts", func(t *testing.T) {
		var stdout, stderr bytes.Buffer
		code := run([]string{"--urls", okURL, "--allowed-hosts", "example.org", "--fail-on-alerts", "--per-host-delay", "0"}, &stdout, &stderr, fetcher)
		if code != 0 {
			t.Fatalf("exit = %d, want 0, stderr=%s out=%s", code, stderr.String(), stdout.String())
		}
	})

	t.Run("single fetch failure with fail-on-alerts exits non-zero", func(t *testing.T) {
		var stdout, stderr bytes.Buffer
		code := run([]string{"--urls", badURL, "--allowed-hosts", "example.org", "--fail-on-alerts", "--per-host-delay", "0"}, &stdout, &stderr, fetcher)
		if code != 1 {
			t.Fatalf("exit = %d, want 1, stderr=%s out=%s", code, stderr.String(), stdout.String())
		}
	})

	t.Run("partial fetch failure with fail-on-alerts exits non-zero", func(t *testing.T) {
		var stdout, stderr bytes.Buffer
		code := run([]string{"--urls", okURL + "," + badURL, "--allowed-hosts", "example.org", "--fail-on-alerts", "--per-host-delay", "0"}, &stdout, &stderr, fetcher)
		if code != 1 {
			t.Fatalf("exit = %d, want 1, stderr=%s out=%s", code, stderr.String(), stdout.String())
		}
	})

	t.Run("fetch failure without fail-on-alerts exits zero", func(t *testing.T) {
		var stdout, stderr bytes.Buffer
		code := run([]string{"--urls", badURL, "--allowed-hosts", "example.org", "--per-host-delay", "0"}, &stdout, &stderr, fetcher)
		if code != 0 {
			t.Fatalf("exit = %d, want 0, stderr=%s out=%s", code, stderr.String(), stdout.String())
		}
		var payload struct {
			ExitReason string `json:"exit_reason"`
		}
		if err := json.Unmarshal(stdout.Bytes(), &payload); err != nil {
			t.Fatalf("unmarshal stateless JSON: %v (out=%s)", err, stdout.String())
		}
		if payload.ExitReason != "error" {
			t.Fatalf("exit_reason = %q, want %q", payload.ExitReason, "error")
		}
	})
}

func TestRunCancelledContextAndExitReasons(t *testing.T) {
	t.Run("live programs cancelled context emits cancelled exit_reason and exits 1", func(t *testing.T) {
		fixture := writeFixtureFile(t)
		ctx, cancel := context.WithCancel(context.Background())
		cancel()

		var stdout, stderr bytes.Buffer
		fetcher := stubFetcher{digests: map[string]string{
			"https://www.gov.uk/unchanged": monitor.NormalizeAndHash("<p>Unchanged page</p>"),
		}}
		code := runWithContext(ctx, []string{"--input", fixture, "--as-of", "2026-12-13", "--live", "--json", "--per-host-delay", "0"}, &stdout, &stderr, fetcher)
		if code != 1 {
			t.Fatalf("exit = %d, want 1 (stderr=%s out=%s)", code, stderr.String(), stdout.String())
		}
		var report monitor.MonitorReport
		if err := json.Unmarshal(stdout.Bytes(), &report); err != nil {
			t.Fatalf("unmarshal report: %v (out=%s)", err, stdout.String())
		}
		if report.ExitReason != "cancelled" {
			t.Fatalf("exit_reason = %q, want %q", report.ExitReason, "cancelled")
		}
	})

	t.Run("live programs deadline exceeded emits timeout exit_reason", func(t *testing.T) {
		fixture := writeFixtureFile(t)
		ctx, cancel := context.WithDeadline(context.Background(), time.Now().Add(-time.Second))
		defer cancel()

		var stdout, stderr bytes.Buffer
		code := runWithContext(ctx, []string{"--input", fixture, "--as-of", "2026-12-13", "--live", "--json", "--per-host-delay", "0"}, &stdout, &stderr, stubFetcher{})
		if code != 1 {
			t.Fatalf("exit = %d, want 1", code)
		}
		var report monitor.MonitorReport
		if err := json.Unmarshal(stdout.Bytes(), &report); err != nil {
			t.Fatalf("unmarshal report: %v (out=%s)", err, stdout.String())
		}
		if report.ExitReason != "timeout" {
			t.Fatalf("exit_reason = %q, want %q", report.ExitReason, "timeout")
		}
	})

	t.Run("live programs distinguishes drift from ok and error", func(t *testing.T) {
		fixture := writeFixtureFile(t)
		unchanged := monitor.NormalizeAndHash("<p>Unchanged page</p>")
		okFetcher := stubFetcher{digests: map[string]string{
			"https://www.gov.uk/unchanged": unchanged,
			"https://www.gov.uk/modified":  monitor.NormalizeAndHash("<p>Income cap: 950000</p>"),
			"https://www.gov.uk/expiring":  unchanged,
		}}

		var stdout, stderr bytes.Buffer
		code := runWithContext(context.Background(), []string{"--input", fixture, "--as-of", "2026-12-13", "--live", "--json", "--per-host-delay", "0"}, &stdout, &stderr, okFetcher)
		if code != 0 {
			t.Fatalf("drift without fail-on-alerts exit = %d, want 0", code)
		}
		var driftReport monitor.MonitorReport
		if err := json.Unmarshal(stdout.Bytes(), &driftReport); err != nil {
			t.Fatal(err)
		}
		if driftReport.ExitReason != "drift" {
			t.Fatalf("drift exit_reason = %q, want %q", driftReport.ExitReason, "drift")
		}

		stdout.Reset()
		stderr.Reset()
		code = runWithContext(context.Background(), []string{"--input", fixture, "--as-of", "2026-12-13", "--live", "--json", "--per-host-delay", "0"}, &stdout, &stderr, stubFetcher{})
		if code != 1 {
			t.Fatalf("error exit = %d, want 1", code)
		}
		var errReport monitor.MonitorReport
		if err := json.Unmarshal(stdout.Bytes(), &errReport); err != nil {
			t.Fatal(err)
		}
		if errReport.ExitReason != "error" {
			t.Fatalf("error exit_reason = %q, want %q", errReport.ExitReason, "error")
		}

		cleanPath := filepath.Join(t.TempDir(), "clean.json")
		raw, err := json.Marshal([]monitor.LiveProgram{{
			ID: "ok-1", Slug: "ok-1", Source: "https://www.gov.uk/unchanged", ReviewBy: "2027-06-01", SnapshotHash: unchanged,
		}})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(cleanPath, raw, 0o600); err != nil {
			t.Fatal(err)
		}
		stdout.Reset()
		stderr.Reset()
		code = runWithContext(context.Background(), []string{"--input", cleanPath, "--as-of", "2026-12-13", "--live", "--json", "--per-host-delay", "0"}, &stdout, &stderr, okFetcher)
		if code != 0 {
			t.Fatalf("clean exit = %d, want 0 (stderr=%s)", code, stderr.String())
		}
		var okReport monitor.MonitorReport
		if err := json.Unmarshal(stdout.Bytes(), &okReport); err != nil {
			t.Fatal(err)
		}
		if okReport.ExitReason != "ok" {
			t.Fatalf("ok exit_reason = %q, want %q", okReport.ExitReason, "ok")
		}
	})

	t.Run("watch state mode cancelled context preserves baseline and emits cancelled", func(t *testing.T) {
		dir := t.TempDir()
		statePath := filepath.Join(dir, "state.json")
		existingDigest := monitor.NormalizeAndHash("baseline")
		initial := &monitor.WatchState{
			Version: 1,
			Entries: map[string]monitor.WatchEntry{
				"https://example.org/page": {Digest: existingDigest, CheckedAt: "2026-12-01T00:00:00Z"},
			},
		}
		if err := initial.Save(statePath); err != nil {
			t.Fatal(err)
		}

		ctx, cancel := context.WithCancel(context.Background())
		cancel()

		var stdout, stderr bytes.Buffer
		fetcher := stubFetcher{digests: map[string]string{
			"https://example.org/page": monitor.NormalizeAndHash("should-not-overwrite"),
		}}
		code := runWithContext(ctx, []string{"--urls", "https://example.org/page", "--allowed-hosts", "example.org", "--state", statePath, "--per-host-delay", "0"}, &stdout, &stderr, fetcher)
		if code != 1 {
			t.Fatalf("exit = %d, want 1 (stderr=%s out=%s)", code, stderr.String(), stdout.String())
		}
		var payload struct {
			ExitReason string `json:"exit_reason"`
		}
		if err := json.Unmarshal(stdout.Bytes(), &payload); err != nil {
			t.Fatalf("unmarshal watch report: %v (out=%s)", err, stdout.String())
		}
		if payload.ExitReason != "cancelled" {
			t.Fatalf("exit_reason = %q, want %q", payload.ExitReason, "cancelled")
		}
		saved, err := monitor.LoadWatchState(statePath)
		if err != nil {
			t.Fatal(err)
		}
		if got := saved.Entries["https://example.org/page"].Digest; got != existingDigest {
			t.Fatalf("baseline digest mutated on cancelled run: got %s, want %s", got, existingDigest)
		}
	})

	t.Run("mid-run cancellation flushes completed URL and preserves pending baseline", func(t *testing.T) {
		dir := t.TempDir()
		statePath := filepath.Join(dir, "state.json")
		url1 := "https://example.org/first"
		url2 := "https://example.org/second"
		old1 := monitor.NormalizeAndHash("old1")
		old2 := monitor.NormalizeAndHash("old2")
		new1 := monitor.NormalizeAndHash("new1")
		initial := &monitor.WatchState{
			Version: 1,
			Entries: map[string]monitor.WatchEntry{
				url1: {Digest: old1, CheckedAt: "2026-12-01T00:00:00Z"},
				url2: {Digest: old2, CheckedAt: "2026-12-01T00:00:00Z"},
			},
		}
		if err := initial.Save(statePath); err != nil {
			t.Fatal(err)
		}

		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		fetchedSecond := false
		cf := cancellingFetcher{onFetch: func(rawURL string) (string, error) {
			if rawURL == url1 {
				cancel()
				return new1, nil
			}
			fetchedSecond = true
			return monitor.NormalizeAndHash("should-not-run"), nil
		}}

		var stdout, stderr bytes.Buffer
		code := runWithContext(ctx, []string{
			"--urls", url1 + "," + url2,
			"--allowed-hosts", "example.org",
			"--state", statePath,
			"--workers", "1",
			"--per-host-delay", "200ms",
		}, &stdout, &stderr, cf)
		if code != 1 {
			t.Fatalf("exit = %d, want 1 (stderr=%s out=%s)", code, stderr.String(), stdout.String())
		}
		if fetchedSecond {
			t.Fatal("second URL was fetched after mid-run cancellation")
		}
		var payload struct {
			ExitReason string `json:"exit_reason"`
		}
		if err := json.Unmarshal(stdout.Bytes(), &payload); err != nil {
			t.Fatalf("unmarshal report: %v (out=%s)", err, stdout.String())
		}
		if payload.ExitReason != "cancelled" {
			t.Fatalf("exit_reason = %q, want %q", payload.ExitReason, "cancelled")
		}
		saved, err := monitor.LoadWatchState(statePath)
		if err != nil {
			t.Fatal(err)
		}
		if got := saved.Entries[url1].Digest; got != new1 {
			t.Fatalf("completed URL digest = %s, want %s", got, new1)
		}
		if got := saved.Entries[url2].Digest; got != old2 {
			t.Fatalf("pending URL baseline mutated: got %s, want %s", got, old2)
		}
	})

	t.Run("stateless URL mode cancelled context emits cancelled and exits 1", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		var stdout, stderr bytes.Buffer
		code := runWithContext(ctx, []string{"--urls", "https://example.org/page", "--allowed-hosts", "example.org", "--per-host-delay", "0"}, &stdout, &stderr, stubFetcher{})
		if code != 1 {
			t.Fatalf("exit = %d, want 1 (out=%s)", code, stdout.String())
		}
		var payload struct {
			ExitReason string `json:"exit_reason"`
		}
		if err := json.Unmarshal(stdout.Bytes(), &payload); err != nil {
			t.Fatalf("unmarshal stateless report: %v (out=%s)", err, stdout.String())
		}
		if payload.ExitReason != "cancelled" {
			t.Fatalf("exit_reason = %q, want %q", payload.ExitReason, "cancelled")
		}
	})

	t.Run("live load failure emits errors=1 and exit_reason=error", func(t *testing.T) {
		var stdout, stderr bytes.Buffer
		code := runWithContext(context.Background(), []string{"--input", filepath.Join(t.TempDir(), "missing.json"), "--json"}, &stdout, &stderr)
		if code != 1 {
			t.Fatalf("exit = %d, want 1", code)
		}
		var report monitor.MonitorReport
		if err := json.Unmarshal(stdout.Bytes(), &report); err != nil {
			t.Fatalf("unmarshal load-error report: %v (out=%s)", err, stdout.String())
		}
		if report.Errors != 1 || report.ExitReason != "error" {
			t.Fatalf("got errors=%d exit_reason=%q, want errors=1 exit_reason=error", report.Errors, report.ExitReason)
		}
	})

	t.Run("corrupt state file emits JSON exit_reason=error", func(t *testing.T) {
		statePath := filepath.Join(t.TempDir(), "corrupt.json")
		if err := os.WriteFile(statePath, []byte("{not-json"), 0o600); err != nil {
			t.Fatal(err)
		}
		var stdout, stderr bytes.Buffer
		code := runWithContext(context.Background(), []string{"--urls", "https://example.org/page", "--allowed-hosts", "example.org", "--state", statePath}, &stdout, &stderr, stubFetcher{})
		if code != 1 {
			t.Fatalf("exit = %d, want 1", code)
		}
		var payload struct {
			ExitReason string `json:"exit_reason"`
		}
		if err := json.Unmarshal(stdout.Bytes(), &payload); err != nil {
			t.Fatalf("unmarshal state-error report: %v (out=%s)", err, stdout.String())
		}
		if payload.ExitReason != "error" {
			t.Fatalf("exit_reason = %q, want %q", payload.ExitReason, "error")
		}
	})

	t.Run("state save failure emits exit_reason=error instead of ok", func(t *testing.T) {
		if os.Geteuid() == 0 {
			t.Skip("read-only directory test requires non-root user")
		}
		roDir := filepath.Join(t.TempDir(), "ro")
		if err := os.Mkdir(roDir, 0o555); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(roDir, 0o755) })
		statePath := filepath.Join(roDir, "state.json")
		fetcher := stubFetcher{digests: map[string]string{
			"https://example.org/page": monitor.NormalizeAndHash("v1"),
		}}
		var stdout, stderr bytes.Buffer
		code := runWithContext(context.Background(), []string{"--urls", "https://example.org/page", "--allowed-hosts", "example.org", "--state", statePath, "--per-host-delay", "0"}, &stdout, &stderr, fetcher)
		if code != 1 {
			t.Fatalf("exit = %d, want 1 (stderr=%s out=%s)", code, stderr.String(), stdout.String())
		}
		if !strings.Contains(stderr.String(), "save watch state:") {
			t.Fatalf("expected save watch state error, got stderr=%q", stderr.String())
		}
		var payload struct {
			ExitReason string `json:"exit_reason"`
		}
		if err := json.Unmarshal(stdout.Bytes(), &payload); err != nil {
			t.Fatalf("unmarshal save-error report: %v (out=%s)", err, stdout.String())
		}
		if payload.ExitReason != "error" {
			t.Fatalf("exit_reason = %q, want %q", payload.ExitReason, "error")
		}
	})

	t.Run("cancellation during output write still exits 1 in both URL modes", func(t *testing.T) {
		fetcher := stubFetcher{digests: map[string]string{
			"https://example.org/page": monitor.NormalizeAndHash("v1"),
		}}

		t.Run("stateless mode", func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			stdout := &cancelOnWriteBuffer{cancel: cancel}
			var stderr bytes.Buffer
			code := runWithContext(ctx, []string{"--urls", "https://example.org/page", "--allowed-hosts", "example.org", "--per-host-delay", "0"}, stdout, &stderr, fetcher)
			if code != 1 {
				t.Fatalf("exit = %d, want 1 (stderr=%s)", code, stderr.String())
			}
		})

		t.Run("state mode", func(t *testing.T) {
			statePath := filepath.Join(t.TempDir(), "state.json")
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			stdout := &cancelOnWriteBuffer{cancel: cancel}
			var stderr bytes.Buffer
			code := runWithContext(ctx, []string{"--urls", "https://example.org/page", "--allowed-hosts", "example.org", "--state", statePath, "--per-host-delay", "0"}, stdout, &stderr, fetcher)
			if code != 1 {
				t.Fatalf("exit = %d, want 1 (stderr=%s)", code, stderr.String())
			}
		})
	})
}

type cancelOnWriteBuffer struct {
	bytes.Buffer
	cancel func()
}

func (w *cancelOnWriteBuffer) Write(p []byte) (int, error) {
	if w.cancel != nil {
		w.cancel()
		w.cancel = nil
	}
	return w.Buffer.Write(p)
}

type cancellingFetcher struct {
	onFetch func(rawURL string) (string, error)
}

func (c cancellingFetcher) FetchDigest(ctx context.Context, rawURL string) (string, error) {
	return c.onFetch(rawURL)
}

func TestTextReportIncludesCanonicalURLForUnchangedSource(t *testing.T) {
	const oldURL, newURL = "https://example.gov.in/old", "https://example.gov.in/new"
	alert := monitor.SourceAlert{URL: oldURL, Status: monitor.SourceUnchanged, RedirectInfo: monitor.RedirectInfo{
		PermanentRedirects:    []monitor.PermanentRedirect{{From: oldURL, To: newURL, Status: 301}},
		SuggestedCanonicalURL: newURL,
	}}
	report := monitor.MonitorReport{Findings: []monitor.ProgramFinding{{SchemeID: "demo", SourceAlerts: []monitor.SourceAlert{alert}}}}
	var out, stderr bytes.Buffer
	if err := writeTextReport(&out, &stderr, report); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), "301 "+oldURL+" -> "+newURL) || !strings.Contains(out.String(), "SUGGESTED CANONICAL [demo]: "+newURL) {
		t.Fatal(out.String())
	}
}
