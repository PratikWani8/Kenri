package rpfile

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/SynthReaper/Kenri/packages/engine"
)

func TestIssue203NestedHouseholdAndMetadata(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "household.yaml")
	data := `
schema_version: 1
id: test.household
version: 0.1.0
status: draft
effective:
  from: 2026-01-01
inputs:
  - id: income
    type: money
    currency: INR
    pii: high
parameters:
  - id: cap
    type: money
    currency: INR
    values:
      - from: 2026-01-01
        value: 100000
criteria:
  - id: c1
    kind: require
    when: income <= cap
tests:
  - name: nested_household
    as_of: 2026-06-01
    given:
      income: 50000
      household:
        members:
          - name: Alice
            age: 30
            income: 50000
          - name: Bob
            age: 25
            income: 35000
        address:
          city: Pune
          country: India
    expect: eligible
`
	if err := os.WriteFile(path, []byte(data), 0600); err != nil {
		t.Fatal(err)
	}
	doc, err := Load(path)
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if doc.Rulepack.Inputs[0].PII != "high" {
		t.Errorf("InputSpec.PII = %q, want %q", doc.Rulepack.Inputs[0].PII, "high")
	}
	if doc.Rulepack.Parameters[0].Currency != "INR" {
		t.Errorf("ParameterSpec.Currency = %q, want %q", doc.Rulepack.Parameters[0].Currency, "INR")
	}

	hh, ok := doc.Tests[0].Given["household"].(map[string]any)
	if !ok {
		t.Fatalf("given.household = %T (%#v), want map[string]any", doc.Tests[0].Given["household"], doc.Tests[0].Given["household"])
	}
	addr, ok := hh["address"].(map[string]any)
	if !ok || addr["city"] != "Pune" || addr["country"] != "India" {
		t.Fatalf("unexpected household.address: %#v", hh["address"])
	}
	members, ok := hh["members"].([]any)
	if !ok || len(members) != 2 {
		t.Fatalf("unexpected household.members: %#v", hh["members"])
	}
	alice, ok := members[0].(map[string]any)
	if !ok || alice["name"] != "Alice" || alice["age"] != int64(30) || alice["income"] != int64(50000) {
		t.Fatalf("unexpected member[0]: %#v", members[0])
	}
	bob, ok := members[1].(map[string]any)
	if !ok || bob["name"] != "Bob" || bob["age"] != int64(25) || bob["income"] != int64(35000) {
		t.Fatalf("unexpected member[1]: %#v", members[1])
	}
}

func TestIssue203LintChecks(t *testing.T) {
	baseDoc := func() *Document {
		return &Document{
			Rulepack: engine.Rulepack{
				SchemaVersion: 1,
				ID:            "test.lint",
				Version:       "0.1.0",
				Status:        "draft",
				Effective:     engine.EffectiveInterval{From: "2026-01-01"},
				Inputs:        []engine.InputSpec{{ID: "income", Type: "money"}},
				Parameters:    []engine.ParameterSpec{{ID: "cap", Type: "money"}},
				Criteria:      []engine.Criterion{{ID: "c1", Kind: "require", When: "income <= cap"}},
			},
			Tests: []TestCase{{Name: "t1", AsOf: "2026-06-01", Given: engine.Inputs{"income": 100}}},
		}
	}

	t.Run("valid_derived_and_criteria_kinds", func(t *testing.T) {
		doc := baseDoc()
		doc.Rulepack.Derived = []engine.DerivedSpec{
			{ID: "net_income", Expr: "income - 10"},
			{ID: "double_net", Expr: "net_income * 2"},
		}
		doc.Rulepack.Criteria = []engine.Criterion{
			{ID: "c1", Kind: "require", When: "double_net <= cap"},
			{ID: "c2", Kind: "exclude", When: "income > cap"},
			{ID: "c3", Kind: "verify"},
		}
		if errs := Lint(doc); len(errs) != 0 {
			t.Fatalf("unexpected lint errors: %v", errs)
		}
	})

	t.Run("direct_self_recursion_rejected", func(t *testing.T) {
		doc := baseDoc()
		doc.Rulepack.Derived = []engine.DerivedSpec{{ID: "self", Expr: "self + 1"}}
		errs := Lint(doc)
		if !containsError(errs, `derived "self" references unknown identifier "self"`) {
			t.Fatalf("expected self-recursion error, got: %v", errs)
		}
	})

	t.Run("undeclared_identifier_rejected", func(t *testing.T) {
		doc := baseDoc()
		doc.Rulepack.Criteria = []engine.Criterion{{ID: "c1", Kind: "require", When: "missing_field == 1"}}
		errs := Lint(doc)
		if !containsError(errs, `criterion "c1" references unknown identifier "missing_field"`) {
			t.Fatalf("expected undeclared identifier error, got: %v", errs)
		}
	})

	t.Run("invalid_expression_syntax_rejected", func(t *testing.T) {
		doc := baseDoc()
		doc.Rulepack.Criteria = []engine.Criterion{{ID: "c1", Kind: "require", When: "income <="}}
		errs := Lint(doc)
		if !containsError(errs, "compile:") {
			t.Fatalf("expected compile error for invalid syntax, got: %v", errs)
		}
	})

	t.Run("invalid_criterion_kind_rejected", func(t *testing.T) {
		doc := baseDoc()
		doc.Rulepack.Criteria = []engine.Criterion{{ID: "c1", Kind: "maybe", When: "income <= cap"}}
		errs := Lint(doc)
		if !containsError(errs, `invalid kind "maybe"`) {
			t.Fatalf("expected invalid kind error, got: %v", errs)
		}
	})
}

