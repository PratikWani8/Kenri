package main

import (
	"strings"
	"testing"

	"github.com/SynthReaper/Kenri/packages/engine"
	"github.com/SynthReaper/Kenri/packages/engine/rpfile"
)

func doc(capValue int64, tests []rpfile.TestCase) *rpfile.Document {
	return &rpfile.Document{
		Rulepack: engine.Rulepack{
			SchemaVersion: 1, ID: "in.example.x", Version: "0.1.0", Status: "draft",
			Jurisdiction: "IN", Authority: "Example",
			Effective: engine.EffectiveInterval{From: "2026-04-01"},
			Inputs: []engine.InputSpec{
				{ID: "income", Type: "money", Currency: "INR", Mutable: true},
				{ID: "enrolled", Type: "bool", Mutable: true},
			},
			Parameters: []engine.ParameterSpec{
				{ID: "income_cap", Type: "money", Currency: "INR", Source: "notif", Clause: "4(b)",
					Values: []engine.ParameterValue{{From: "2026-04-01", Value: capValue}}},
			},
			Criteria: []engine.Criterion{
				{ID: "income-cap", Kind: "exclude", When: "income > income_cap", Source: "notif", Clause: "4(b)"},
				{ID: "enrolled", Kind: "require", When: "enrolled", Source: "notif", Clause: "3(c)"},
			},
		},
		Tests: tests,
	}
}

func tc(name string, income int64, expect string) rpfile.TestCase {
	return rpfile.TestCase{Name: name, AsOf: "2026-06-01", Expect: expect,
		Given: engine.Inputs{"income": income, "enrolled": true}}
}

func TestDiffReportsRemovedRenamedAndStructural(t *testing.T) {
	oldDoc := doc(100, []rpfile.TestCase{
		tc("at cap", 100, "eligible"),
		tc("dropped case", 50, "eligible"),
		tc("old name", 10, "eligible"),
	})
	newDoc := doc(200, []rpfile.TestCase{
		tc("at cap", 100, "eligible"),
		tc("new name", 10, "eligible"),
		tc("brand new", 150, "eligible"),
	})
	newDoc.Rulepack.Version = "0.2.0"
	newDoc.Rulepack.Effective.From = "2026-05-01"
	newDoc.Rulepack.Inputs = append(newDoc.Rulepack.Inputs, engine.InputSpec{ID: "category", Type: "enum"})
	newDoc.Rulepack.Criteria[0].When = "income >= income_cap"

	report, err := diffDocuments(oldDoc, newDoc)
	if err != nil {
		t.Fatal(err)
	}
	joined := strings.Join(report.Lines, "\n")
	for _, want := range []string{
		"REMOVED TEST [dropped case]",
		"RENAMED TEST [old name] -> [new name]",
		"ADDED TEST [brand new]",
		"CHANGED PARAMETER income_cap",
		"ADDED INPUT category",
		"CHANGED CRITERION income-cap",
		"EFFECTIVE: 2026-04-01..open -> 2026-05-01..open",
		"VERSION: 0.1.0 -> 0.2.0",
		// 150 was over the old cap, under the new one.
		"CHANGED [brand new]: ineligible -> eligible",
	} {
		if !strings.Contains(joined, want) {
			t.Errorf("missing %q in:\n%s", want, joined)
		}
	}
	if report.RemovedTests != 1 || report.RenamedTests != 1 || report.AddedTests != 1 {
		t.Errorf("counts removed=%d renamed=%d added=%d", report.RemovedTests, report.RenamedTests, report.AddedTests)
	}
	if report.Gained != 1 || report.Lost != 0 {
		t.Errorf("gained=%d lost=%d", report.Gained, report.Lost)
	}
}

func TestDiffPropagatesEvaluateErrors(t *testing.T) {
	oldDoc := doc(100, []rpfile.TestCase{tc("bad", 1, "eligible")})
	newDoc := doc(100, []rpfile.TestCase{tc("bad", 1, "eligible")})
	// Wrong input type must surface, not read as "unchanged".
	newDoc.Tests[0].Given["income"] = "not-a-number"
	if _, err := diffDocuments(oldDoc, newDoc); err == nil {
		t.Fatal("expected evaluation error to propagate")
	}
}

func TestDiffReportsInteractionOnlyChanges(t *testing.T) {
	oldDoc, newDoc := doc(100, nil), doc(100, nil)
	oldDoc.Rulepack.Interactions = []engine.Interaction{
		{Type: engine.InteractionOffsetNote, SchemeID: "in.example.y", Note: "Old note"},
		{Type: engine.InteractionExcludes, SchemeID: "in.example.z"},
	}
	newDoc.Rulepack.Interactions = []engine.Interaction{
		{Type: engine.InteractionOffsetNote, SchemeID: "in.example.y", Note: "New note"},
		{Type: engine.InteractionRequiresNot, SchemeID: "in.example.z"},
	}
	report, err := diffDocuments(oldDoc, newDoc)
	if err != nil {
		t.Fatal(err)
	}
	joined := strings.Join(report.Lines, "\n")
	for _, want := range []string{
		"CHANGED INTERACTION offset_note \"in.example.y\": note=\"Old note\" -> note=\"New note\"",
		"REMOVED INTERACTION excludes \"in.example.z\"",
		"ADDED INTERACTION requires_not \"in.example.z\"",
	} {
		if !strings.Contains(joined, want) {
			t.Errorf("missing %q in:\n%s", want, joined)
		}
	}
}

