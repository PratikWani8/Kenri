package main

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/SynthReaper/Kenri/apps/monitor"
)

type cliTestFetcher struct {
	digest      string
	delay       time.Duration
	inFlight    atomic.Int32
	maxInFlight atomic.Int32
	mu          sync.Mutex
	starts      []time.Time
}

func (f *cliTestFetcher) FetchDigest(ctx context.Context, rawURL string) (string, error) {
	cur := f.inFlight.Add(1)
	defer f.inFlight.Add(-1)
	for {
		prev := f.maxInFlight.Load()
		if cur <= prev || f.maxInFlight.CompareAndSwap(prev, cur) {
			break
		}
	}
	f.mu.Lock()
	f.starts = append(f.starts, time.Now())
	f.mu.Unlock()

	if f.delay > 0 {
		select {
		case <-ctx.Done():
			return "", ctx.Err()
		case <-time.After(f.delay):
		}
	}
	return f.digest, nil
}

func writeProgramsFixture(t *testing.T, programs []monitor.LiveProgram) string {
	t.Helper()
	inputPath := filepath.Join(t.TempDir(), "programs.json")
	raw, err := json.Marshal(programs)
	if err != nil {
		t.Fatalf("marshal programs: %v", err)
	}
	if err := os.WriteFile(inputPath, raw, 0o600); err != nil {
		t.Fatalf("write programs: %v", err)
	}
	return inputPath
}

func TestRunPassesWorkersFlagToLivePrograms(t *testing.T) {
	digest := monitor.NormalizeAndHash("<p>ok</p>")
	// 4 distinct hosts: default --workers=4 would reach maxInFlight=4, while --workers=2 must cap at 2.
	programs := []monitor.LiveProgram{
		{ID: "p1", Slug: "p1", Title: "P1", Source: "https://h1.example/1", SnapshotHash: digest},
		{ID: "p2", Slug: "p2", Title: "P2", Source: "https://h2.example/2", SnapshotHash: digest},
		{ID: "p3", Slug: "p3", Title: "P3", Source: "https://h3.example/3", SnapshotHash: digest},
		{ID: "p4", Slug: "p4", Title: "P4", Source: "https://h4.example/4", SnapshotHash: digest},
	}
	inputPath := writeProgramsFixture(t, programs)

	fetcher := &cliTestFetcher{
		digest: digest,
		delay:  40 * time.Millisecond,
	}
	var stdout, stderr bytes.Buffer
	code := run(
		[]string{
			"--input", inputPath,
			"--live",
			"--json",
			"--workers", "2",
			"--per-host-delay", "0s",
		},
		&stdout,
		&stderr,
		fetcher,
	)
	if code != 0 {
		t.Fatalf("exit code = %d, want 0 (stderr=%s)", code, stderr.String())
	}
	if max := fetcher.maxInFlight.Load(); max != 2 {
		t.Fatalf("max in-flight = %d, want exactly 2 for --workers=2 across 4 distinct hosts", max)
	}

	var report monitor.MonitorReport
	if err := json.Unmarshal(stdout.Bytes(), &report); err != nil {
		t.Fatalf("unmarshal report: %v", err)
	}
	if len(report.Findings) != 4 ||
		report.Findings[0].ProgramID != "p1" ||
		report.Findings[1].ProgramID != "p2" ||
		report.Findings[2].ProgramID != "p3" ||
		report.Findings[3].ProgramID != "p4" {
		t.Fatalf("unexpected findings order: %+v", report.Findings)
	}
}

func TestRunPassesPerHostDelayFlagToLivePrograms(t *testing.T) {
	digest := monitor.NormalizeAndHash("<p>ok</p>")
	// Same host with zero fetch delay: only --per-host-delay can space the start timestamps.
	programs := []monitor.LiveProgram{
		{ID: "s1", Slug: "s1", Title: "S1", Source: "https://same.example/1", SnapshotHash: digest},
		{ID: "s2", Slug: "s2", Title: "S2", Source: "https://same.example/2", SnapshotHash: digest},
	}
	inputPath := writeProgramsFixture(t, programs)

	fetcher := &cliTestFetcher{digest: digest, delay: 0}
	var stdout, stderr bytes.Buffer
	code := run(
		[]string{
			"--input", inputPath,
			"--live",
			"--json",
			"--workers", "2",
			"--per-host-delay", "45ms",
		},
		&stdout,
		&stderr,
		fetcher,
	)
	if code != 0 {
		t.Fatalf("exit code = %d, want 0 (stderr=%s)", code, stderr.String())
	}
	if len(fetcher.starts) != 2 {
		t.Fatalf("fetch count = %d, want 2", len(fetcher.starts))
	}
	gap := fetcher.starts[1].Sub(fetcher.starts[0])
	if gap < 35*time.Millisecond {
		t.Fatalf("same-host start gap = %v, want >= 35ms for --per-host-delay=45ms", gap)
	}
}

type statefulTestFetcher struct {
	mu           sync.Mutex
	digest       string
	etag         string
	lastModified string
	seeded       map[string]struct{ etag, lastMod, digest string }
}

