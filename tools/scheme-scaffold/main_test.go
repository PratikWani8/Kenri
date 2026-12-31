package main

import (
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/SynthReaper/Kenri/packages/engine"
	"github.com/SynthReaper/Kenri/packages/engine/rpfile"
)

var testNow = time.Date(2026, 3, 14, 12, 0, 0, 0, time.UTC)

func TestScaffoldValid(t *testing.T) {
	root := t.TempDir()
	dir, err := scaffold(root, "uk", "help-to-save", defaultMetadata(), testNow)
	if err != nil {
		t.Fatalf("scaffold: %v", err)
	}
	wantDir := filepath.Join(root, "rulepacks", "uk", "draft", "help-to-save")
	if dir != wantDir {
		t.Errorf("dir = %q, want %q", dir, wantDir)
	}
	for _, name := range []string{"OWNERS", "scheme.yaml", "0.1.0.yaml"} {
		if _, err := os.Stat(filepath.Join(dir, name)); err != nil {
			t.Errorf("expected %s to exist: %v", name, err)
		}
	}
	rulepack, err := os.ReadFile(filepath.Join(dir, "0.1.0.yaml"))
	if err != nil {
		t.Fatalf("read 0.1.0.yaml: %v", err)
	}
	// The starter rulepack needs the sections rulepack-lint and
	// rulepack-test look for, tied to the scaffolded scheme.
	for _, want := range []string{
		"schema_version: 1",
		"id: uk.draft.help-to-save",
		"version: 0.1.0",
		"status: draft",
		"jurisdiction: uk",
		"inputs:",
		"parameters:",
		"criteria:",
		"tests:",
		"expect: eligible",
		"expect: ineligible",
	} {
		if !strings.Contains(string(rulepack), want) {
			t.Errorf("0.1.0.yaml missing %q", want)
		}
	}
	scheme, err := os.ReadFile(filepath.Join(dir, "scheme.yaml"))
	if err != nil {
		t.Fatalf("read scheme.yaml: %v", err)
	}
	if !strings.Contains(string(scheme), "id: uk.draft.help-to-save") {
		t.Errorf("scheme.yaml id does not match rulepack id:\n%s", scheme)
	}
}

func TestScaffoldRejectsUnsafeSlugs(t *testing.T) {
	bad := []string{
		"",
		"..",
		"../etc",
		"a/b",
		`a\b`,
		"a.b",
		"Upper",
		"under_score",
		"has space",
		"-leading-hyphen",
		"trailing-hyphen-",
		"-",
	}
	for _, value := range bad {
		for _, tc := range []struct{ jur, slug string }{
			{value, "valid-slug"},
			{"uk", value},
		} {
			root := t.TempDir()
			if _, err := scaffold(root, tc.jur, tc.slug, defaultMetadata(), testNow); err == nil {
				t.Errorf("scaffold(%q, %q) succeeded, want error", tc.jur, tc.slug)
			}
			// A rejected scaffold must not create anything.
			entries, err := os.ReadDir(root)
			if err != nil {
				t.Fatalf("read root: %v", err)
			}
			if len(entries) != 0 {
				t.Errorf("scaffold(%q, %q) created %v despite the error", tc.jur, tc.slug, entries)
			}
		}
	}
}

func TestScaffoldDoesNotOverwrite(t *testing.T) {
	root := t.TempDir()
	dir, err := scaffold(root, "uk", "help-to-save", defaultMetadata(), testNow)
	if err != nil {
		t.Fatalf("first scaffold: %v", err)
	}
	owners := filepath.Join(dir, "OWNERS")
	if err := os.WriteFile(owners, []byte("@someone\n"), 0o644); err != nil {
		t.Fatalf("edit OWNERS: %v", err)
	}
	if _, err := scaffold(root, "uk", "help-to-save", defaultMetadata(), testNow); err == nil {
		t.Fatal("second scaffold succeeded, want error")
	}
	got, err := os.ReadFile(owners)
	if err != nil {
		t.Fatalf("read OWNERS: %v", err)
	}
	if string(got) != "@someone\n" {
		t.Errorf("OWNERS was overwritten: %q", got)
	}
}