func TestDiffIdenticalIsQuiet(t *testing.T) {
	d := doc(100, []rpfile.TestCase{tc("at cap", 100, "eligible")})
	report, err := diffDocuments(d, d)
	if err != nil {
		t.Fatal(err)
	}
	if len(report.Lines) != 0 || report.Changed != 0 {
		t.Fatalf("identical docs produced %v", report.Lines)
	}
}

// docWithResident adds a "resident" bool input and a require criterion on it.
func docWithResident(tests []rpfile.TestCase) *rpfile.Document {
	d := doc(100, tests)
	d.Rulepack.Inputs = append(d.Rulepack.Inputs, engine.InputSpec{ID: "resident", Type: "bool", Mutable: true})
	d.Rulepack.Criteria = append(d.Rulepack.Criteria, engine.Criterion{
		ID: "resident", Kind: "require", When: "resident", Source: "notif", Clause: "2(a)",
	})
	return d
}

func findTest(t *testing.T, r Report, name string) TestDiff {
	t.Helper()
	for _, td := range r.Tests {
		if td.Name == name {
			return td
		}
	}
	t.Fatalf("test %q not in report %+v", name, r.Tests)
	return TestDiff{}
}

func TestDiffReportsCriterionFlipWhileIneligible(t *testing.T) {
	// income 150 > cap 100 fails income-cap; enrolled false fails enrolled.
	failing := rpfile.TestCase{Name: "both fail", AsOf: "2026-06-01", Expect: "ineligible",
		Given: engine.Inputs{"income": int64(150), "enrolled": false}}
	oldDoc := doc(100, []rpfile.TestCase{failing})
	newDoc := doc(200, []rpfile.TestCase{failing}) // income now passes, enrolled still fails

	report, err := diffDocuments(oldDoc, newDoc)
	if err != nil {
		t.Fatal(err)
	}
	joined := strings.Join(report.Lines, "\n")
	for _, want := range []string{
		"CHANGED [both fail]: ineligible (outcome unchanged)",
		"CRITERION [both fail] income-cap: true -> false",
	} {
		if !strings.Contains(joined, want) {
			t.Errorf("missing %q in:\n%s", want, joined)
		}
	}
	if strings.Contains(joined, "CRITERION [both fail] enrolled") {
		t.Errorf("unchanged criterion reported:\n%s", joined)
	}
	if report.Changed != 1 || report.Gained != 0 || report.Lost != 0 {
		t.Errorf("changed=%d gained=%d lost=%d", report.Changed, report.Gained, report.Lost)
	}
	td := findTest(t, report, "both fail")
	if td.Status != "changed" || td.OutcomeChanged || td.OldOutcome != "ineligible" || td.NewOutcome != "ineligible" {
		t.Errorf("unexpected entry %+v", td)
	}
	if len(td.Criteria) != 1 || td.Criteria[0] != (CriterionChange{ID: "income-cap", Old: "true", New: "false"}) {
		t.Errorf("criteria = %+v", td.Criteria)
	}
}

func TestDiffReportsMissingInputsChangeWhileNeedsInfo(t *testing.T) {
	// income omitted: needs_info [income]. Adding a resident requirement
	// makes it needs_info [income, resident].
	missing := rpfile.TestCase{Name: "no income", AsOf: "2026-06-01", Expect: "needs_info",
		Given: engine.Inputs{"enrolled": true}}
	oldDoc := doc(100, []rpfile.TestCase{missing})
	newDoc := docWithResident([]rpfile.TestCase{missing})

	report, err := diffDocuments(oldDoc, newDoc)
	if err != nil {
		t.Fatal(err)
	}
	joined := strings.Join(report.Lines, "\n")
	for _, want := range []string{
		"CHANGED [no income]: needs_info (outcome unchanged)",
		"CRITERION [no income] resident: absent -> unknown",
		"MISSING_INPUTS [no income]: [income] -> [income, resident]",
	} {
		if !strings.Contains(joined, want) {
			t.Errorf("missing %q in:\n%s", want, joined)
		}
	}
	if report.Changed != 1 {
		t.Errorf("changed=%d", report.Changed)
	}
	td := findTest(t, report, "no income")
	if td.MissingInputs == nil || strings.Join(td.MissingInputs.Added, ",") != "resident" || len(td.MissingInputs.Removed) != 0 {
		t.Errorf("missing_inputs change = %+v", td.MissingInputs)
	}
}

