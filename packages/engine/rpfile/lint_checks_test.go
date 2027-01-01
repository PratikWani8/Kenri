package rpfile

import (
	"path/filepath"
	"strings"
	"testing"

	"github.com/SynthReaper/Kenri/packages/engine"
)

// lintFixture returns a valid non-draft document that lints clean, so each
// test can introduce exactly one defect.
func lintFixture() *Document {
	return &Document{
		Rulepack: engine.Rulepack{
			SchemaVersion: 1,
			ID:            "in.example.fixture",
			Version:       "0.1.0",
			Status:        "reviewed",
			Effective:     engine.EffectiveInterval{From: "2026-01-01"},
			Inputs:        []engine.InputSpec{{ID: "income", Type: "money"}, {ID: "age", Type: "int"}},
			Parameters: []engine.ParameterSpec{{
				ID:     "income_cap",
				Type:   "money",
				Values: []engine.ParameterValue{{From: "2026-01-01", To: "2026-06-30", Value: int64(1000)}, {From: "2026-07-01", Value: int64(1200)}},
				Source: "notif",
				Clause: "1",
			}},
			Derived: []engine.DerivedSpec{{ID: "adult", Expr: "age >= 18"}},
			Criteria: []engine.Criterion{
				{ID: "cap", Kind: "exclude", When: "income > income_cap", Source: "notif", Clause: "1"},
				{ID: "adult", Kind: "require", When: "adult", Source: "notif", Clause: "2"},
			},
		},
		ReviewDue: "2027-01-01",
		Sources:   []SourceMetadata{{ID: "notif", Retrieved: "2026-01-01"}},
		Tests:     []TestCase{{Name: "t", AsOf: "2026-02-01", Expect: "eligible"}},
	}
}

func hasErr(errs []string, substr string) bool {
	for _, e := range errs {
		if strings.Contains(e, substr) {
			return true
		}
	}
	return false
}

func TestLintFixtureIsClean(t *testing.T) {
	if errs := Lint(lintFixture()); len(errs) != 0 {
		t.Fatalf("fixture should lint clean, got %v", errs)
	}
}

func TestLintRunsCompile(t *testing.T) {
	cases := []struct {
		name   string
		mutate func(*Document)
		want   string
	}{
		{"criterion syntax error", func(d *Document) { d.Rulepack.Criteria[0].When = "income > (income_cap" }, "compile:"},
		{"derived syntax error", func(d *Document) { d.Rulepack.Derived[0].Expr = "age >=" }, "compile:"},
		{"duplicate derived id", func(d *Document) {
			d.Rulepack.Derived = append(d.Rulepack.Derived, engine.DerivedSpec{ID: "adult", Expr: "age >= 21"})
		}, "duplicate derived id"},
		{"derived cycle", func(d *Document) {
			d.Rulepack.Derived = []engine.DerivedSpec{{ID: "a", Expr: "b + 1"}, {ID: "b", Expr: "a + 1"}}
			d.Rulepack.Criteria[1].When = "a > 0"
		}, "derived cycle"},
		{"empty when on require", func(d *Document) { d.Rulepack.Criteria[1].When = "" }, "when is required"},
		{"empty when on exclude", func(d *Document) { d.Rulepack.Criteria[0].When = "   " }, "when is required"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			doc := lintFixture()
			tc.mutate(doc)
			errs := Lint(doc)
			if !hasErr(errs, tc.want) {
				t.Fatalf("expected error containing %q, got %v", tc.want, errs)
			}
		})
	}
}

func TestLintVerifyCriterionMayOmitWhen(t *testing.T) {
	doc := lintFixture()
	doc.Rulepack.Criteria = append(doc.Rulepack.Criteria, engine.Criterion{ID: "docs", Kind: "verify", TextKey: "v.docs", Source: "notif", Clause: "3"})
	if errs := Lint(doc); len(errs) != 0 {
		t.Fatalf("verify criteria need no when, got %v", errs)
	}
}

func TestIsISODate(t *testing.T) {
	valid := []string{"2026-01-01", "2024-02-29", "2000-02-29", "2026-12-31", "2026-04-30"}
	invalid := []string{"", "2026-02-29", "1900-02-29", "2026-02-30", "2026-13-01", "2026-00-10", "2026-04-31", "2026-01-00",
		"2026-1-01", "2026-01-1", "26-01-01", "2026/01/01", "2026-01-01T00:00:00Z", "2026-01-0a", "0000-01-01", " 2026-01-01"}
	for _, s := range valid {
		if !isISODate(s) {
			t.Errorf("%q should be valid", s)
		}
	}
	for _, s := range invalid {
		if isISODate(s) {
			t.Errorf("%q should be invalid", s)
		}
	}
}