func (f *statefulTestFetcher) SeedValidators(rawURL, etag, lastMod, digest string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.seeded == nil {
		f.seeded = make(map[string]struct{ etag, lastMod, digest string })
	}
	f.seeded[rawURL] = struct{ etag, lastMod, digest string }{etag: etag, lastMod: lastMod, digest: digest}
}

func (f *statefulTestFetcher) Validators(rawURL string) (string, string, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.etag == "" && f.lastModified == "" {
		return "", "", false
	}
	return f.etag, f.lastModified, true
}

func (f *statefulTestFetcher) FetchDigest(_ context.Context, _ string) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.digest, nil
}

func TestRunLiveModePersistsAndRestoresWatchState(t *testing.T) {
	sourceURL := "https://example.gov/benefit"
	digestV1 := monitor.NormalizeAndHash("<p>version 1</p>")
	digestV2 := monitor.NormalizeAndHash("<p>version 2</p>")

	// No SnapshotHash on the program: baseline digest must come from --state.
	inputPath := writeProgramsFixture(t, []monitor.LiveProgram{
		{ID: "p1", Slug: "p1", Title: "Benefit", Source: sourceURL},
	})
	statePath := filepath.Join(t.TempDir(), "nested", "state.json")

	// Run 1: missing state file creates parent dir and persists digest + validators.
	f1 := &statefulTestFetcher{digest: digestV1, etag: `"v1"`, lastModified: "Mon, 01 Jan 2026 00:00:00 GMT"}
	var stdout, stderr bytes.Buffer
	code := run([]string{"--input", inputPath, "--live", "--state", statePath, "--json", "--per-host-delay", "0s"}, &stdout, &stderr, f1)
	if code != 0 {
		t.Fatalf("run 1 exit code = %d, want 0 (stderr=%s)", code, stderr.String())
	}
	saved, err := monitor.LoadWatchState(statePath)
	if err != nil {
		t.Fatalf("load state after run 1: %v", err)
	}
	entry, ok := saved.Entries[sourceURL]
	if !ok {
		t.Fatalf("state missing entry for %s", sourceURL)
	}
	if entry.Digest != digestV1 || entry.ETag != `"v1"` || entry.LastModified != "Mon, 01 Jan 2026 00:00:00 GMT" {
		t.Fatalf("unexpected run 1 state entry: %+v", entry)
	}

	// Run 2: same digest is restored and seeds the fetcher; source status is unchanged.
	f2 := &statefulTestFetcher{digest: digestV1, etag: `"v1"`, lastModified: "Mon, 01 Jan 2026 00:00:00 GMT"}
	stdout.Reset()
	stderr.Reset()
	code = run([]string{"--input", inputPath, "--live", "--state", statePath, "--json", "--per-host-delay", "0s"}, &stdout, &stderr, f2)
	if code != 0 {
		t.Fatalf("run 2 exit code = %d, want 0 (stderr=%s)", code, stderr.String())
	}
	seeded, ok := f2.seeded[sourceURL]
	if !ok || seeded.etag != `"v1"` || seeded.digest != digestV1 {
		t.Fatalf("run 2 did not seed persisted validators: %+v", f2.seeded)
	}
	var report2 monitor.MonitorReport
	if err := json.Unmarshal(stdout.Bytes(), &report2); err != nil {
		t.Fatalf("unmarshal run 2 report: %v", err)
	}
	if report2.SourceAlerts != 0 || report2.Findings[0].SourceAlerts[0].PreviousDigest != digestV1 {
		t.Fatalf("run 2 did not reuse persisted baseline digest: %+v", report2.Findings[0].SourceAlerts)
	}

	// Run 3: changed digest flags a source alert and updates persisted state.
	f3 := &statefulTestFetcher{digest: digestV2, etag: `"v2"`, lastModified: "Tue, 02 Jan 2026 00:00:00 GMT"}
	stdout.Reset()
	stderr.Reset()
	code = run([]string{"--input", inputPath, "--live", "--state", statePath, "--json", "--per-host-delay", "0s"}, &stdout, &stderr, f3)
	if code != 0 {
		t.Fatalf("run 3 exit code = %d, want 0 (stderr=%s)", code, stderr.String())
	}
	var report3 monitor.MonitorReport
	if err := json.Unmarshal(stdout.Bytes(), &report3); err != nil {
		t.Fatalf("unmarshal run 3 report: %v", err)
	}
	if report3.SourceAlerts != 1 {
		t.Fatalf("run 3 SourceAlerts = %d, want 1", report3.SourceAlerts)
	}
	saved3, err := monitor.LoadWatchState(statePath)
	if err != nil {
		t.Fatalf("load state after run 3: %v", err)
	}
	if got := saved3.Entries[sourceURL]; got.Digest != digestV2 || got.ETag != `"v2"` {
		t.Fatalf("unexpected run 3 state entry: %+v", got)
	}

	// Run 4: corrupt state file fails fast without silently discarding baselines.
	corruptPath := filepath.Join(t.TempDir(), "corrupt.json")
	if err := os.WriteFile(corruptPath, []byte("{not json"), 0o600); err != nil {
		t.Fatalf("write corrupt state: %v", err)
	}
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"--input", inputPath, "--live", "--state", corruptPath, "--json"}, &stdout, &stderr, f3); code != 1 {
		t.Fatalf("corrupt state exit code = %d, want 1", code)
	}
}
