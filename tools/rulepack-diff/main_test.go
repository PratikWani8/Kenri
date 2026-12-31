package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const yamlHeader = `schema_version: 1
id: in.example.x
version: 0.1.0
status: draft
jurisdiction: IN
authority: "Example"
effective:
  from: 2026-04-01
sources:
  - id: notif
    title: "Example notification"
    url: "https://example.gov/notif"
    retrieved: 2026-04-01
inputs:
  - id: income
    type: money
    currency: INR
    mutable: true
  - id: enrolled
    type: bool
    mutable: true
parameters:
  - id: income_cap
    type: money
    currency: INR
    values:
      - from: 2026-04-01
        value: CAP
    source: notif
    clause: "4(b)"
criteria:
  - id: income-cap
    kind: exclude
    when: "income > income_cap"
    source: notif
    clause: "4(b)"
  - id: enrolled
    kind: require
    when: "enrolled"
    source: notif
    clause: "3(c)"
tests:
  - name: mid income enrolled
    as_of: 2026-06-01
    given:
      income: 150
      enrolled: ENROLLED
    expect: eligible
`

func writePack(t *testing.T, name, cap, enrolled string) string {
	t.Helper()
	body := strings.NewReplacer("CAP", cap, "ENROLLED", enrolled).Replace(yamlHeader)
	path := filepath.Join(t.TempDir(), name)
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func run(args ...string) (int, string, string) {
	var out, errb bytes.Buffer
	code := runDiff(args, &out, &errb)
	return code, out.String(), errb.String()
}

func TestCLITextDefaultUnchanged(t *testing.T) {
	oldP := writePack(t, "old.yaml", "200", "true")
	newP := writePack(t, "new.yaml", "100", "true")
	code, out, errb := run(oldP, newP)
	if code != 0 || errb != "" {
		t.Fatalf("code=%d stderr=%q", code, errb)
	}
	if !strings.Contains(out, "CHANGED [mid income enrolled]: eligible -> ineligible") ||
		!strings.HasSuffix(out, "rulepack-diff summary: +0 gained, -1 lost, 1 changed, 0 tests added, 0 removed, 0 renamed\n") {
		t.Errorf("unexpected output:\n%s", out)
	}
	for _, flagArgs := range [][]string{{"--format", "text"}, {"--format=text"}} {
		code, explicit, _ := run(append(flagArgs, oldP, newP)...)
		if code != 0 || explicit != out {
			t.Errorf("%v differs from default:\n%s\n%s", flagArgs, explicit, out)
		}
	}
}

func TestCLIJSONReportsCriterionFlip(t *testing.T) {
	// income 150 > cap 100, so both versions are ineligible; only the
	// enrolled criterion result flips from true to false.
	oldP := writePack(t, "old.yaml", "100", "false")
	newP := writePack(t, "new.yaml", "200", "false")
	code, out, errb := run("--format", "json", oldP, newP)
	if code != 0 || errb != "" {
		t.Fatalf("code=%d stderr=%q", code, errb)
	}
	var got jsonReport
	if err := json.Unmarshal([]byte(out), &got); err != nil {
		t.Fatalf("invalid JSON: %v\n%s", err, out)
	}
	if got.Old != oldP || got.New != newP || got.Error != "" {
		t.Errorf("paths/error = %q %q %q", got.Old, got.New, got.Error)
	}
	if len(got.Structural) != 1 || !strings.HasPrefix(got.Structural[0], "CHANGED PARAMETER income_cap") {
		t.Errorf("structural = %v", got.Structural)
	}
	if len(got.Tests) != 1 {
		t.Fatalf("tests = %+v", got.Tests)
	}
	td := got.Tests[0]
	if td.Status != "changed" || td.OutcomeChanged || td.OldOutcome != "ineligible" || td.NewOutcome != "ineligible" ||
		len(td.Criteria) != 1 || td.Criteria[0] != (CriterionChange{ID: "income-cap", Old: "true", New: "false"}) {
		t.Errorf("unexpected test %+v", td)
	}
	if got.Summary.Changed != 1 || got.Summary.Lost != 0 {
		t.Errorf("summary = %+v", got.Summary)
	}
}

func TestCLIJSONIdenticalHasEmptyArrays(t *testing.T) {
	p := writePack(t, "same.yaml", "200", "true")
	code, out, _ := run("--format", "json", p, p)
	if code != 0 {
		t.Fatalf("code=%d", code)
	}
	if !strings.Contains(out, "\"structural\": []") || strings.Contains(out, "\"criteria\"") {
		t.Errorf("unexpected JSON:\n%s", out)
	}
	var got jsonReport
	if err := json.Unmarshal([]byte(out), &got); err != nil || len(got.Tests) != 1 || got.Tests[0].Status != "unchanged" {
		t.Errorf("unexpected JSON: %v\n%s", err, out)
	}
}

func TestCLIMarkdown(t *testing.T) {
	oldP := writePack(t, "old.yaml", "100", "false")
	newP := writePack(t, "new.yaml", "200", "false")
	code, out, errb := run("--format", "markdown", oldP, newP)
	if code != 0 || errb != "" {
		t.Fatalf("code=%d stderr=%q", code, errb)
	}
	for _, want := range []string{
		"## Rulepack diff: `" + oldP + "`",
		"- CHANGED PARAMETER income\\_cap",
		"| Test | Status | Old outcome | New outcome | Details |",
		"| mid income enrolled | changed | ineligible | ineligible | outcome unchanged; criterion `income-cap`: true -> false |",
		"**Summary:** +0 gained, -0 lost, 1 changed, 0 tests added, 0 removed, 0 renamed",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("missing %q in:\n%s", want, out)
		}
	}

	// Structural change plus an outcome flip that loses eligibility.
	oldP2 := writePack(t, "old2.yaml", "200", "true")
	newP2 := writePack(t, "new2.yaml", "100", "true")
	_, out2, _ := run("--format", "markdown", oldP2, newP2)
	if !strings.Contains(out2, "- CHANGED PARAMETER income\\_cap") ||
		!strings.Contains(out2, "| mid income enrolled | changed | eligible | ineligible | criterion `income-cap`: false -> true |") ||
		!strings.Contains(out2, "-1 lost") {
		t.Errorf("unexpected markdown:\n%s", out2)
	}

	_, same, _ := run("--format", "markdown", oldP, oldP)
	if !strings.Contains(same, "No test changes.") {
		t.Errorf("unexpected markdown:\n%s", same)
	}
}