func TestLintRejectsInvalidCalendarDates(t *testing.T) {
	bad := "2026-02-30"
	cases := []struct {
		name   string
		mutate func(*Document)
		want   string
	}{
		{"effective.from", func(d *Document) { d.Rulepack.Effective.From = bad }, "effective.from"},
		{"effective.to", func(d *Document) { s := "2026-04-31"; d.Rulepack.Effective.To = &s }, "effective.to"},
		{"review_due", func(d *Document) { d.ReviewDue = bad }, "review_due"},
		{"review_by", func(d *Document) { d.ReviewBy = "2027-13-01" }, "review_by"},
		{"source retrieved", func(d *Document) { d.Sources[0].Retrieved = "2026-1-01" }, "retrieved"},
		{"parameter from", func(d *Document) { d.Rulepack.Parameters[0].Values[0].From = bad }, "parameter \"income_cap\" value 1 from"},
		{"parameter to", func(d *Document) { d.Rulepack.Parameters[0].Values[0].To = "2026-06-31" }, "parameter \"income_cap\" value 1 to"},
		{"test as_of", func(d *Document) { d.Tests[0].AsOf = "2025-02-29" }, "as_of"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			doc := lintFixture()
			tc.mutate(doc)
			errs := Lint(doc)
			if !hasErr(errs, tc.want) || !hasErr(errs, "not a valid ISO calendar date") {
				t.Fatalf("expected invalid-date error for %s, got %v", tc.want, errs)
			}
		})
	}
}

func TestLintEffectiveOrderingUsesValidDates(t *testing.T) {
	doc := lintFixture()
	to := "2025-12-31"
	doc.Rulepack.Effective.To = &to
	if errs := Lint(doc); !hasErr(errs, "effective.to precedes effective.from") {
		t.Fatalf("expected ordering error, got %v", errs)
	}
	doc = lintFixture()
	same := "2026-01-01"
	doc.Rulepack.Effective.To = &same
	if errs := Lint(doc); len(errs) != 0 {
		t.Fatalf("single-day effective interval is valid, got %v", errs)
	}
	doc = lintFixture()
	leap := "2024-02-29"
	doc.Rulepack.Effective.To = &leap
	if errs := Lint(doc); !hasErr(errs, "effective.to precedes") {
		t.Fatalf("expected ordering error for leap day before from, got %v", errs)
	}
}

func TestLintParameterIntervalOverlaps(t *testing.T) {
	cases := []struct {
		name    string
		values  []engine.ParameterValue
		overlap bool
	}{
		{"adjacent inclusive windows", []engine.ParameterValue{{From: "2026-01-01", To: "2026-06-30"}, {From: "2026-07-01"}}, false},
		{"shared boundary day", []engine.ParameterValue{{From: "2026-01-01", To: "2026-07-01"}, {From: "2026-07-01"}}, true},
		{"contained window", []engine.ParameterValue{{From: "2026-01-01"}, {From: "2026-03-01", To: "2026-03-31"}}, true},
		{"identical windows", []engine.ParameterValue{{From: "2026-01-01", To: "2026-03-01"}, {From: "2026-01-01", To: "2026-03-01"}}, true},
		{"unsorted adjacent", []engine.ParameterValue{{From: "2026-07-01"}, {From: "2026-01-01", To: "2026-06-30"}}, false},
		{"unsorted overlap", []engine.ParameterValue{{From: "2026-05-01", To: "2026-08-01"}, {From: "2026-01-01", To: "2026-06-30"}}, true},
		{"single value", []engine.ParameterValue{{From: "2026-01-01"}}, false},
		{"open window before later window", []engine.ParameterValue{{From: "2026-01-01"}, {From: "2027-01-01", To: "2027-06-30"}}, true},
		{"invalid dates are not double-reported as overlaps", []engine.ParameterValue{{From: "2026-02-30"}, {From: "2026-03-01"}}, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			doc := lintFixture()
			doc.Rulepack.Parameters[0].Values = tc.values
			errs := Lint(doc)
			if got := hasErr(errs, "overlapping intervals"); got != tc.overlap {
				t.Fatalf("overlap=%v, want %v; errors: %v", got, tc.overlap, errs)
			}
		})
	}
}