func TestDiffOutcomeChangeIncludesCriterionDetails(t *testing.T) {
	oldDoc := doc(200, []rpfile.TestCase{tc("at 150", 150, "eligible")})
	newDoc := doc(100, []rpfile.TestCase{tc("at 150", 150, "eligible")})
	report, err := diffDocuments(oldDoc, newDoc)
	if err != nil {
		t.Fatal(err)
	}
	joined := strings.Join(report.Lines, "\n")
	if !strings.Contains(joined, "CHANGED [at 150]: eligible -> ineligible") ||
		!strings.Contains(joined, "CRITERION [at 150] income-cap: false -> true") {
		t.Errorf("unexpected lines:\n%s", joined)
	}
	if report.Changed != 1 || report.Lost != 1 {
		t.Errorf("changed=%d lost=%d", report.Changed, report.Lost)
	}
	if td := findTest(t, report, "at 150"); !td.OutcomeChanged || td.Status != "changed" {
		t.Errorf("unexpected entry %+v", td)
	}
}

func TestDiffMissingInputsHelpers(t *testing.T) {
	if diffMissingInputs(nil, []string{}) != nil {
		t.Error("nil and empty should be equal")
	}
	if diffMissingInputs([]string{"b", "a"}, []string{"a", "b"}) != nil {
		t.Error("order should not matter")
	}
	c := diffMissingInputs([]string{"a", "b"}, []string{"b", "c"})
	if c == nil || strings.Join(c.Added, ",") != "c" || strings.Join(c.Removed, ",") != "a" ||
		strings.Join(c.Old, ",") != "a,b" || strings.Join(c.New, ",") != "b,c" {
		t.Errorf("unexpected change %+v", c)
	}
	if triString(engine.TriUnknown) != "unknown" || triString(engine.Tri(9)) != "tri(9)" {
		t.Error("triString mismatch")
	}
}

func TestDiffIdenticalHasUnchangedEntries(t *testing.T) {
	d := doc(100, []rpfile.TestCase{tc("at cap", 100, "eligible")})
	report, err := diffDocuments(d, d)
	if err != nil {
		t.Fatal(err)
	}
	if len(report.Tests) != 1 || report.Tests[0].Status != "unchanged" || len(report.Tests[0].Criteria) != 0 {
		t.Fatalf("unexpected entries %+v", report.Tests)
	}
}

func TestDiffNotInForceAndRemovedTestsSkipDetailNoise(t *testing.T) {
	early := rpfile.TestCase{Name: "early", AsOf: "2026-01-01", Expect: "not_in_force",
		Given: engine.Inputs{"income": int64(50), "enrolled": true}}
	oldDoc := doc(100, []rpfile.TestCase{early, tc("kept", 50, "eligible"), tc("gone", 60, "eligible")})
	newDoc := doc(100, []rpfile.TestCase{early, tc("kept", 50, "eligible")})
	newDoc.Rulepack.Criteria = newDoc.Rulepack.Criteria[:1] // drop "enrolled" criterion
	report, err := diffDocuments(oldDoc, newDoc)
	if err != nil {
		t.Fatal(err)
	}
	joined := strings.Join(report.Lines, "\n")
	if strings.Contains(joined, "CRITERION [early]") {
		t.Errorf("not_in_force test should not list absent criteria:\n%s", joined)
	}
	if strings.Contains(joined, "CRITERION [gone]") {
		t.Errorf("removed test with unchanged outcome should not list details:\n%s", joined)
	}
	// "kept" stays in both versions and loses the enrolled criterion result.
	if !strings.Contains(joined, "CHANGED [kept]: eligible (outcome unchanged)") ||
		!strings.Contains(joined, "CRITERION [kept] enrolled: true -> absent") {
		t.Errorf("expected criterion removal for kept test:\n%s", joined)
	}
	if report.Changed != 1 {
		t.Errorf("changed=%d\n%s", report.Changed, joined)
	}
}

func TestStructuralMetadata(t *testing.T) {
	a, b := doc(1, nil), doc(1, nil)
	b.ReviewDue = "2027-01-01"
	b.Rulepack.Jurisdiction = "XX"
	b.Rulepack.Authority = "Office"
	b.Rulepack.Inputs[0].Ask = "Age?"
	b.Rulepack.Criteria[0].ReasonKey = "reason"
	b.Rulepack.Criteria[0].Description = "details"
	b.Sources = []rpfile.SourceMetadata{{ID: "notice", URL: "https://example.org"}}
	r, err := diffDocuments(a, b)
	if err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"REVIEW_DUE", "JURISDICTION", "AUTHORITY", "ask=", "reason_key=", "description=", "ADDED SOURCE notice"} {
		if !strings.Contains(strings.Join(r.Structural, "\n"), key) {
			t.Errorf("missing %s in %v", key, r.Structural)
		}
	}
}