func TestIssue203ExtractIdentifiersDotted(t *testing.T) {
	got := extractIdentifiers("household.income <= applicant.age and sum(household.members, 'income') > cap")
	want := []string{"household.income", "applicant.age", "and", "sum", "household.members", "cap"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("extractIdentifiers = %v, want %v", got, want)
	}
}

func TestIssue203YAMLEdgeCases(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "edges.yaml")
	data := `
schema_version: 1
id: test.edges
version: 0.1.0
status: draft
effective:
  from: 2026-01-01
inputs:
  - id: ok
    type: bool
criteria:
  - id: c1
    kind: require
    when: ok == true
tests:
  - name: edge_cases
    as_of: 2026-06-01
    given:
      ok: true
      same_indent_members:
      - income: 10
      - income: 20
      links:
        - "https://example.org"
        - https://example.com
      empty_first:
        - nickname:
          age: 30
      matrix:
        - - 1
          - 2
        - - 3
          - 4
    expect: eligible
`
	if err := os.WriteFile(path, []byte(data), 0600); err != nil {
		t.Fatal(err)
	}
	doc, err := Load(path)
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	g := doc.Tests[0].Given

	sameIndent, ok := g["same_indent_members"].([]any)
	if !ok || len(sameIndent) != 2 {
		t.Fatalf("same_indent_members = %#v, want 2-element list", g["same_indent_members"])
	}
	links, ok := g["links"].([]any)
	if !ok || len(links) != 2 || links[0] != "https://example.org" || links[1] != "https://example.com" {
		t.Fatalf("links = %#v, want 2 URL strings", g["links"])
	}
	emptyFirst, ok := g["empty_first"].([]any)
	if !ok || len(emptyFirst) != 1 {
		t.Fatalf("empty_first = %#v, want 1-element list", g["empty_first"])
	}
	item, ok := emptyFirst[0].(map[string]any)
	if !ok || item["nickname"] != nil || item["age"] != int64(30) {
		t.Fatalf("empty_first[0] = %#v, want {nickname: nil, age: 30}", emptyFirst[0])
	}
	matrix, ok := g["matrix"].([]any)
	wantMatrix := []any{[]any{int64(1), int64(2)}, []any{int64(3), int64(4)}}
	if !ok || !reflect.DeepEqual(matrix, wantMatrix) {
		t.Fatalf("matrix = %#v, want %#v", g["matrix"], wantMatrix)
	}
}

func containsError(errs []string, substr string) bool {
	for _, e := range errs {
		if strings.Contains(e, substr) {
			return true
		}
	}
	return false
}