func TestLintParameterIntervalOrderingRequiresValidDates(t *testing.T) {
	for _, tc := range []struct {
		name string
		from string
		to   string
		want string
	}{
		{name: "invalid from", from: "2026-02-30", to: "2026-01-01", want: `from "2026-02-30"`},
		{name: "invalid to", from: "2026-03-01", to: "2026-02-30", want: `to "2026-02-30"`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			doc := lintFixture()
			doc.Rulepack.Parameters[0].Values[0] = engine.ParameterValue{From: tc.from, To: tc.to}
			errs := Lint(doc)
			if !hasErr(errs, tc.want+" is not a valid ISO calendar date") {
				t.Fatalf("expected invalid date error, got %v", errs)
			}
			if hasErr(errs, "precedes from") {
				t.Fatalf("invalid dates must not produce an ordering error, got %v", errs)
			}
		})
	}
}

func TestLintOverlapReportedPerParameterOnly(t *testing.T) {
	doc := lintFixture()
	doc.Rulepack.Parameters = append(doc.Rulepack.Parameters, engine.ParameterSpec{
		ID: "other", Values: []engine.ParameterValue{{From: "2026-02-01", To: "2026-03-01"}}, Source: "notif", Clause: "2",
	})
	doc.Rulepack.Criteria[0].When = "income > income_cap or other > 0"
	if errs := Lint(doc); len(errs) != 0 {
		t.Fatalf("intervals of different parameters must not be compared, got %v", errs)
	}
}

func TestLintSourceReferences(t *testing.T) {
	t.Run("unknown criterion source", func(t *testing.T) {
		doc := lintFixture()
		doc.Rulepack.Criteria[0].Source = "missing"
		if errs := Lint(doc); !hasErr(errs, "criterion \"cap\" references unknown source \"missing\"") {
			t.Fatalf("got %v", errs)
		}
	})
	t.Run("unknown parameter source", func(t *testing.T) {
		doc := lintFixture()
		doc.Rulepack.Parameters[0].Source = "missing"
		if errs := Lint(doc); !hasErr(errs, "parameter \"income_cap\" references unknown source \"missing\"") {
			t.Fatalf("got %v", errs)
		}
	})
	t.Run("draft skips source resolution", func(t *testing.T) {
		doc := lintFixture()
		doc.Rulepack.Status = "draft"
		doc.Rulepack.Criteria[0].Source = "missing"
		doc.Rulepack.Parameters[0].Source = "missing"
		if errs := Lint(doc); len(errs) != 0 {
			t.Fatalf("draft rulepacks may cite undeclared sources, got %v", errs)
		}
	})
	t.Run("empty parameter source is not unknown", func(t *testing.T) {
		doc := lintFixture()
		doc.Rulepack.Parameters[0].Source = ""
		if errs := Lint(doc); hasErr(errs, "unknown source") {
			t.Fatalf("got %v", errs)
		}
	})
	t.Run("no sources declared", func(t *testing.T) {
		doc := lintFixture()
		doc.Sources = nil
		if errs := Lint(doc); !hasErr(errs, "unknown source") {
			t.Fatalf("got %v", errs)
		}
	})
}

func TestLintNonDraftParameterCitations(t *testing.T) {
	for _, tc := range []struct {
		name   string
		source string
		clause string
	}{
		{name: "missing source", source: "", clause: "1"},
		{name: "missing clause", source: "notif", clause: ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			doc := lintFixture()
			doc.Rulepack.Parameters[0].Source = tc.source
			doc.Rulepack.Parameters[0].Clause = tc.clause
			errs := Lint(doc)
			if !hasErr(errs, `non-draft parameter "income_cap" missing source/clause`) {
				t.Fatalf("expected missing parameter citation error, got %v", errs)
			}
		})
	}

	t.Run("draft may omit citations", func(t *testing.T) {
		doc := lintFixture()
		doc.Rulepack.Status = "draft"
		doc.Rulepack.Parameters[0].Source = ""
		doc.Rulepack.Parameters[0].Clause = ""
		if errs := Lint(doc); len(errs) != 0 {
			t.Fatalf("draft parameters may omit citations, got %v", errs)
		}
	})
}

func TestLintRejectsCrossNamespaceIDCollisions(t *testing.T) {
	for _, tc := range []struct {
		name      string
		namespace string
		id        string
	}{
		{name: "input and parameter", namespace: "parameter", id: "income"},
		{name: "input and derived", namespace: "derived", id: "income"},
		{name: "parameter and derived", namespace: "derived", id: "income_cap"},
		{name: "reserved and input", namespace: "input", id: "as_of"},
		{name: "reserved and parameter", namespace: "parameter", id: "as_of"},
		{name: "reserved and derived", namespace: "derived", id: "as_of"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			doc := lintFixture()
			switch tc.namespace {
			case "input":
				doc.Rulepack.Inputs = append(doc.Rulepack.Inputs, engine.InputSpec{ID: tc.id, Type: "int"})
			case "parameter":
				doc.Rulepack.Parameters = append(doc.Rulepack.Parameters, engine.ParameterSpec{
					ID: tc.id, Type: "int", Values: []engine.ParameterValue{{From: "2026-01-01", Value: int64(1)}},
					Source: "notif", Clause: "1",
				})
			case "derived":
				doc.Rulepack.Derived = append(doc.Rulepack.Derived, engine.DerivedSpec{ID: tc.id, Expr: "1"})
			}
			errs := Lint(doc)
			if !hasErr(errs, `id "`+tc.id+`" collides across`) {
				t.Fatalf("expected cross-namespace collision for %q, got %v", tc.id, errs)
			}
		})
	}
}