// loadScaffold scaffolds into a temp dir and loads the starter rulepack,
// failing if it does not lint or its embedded tests do not pass.
func loadScaffold(t *testing.T, meta metadata, now time.Time) (string, *rpfile.Document) {
	t.Helper()
	dir, err := scaffold(t.TempDir(), "uk", "help-to-save", meta, now)
	if err != nil {
		t.Fatalf("scaffold: %v", err)
	}
	doc, err := rpfile.Load(filepath.Join(dir, "0.1.0.yaml"))
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	if errs := rpfile.Lint(doc); len(errs) > 0 {
		t.Errorf("lint: %v", errs)
	}
	for _, tc := range doc.Tests {
		dec, err := engine.Evaluate(&doc.Rulepack, tc.Given, tc.AsOf, engine.Options{})
		if err != nil {
			t.Errorf("%s: %v", tc.Name, err)
		} else if string(dec.Outcome) != tc.Expect {
			t.Errorf("%s: got %s, want %s", tc.Name, dec.Outcome, tc.Expect)
		}
	}
	return dir, doc
}

func TestScaffoldDates(t *testing.T) {
	for _, tc := range []struct {
		name                        string
		now                         time.Time
		dayBefore, today, reviewDue string
	}{
		{"utc", testNow, "2026-03-13", "2026-03-14", "2027-03-14"},
		{"local date ahead of utc", time.Date(2027, 1, 1, 3, 0, 0, 0, time.FixedZone("IST", 19800)), "2026-12-30", "2026-12-31", "2027-12-31"},
		{"local date behind utc", time.Date(2026, 12, 31, 22, 0, 0, 0, time.FixedZone("EST", -18000)), "2026-12-31", "2027-01-01", "2028-01-01"},
		{"leap day", time.Date(2028, 2, 29, 12, 0, 0, 0, time.UTC), "2028-02-28", "2028-02-29", "2029-03-01"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, doc := loadScaffold(t, defaultMetadata(), tc.now)
			if got := doc.Rulepack.Effective.From; got != tc.today {
				t.Errorf("effective.from = %q, want %q", got, tc.today)
			}
			if got := doc.Sources[0].Retrieved; got != tc.today {
				t.Errorf("retrieved = %q, want %q", got, tc.today)
			}
			if got := doc.Rulepack.Parameters[0].Values[0].From; got != tc.today {
				t.Errorf("parameter from = %q, want %q", got, tc.today)
			}
			// Cases on both sides of effective.from keep rulepack-test --mutate green.
			asOf := map[string]string{}
			for _, c := range doc.Tests {
				asOf[c.Expect] = c.AsOf
			}
			if asOf["eligible"] != tc.today || asOf["not_in_force"] != tc.dayBefore {
				t.Errorf("test dates = %v, want eligible on %s and not_in_force on %s", asOf, tc.today, tc.dayBefore)
			}
			if doc.ReviewDue != tc.reviewDue {
				t.Errorf("review_due = %q, want %q", doc.ReviewDue, tc.reviewDue)
			}
		})
	}
}

func TestScaffoldMetadata(t *testing.T) {
	for _, authority := range []string{"HM Treasury: Savings #1", `The "Savings" Office`, "Citizen's Office", "Ministère de la Santé", "शिक्षा मंत्रालय"} {
		meta := metadata{
			Authority:   authority,
			OfficialURL: "https://www.gov.uk/help-to-save?a=1#apply",
			Category:    "savings",
			Language:    "no",
			Owner:       "@example-org/reviewers",
		}
		dir, doc := loadScaffold(t, meta, testNow)
		if doc.Rulepack.Authority != authority {
			t.Errorf("rulepack authority = %q, want %q", doc.Rulepack.Authority, authority)
		}
		if doc.Sources[0].URL != meta.OfficialURL {
			t.Errorf("source url = %q, want %q", doc.Sources[0].URL, meta.OfficialURL)
		}
		scheme, err := rpfile.LoadScheme(filepath.Join(dir, "scheme.yaml"))
		if err != nil {
			t.Fatalf("load scheme: %v", err)
		}
		if scheme.Authority != authority {
			t.Errorf("scheme authority = %q, want %q", scheme.Authority, authority)
		}
		if len(scheme.Categories) != 1 || scheme.Categories[0] != "savings" {
			t.Errorf("categories = %v, want [savings]", scheme.Categories)
		}
		raw, err := os.ReadFile(filepath.Join(dir, "scheme.yaml"))
		if err != nil {
			t.Fatalf("read scheme.yaml: %v", err)
		}
		for _, want := range []string{
			"official_url: \"https://www.gov.uk/help-to-save?a=1#apply\"\n",
			"languages:\n  - \"no\"\n",
		} {
			if !strings.Contains(string(raw), want) {
				t.Errorf("scheme.yaml missing %q:\n%s", want, raw)
			}
		}
		owners, err := os.ReadFile(filepath.Join(dir, "OWNERS"))
		if err != nil {
			t.Fatalf("read OWNERS: %v", err)
		}
		if want := "# Named jurisdiction reviewers\n@example-org/reviewers\n"; string(owners) != want {
			t.Errorf("OWNERS = %q, want %q", owners, want)
		}
	}
}