func TestCLIFailOnLost(t *testing.T) {
	eligible := writePack(t, "eligible.yaml", "200", "true")
	ineligible := writePack(t, "ineligible.yaml", "100", "true")

	code, out, errb := run("--fail-on-lost", eligible, ineligible)
	if code != 1 || !strings.Contains(errb, "--fail-on-lost: 1 test(s) lost eligibility") {
		t.Errorf("lost: code=%d stderr=%q", code, errb)
	}
	if !strings.Contains(out, "-1 lost") {
		t.Errorf("report should still be printed:\n%s", out)
	}
	if code, _, _ := run(eligible, ineligible); code != 0 {
		t.Errorf("without --fail-on-lost lost eligibility should exit 0, got %d", code)
	}
	if code, _, errb := run("--fail-on-lost", ineligible, eligible); code != 0 || errb != "" {
		t.Errorf("gained: code=%d stderr=%q", code, errb)
	}
	if code, _, _ := run("--fail-on-lost", "--format", "json", eligible, eligible); code != 0 {
		t.Errorf("identical: code=%d", code)
	}
}

func TestCLIArgumentErrors(t *testing.T) {
	p := writePack(t, "p.yaml", "100", "true")
	missing := filepath.Join(t.TempDir(), "missing.yaml")
	cases := [][]string{
		{},
		{p},
		{p, p, p},
		{"--format", "xml", p, p},
		{"--bogus", p, p},
	}
	for _, args := range cases {
		if code, out, errb := run(args...); code != 2 || out != "" || errb == "" {
			t.Errorf("args %v: code=%d out=%q err=%q", args, code, out, errb)
		}
	}
	if code, _, _ := run("--help"); code != 0 {
		t.Errorf("--help code=%d", code)
	}
	if code, _, errb := run(missing, p); code != 1 || !strings.HasPrefix(errb, "load old:") {
		t.Errorf("missing old: code=%d err=%q", code, errb)
	}
	if code, _, errb := run(p, missing); code != 1 || !strings.HasPrefix(errb, "load new:") {
		t.Errorf("missing new: code=%d err=%q", code, errb)
	}
}

func TestStructuralOutputDoesNotParseText(t *testing.T) {
	r := Report{Lines: []string{"VERSION: stale"}, Structural: []string{"  preserved"}}
	var buf bytes.Buffer
	if err := writeJSON(&buf, r, "a", "b", nil); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(buf.String(), "  preserved") || strings.Contains(buf.String(), "stale") {
		t.Fatal(buf.String())
	}
	if got := mdEscape("a|b`c"); got != "a\\|b\\`c" {
		t.Errorf("mdEscape = %q", got)
	}
}