func TestLintInputAndParameterTypes(t *testing.T) {
	validTypes := []string{"bool", "int", "decimal", "money", "date", "enum", "string", "list<person>"}
	for _, typ := range validTypes {
		t.Run("valid input "+typ, func(t *testing.T) {
			doc := lintFixture()
			doc.Rulepack.Inputs[0].Type = typ
			if errs := Lint(doc); hasErr(errs, "invalid type") {
				t.Fatalf("expected valid input type %q, got %v", typ, errs)
			}
		})
		t.Run("valid parameter "+typ, func(t *testing.T) {
			doc := lintFixture()
			doc.Rulepack.Parameters[0].Type = typ
			if errs := Lint(doc); hasErr(errs, "invalid type") {
				t.Fatalf("expected valid parameter type %q, got %v", typ, errs)
			}
		})
	}

	t.Run("invalid input type", func(t *testing.T) {
		doc := lintFixture()
		doc.Rulepack.Inputs[0].Type = "monye"
		errs := Lint(doc)
		if !hasErr(errs, `input "income" has invalid type "monye"`) {
			t.Fatalf("expected invalid input type error, got %v", errs)
		}
	})

	t.Run("invalid parameter type", func(t *testing.T) {
		doc := lintFixture()
		doc.Rulepack.Parameters[0].Type = "monye"
		errs := Lint(doc)
		if !hasErr(errs, `parameter "income_cap" has invalid type "monye"`) {
			t.Fatalf("expected invalid parameter type error, got %v", errs)
		}
	})

	t.Run("duplicate parameter id", func(t *testing.T) {
		doc := lintFixture()
		doc.Rulepack.Parameters = append(doc.Rulepack.Parameters, engine.ParameterSpec{
			ID:     "income_cap",
			Type:   "money",
			Source: "notif",
		})
		errs := Lint(doc)
		if !hasErr(errs, `duplicate parameter id "income_cap"`) {
			t.Fatalf("expected duplicate parameter id error, got %v", errs)
		}
	})

	t.Run("forward derived reference is allowed", func(t *testing.T) {
		doc := lintFixture()
		doc.Rulepack.Derived = []engine.DerivedSpec{
			{ID: "eligible_age", Expr: "adult and age >= 18"},
			{ID: "adult", Expr: "age >= 18"},
		}
		doc.Rulepack.Criteria[1].When = "eligible_age"
		if errs := Lint(doc); len(errs) != 0 {
			t.Fatalf("expected forward derived reference to lint clean, got %v", errs)
		}
	})

	t.Run("derived sharing name with builtin function call is allowed", func(t *testing.T) {
		doc := lintFixture()
		doc.Rulepack.Derived = []engine.DerivedSpec{
			{ID: "max", Expr: "max(age, 18)"},
		}
		doc.Rulepack.Criteria[1].When = "max >= 18"
		if errs := Lint(doc); len(errs) != 0 {
			t.Fatalf("expected derived calling builtin max() to lint clean, got %v", errs)
		}
	})

	t.Run("undeclared identifier in derived is rejected", func(t *testing.T) {
		doc := lintFixture()
		doc.Rulepack.Derived = []engine.DerivedSpec{
			{ID: "adult", Expr: "unknown_var >= 18"},
		}
		errs := Lint(doc)
		if !hasErr(errs, `derived "adult" references unknown identifier "unknown_var"`) {
			t.Fatalf("expected unknown identifier error, got %v", errs)
		}
	})
}

func TestLintAllShippedRulepacksStayClean(t *testing.T) {
	files, err := FindRulepacks(filepath.Join("..", "..", "..", "rulepacks"))
	if err != nil {
		t.Fatal(err)
	}
	if len(files) == 0 {
		t.Fatal("no rulepacks found")
	}
	for _, f := range files {
		doc, err := Load(f)
		if err != nil {
			t.Errorf("%s: %v", f, err)
			continue
		}
		if errs := Lint(doc); len(errs) != 0 {
			t.Errorf("%s: %v", f, errs)
		}
	}
}