func TestScaffoldRejectsInvalidMetadata(t *testing.T) {
	for name, change := range map[string]func(*metadata){
		"empty authority":     func(m *metadata) { m.Authority = " " },
		"multiline authority": func(m *metadata) { m.Authority = "A\nstatus: published" },
		"mixed quotes":        func(m *metadata) { m.Authority = `Citizen's "Office"` },
		"invalid utf-8":       func(m *metadata) { m.Authority = "Minist\xe8re" },
		"noncharacter":        func(m *metadata) { m.Authority = "A\uFFFEB" },
		"line separator":      func(m *metadata) { m.Authority = "A\u2028B" },
		"invalid utf-8 url":   func(m *metadata) { m.OfficialURL = "https://example.org/\xe8" },
		"relative url":        func(m *metadata) { m.OfficialURL = "www.gov.uk" },
		"non-http url":        func(m *metadata) { m.OfficialURL = "javascript:alert(1)" },
		"category":            func(m *metadata) { m.Category = "Not A Slug" },
		"language":            func(m *metadata) { m.Language = "english language" },
		"owner without @":     func(m *metadata) { m.Owner = "someone" },
		"multiline owner":     func(m *metadata) { m.Owner = "@a\n@b" },
	} {
		t.Run(name, func(t *testing.T) {
			meta := defaultMetadata()
			change(&meta)
			root := t.TempDir()
			if _, err := scaffold(root, "uk", "help-to-save", meta, testNow); err == nil {
				t.Error("scaffold succeeded, want error")
			}
			entries, err := os.ReadDir(root)
			if err != nil {
				t.Fatalf("read root: %v", err)
			}
			if len(entries) != 0 {
				t.Errorf("scaffold created %v despite the error", entries)
			}
		})
	}
}

func TestParseArgs(t *testing.T) {
	custom := metadata{"HMRC", "https://www.gov.uk", "savings", "cy", "@someone"}
	for _, tc := range []struct {
		name string
		args []string
		want metadata
	}{
		{"positional only", []string{"uk", "help"}, defaultMetadata()},
		{"flags first", []string{"--authority", "HMRC", "--official-url", "https://www.gov.uk", "--category", "savings", "--language", "cy", "--owner", "@someone", "uk", "help"}, custom},
		{"flags mixed", []string{"--authority=HMRC", "uk", "--official-url=https://www.gov.uk", "--category=savings", "help", "--language=cy", "--owner=@someone"}, custom},
	} {
		t.Run(tc.name, func(t *testing.T) {
			jur, slug, meta, err := parseArgs(tc.args, io.Discard)
			if err != nil {
				t.Fatalf("parseArgs: %v", err)
			}
			if jur != "uk" || slug != "help" || meta != tc.want {
				t.Errorf("got %q %q %+v, want uk help %+v", jur, slug, meta, tc.want)
			}
		})
	}
	for _, args := range [][]string{nil, {"uk"}, {"uk", "help", "extra"}, {"--unknown", "uk", "help"}} {
		if _, _, _, err := parseArgs(args, io.Discard); err == nil {
			t.Errorf("parseArgs(%q) succeeded, want error", args)
		}
	}
}

func TestScaffoldPreflightsLastFile(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "rulepacks", "uk", "draft", "example")
	if err := os.MkdirAll(dir, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "0.1.0.yaml"), []byte("keep"), 0644); err != nil {
		t.Fatal(err)
	}
	if _, err := scaffold(root, "uk", "example", defaultMetadata(), testNow); err == nil {
		t.Fatal("expected conflict")
	}
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != 1 || entries[0].Name() != "0.1.0.yaml" {
		t.Fatalf("partial files: %v %v", entries, err)
	}
}

func TestRollbackOnSecondWrite(t *testing.T) {
	root := t.TempDir()
	write := func(path, content string) error {
		if filepath.Base(path) == "scheme.yaml" {
			return os.ErrPermission
		}
		return writeNewFile(path, content)
	}
	if _, err := scaffoldWithWriter(root, "uk", "example", defaultMetadata(), testNow, write); err != os.ErrPermission {
		t.Fatalf("unexpected error %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, "rulepacks", "uk", "draft", "example")); !os.IsNotExist(err) {
		t.Fatalf("partial directory remains: %v", err)
	}
}