// failOnNthWriter succeeds until the nth Write, then fails. Later writes
// succeed again so a swallowed body error cannot hide behind a successful
// summary write.
type failOnNthWriter struct {
	n, failOn int
	buf       bytes.Buffer
}

func (w *failOnNthWriter) Write(p []byte) (int, error) {
	w.n++
	if w.n == w.failOn {
		return 0, errors.New("write failed")
	}
	return w.buf.Write(p)
}

func TestWriteReportPropagatesTextBodyWriteError(t *testing.T) {
	r := Report{Lines: []string{"CHANGED [t]: eligible -> ineligible", "  CRITERION [t] income-cap: false -> true"}}
	w := &failOnNthWriter{failOn: 1}
	err := writeReport(w, r, "old.yaml", "new.yaml", "text", nil)
	if err == nil {
		t.Fatal("expected text body write error to be returned")
	}
	if w.n != 1 {
		t.Errorf("writes = %d, want 1 (return immediately on body failure)", w.n)
	}
	if strings.Contains(w.buf.String(), "rulepack-diff summary:") {
		t.Errorf("summary should not be written after a body error:\n%s", w.buf.String())
	}
}

func TestCLITextWriteErrorExitsNonZero(t *testing.T) {
	oldP := writePack(t, "old.yaml", "200", "true")
	newP := writePack(t, "new.yaml", "100", "true")
	var errb bytes.Buffer
	code := runDiff([]string{oldP, newP}, &failOnNthWriter{failOn: 1}, &errb)
	if code != 1 {
		t.Fatalf("code=%d, want 1", code)
	}
	if !strings.Contains(errb.String(), "rulepack-diff: write output:") {
		t.Errorf("stderr=%q", errb.String())
	}
}

func TestMarkdownEscapesAngleBracketsInPlainTextNotCodeSpans(t *testing.T) {
	if got := mdEscape("<senior>"); got != "&lt;senior&gt;" {
		t.Errorf("mdEscape(<senior>) = %q", got)
	}
	if got := mdCode("<senior>"); got != "<senior>" {
		t.Errorf("mdCode(<senior>) = %q", got)
	}
	if got := mdCode("a|b`c"); got != "a\\|b'c" {
		t.Errorf("mdCode = %q", got)
	}

	r := Report{
		Changed: 1,
		Tests: []TestDiff{{
			Name:       "<senior>",
			Status:     "changed",
			OldOutcome: "ineligible",
			NewOutcome: "ineligible",
			Criteria:   []CriterionChange{{ID: "<tag>", Old: "true", New: "false"}},
		}},
	}
	var buf bytes.Buffer
	if err := writeMarkdown(&buf, r, "old.yaml", "new.yaml", nil); err != nil {
		t.Fatal(err)
	}
	out := buf.String()
	if !strings.Contains(out, "| &lt;senior&gt; | changed |") {
		t.Errorf("plain-text table cell should escape <senior>:\n%s", out)
	}
	if strings.Contains(out, "| <senior> |") {
		t.Errorf("raw <senior> leaked into a Markdown table cell:\n%s", out)
	}
	if !strings.Contains(out, "criterion `<tag>`: true -> false") {
		t.Errorf("code span should keep <tag> unescaped:\n%s", out)
	}
	if strings.Contains(out, "criterion `&lt;tag&gt;`:") {
		t.Errorf("code span should not HTML-escape <tag>:\n%s", out)
	}
}

func TestDiffBlockDescriptionOnly(t *testing.T) {
	for _, style := range []string{"|", ">"} {
		t.Run(style, func(t *testing.T) {
			pack := func(detail string) string {
				path := writePack(t, "pack.yaml", "200", "true")
				body, err := os.ReadFile(path)
				if err != nil {
					t.Fatal(err)
				}
				description := "    description: " + style + "\n      Income limit\n      " + detail + "\n"
				updated := strings.Replace(string(body), "    kind: exclude", description+"    kind: exclude", 1)
				if err := os.WriteFile(path, []byte(updated), 0600); err != nil {
					t.Fatal(err)
				}
				return path
			}
			code, out, stderr := run(pack("before"), pack("after"))
			if code != 0 || !strings.Contains(out, "CHANGED CRITERION income-cap") || !strings.Contains(out, "before") || !strings.Contains(out, "after") {
				t.Fatalf("code=%d output=%s stderr=%s", code, out, stderr)
			}
		})
	}
}
