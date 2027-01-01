package engine

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func TestHouseholdAggregatesAndK3(t *testing.T) {
	rp := &Rulepack{
		SchemaVersion: 1,
		ID:            "in.example.household-grant",
		Version:       "0.1.0",
		Status:        "draft",
		Jurisdiction:  "IN",
		Authority:     "Example Welfare Board",
		Effective:     EffectiveInterval{From: "2026-01-01"},
		Inputs: []InputSpec{
			{ID: "members", Type: "list<person>"},
		},
		Criteria: []Criterion{
			{ID: "min-members", Kind: "require", When: "count(members) >= 2", Source: "notif", Clause: "2(a)"},
			{ID: "income-sum", Kind: "exclude", When: `sum(members, "income") > 500000`, Source: "notif", Clause: "2(b)"},
			{ID: "has-senior", Kind: "require", When: `any(members, "is_senior")`, Source: "notif", Clause: "2(c)"},
			{ID: "all-resident", Kind: "require", When: `all(members, "resident")`, Source: "notif", Clause: "2(d)"},
		},
	}

	// 1. Eligible household
	d1, err := Evaluate(rp, Inputs{
		"members": []map[string]any{
			{"income": 200000, "is_senior": true, "resident": true},
			{"income": 250000, "is_senior": false, "resident": true},
		},
	}, "2026-06-01", Options{})
	if err != nil || d1.Outcome != OutcomeEligible {
		t.Fatalf("expected eligible, got %s (err=%v)", d1.Outcome, err)
	}

	// 2. K3 short-circuit: any(is_senior) is True even when second member is missing is_senior;
	// all(resident) is False even when first member is missing resident.
	d2, err := Evaluate(rp, Inputs{
		"members": []map[string]any{
			{"income": 100000, "is_senior": true},
			{"income": 100000, "resident": false},
		},
	}, "2026-06-01", Options{})
	if err != nil || d2.Outcome != OutcomeIneligible {
		t.Fatalf("expected ineligible via K3 all(resident)=false, got %s (err=%v)", d2.Outcome, err)
	}
}

func TestCountTypedSlices(t *testing.T) {
	rp := &Rulepack{
		SchemaVersion: 1,
		ID:            "in.example.count",
		Version:       "0.1.0",
		Status:        "draft",
		Jurisdiction:  "IN",
		Authority:     "Example Welfare Board",
		Effective:     EffectiveInterval{From: "2026-01-01"},
		Inputs:        []InputSpec{{ID: "items", Type: "list"}},
		Criteria: []Criterion{
			{ID: "two-items", Kind: "require", When: "count(items) == 2", Source: "notif", Clause: "1(a)"},
		},
	}

	tests := []struct {
		name        string
		items       any
		includeItem bool
		wantOutcome Outcome
	}{
		{name: "strings", items: []string{"a", "b"}, includeItem: true, wantOutcome: OutcomeEligible},
		{name: "ints", items: []int{1, 2}, includeItem: true, wantOutcome: OutcomeEligible},
		{name: "bools", items: []bool{true, false}, includeItem: true, wantOutcome: OutcomeEligible},
		{name: "floats", items: []float64{1.5, 2.5}, includeItem: true, wantOutcome: OutcomeEligible},
		{name: "array", items: [2]int{1, 2}, includeItem: true, wantOutcome: OutcomeEligible},
		{name: "empty-array", items: [0]int{}, includeItem: true, wantOutcome: OutcomeIneligible},
		{name: "missing-input", wantOutcome: OutcomeNeedsInfo},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			inputs := Inputs{}
			if tt.includeItem {
				inputs["items"] = tt.items
			}
			dec, err := Evaluate(rp, inputs, "2026-06-01", Options{})
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if dec.Outcome != tt.wantOutcome {
				t.Fatalf("expected %s, got %s", tt.wantOutcome, dec.Outcome)
			}
			if tt.name == "missing-input" && (len(dec.MissingInputs) != 1 || dec.MissingInputs[0] != "items") {
				t.Fatalf("expected missing input [items], got %v", dec.MissingInputs)
			}
		})
	}
}

func TestCountRejectsNonList(t *testing.T) {
	_, err := evalExprForTest(t, "count(value)", map[string]any{"value": 1})
	if err == nil || !strings.Contains(err.Error(), "count expects a list") {
		t.Fatalf("expected list validation error, got %v", err)
	}
}

func TestAggregateMissingFieldDerivedCollision(t *testing.T) {
	tests := []struct {
		name string
		when string
	}{
		{name: "sum", when: `sum(members, "income") >= 0`},
		{name: "any", when: `any(members, "income")`},
		{name: "all", when: `all(members, "income")`},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			rp := &Rulepack{
				SchemaVersion: 1,
				ID:            "in.example.aggregate-derived-collision",
				Version:       "0.1.0",
				Status:        "draft",
				Jurisdiction:  "IN",
				Authority:     "Example Welfare Board",
				Effective:     EffectiveInterval{From: "2026-01-01"},
				Inputs:        []InputSpec{{ID: "members", Type: "list<person>"}},
				Derived:       []DerivedSpec{{ID: "income", Expr: "1"}},
				Criteria: []Criterion{
					{ID: "aggregate", Kind: "require", When: tt.when, Source: "notif", Clause: "1(a)"},
				},
			}
			dec, err := Evaluate(rp, Inputs{
				"members": []map[string]any{{"other": true}},
			}, "2026-06-01", Options{})
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if dec.Outcome != OutcomeNeedsInfo {
				t.Fatalf("expected needs_info, got %s", dec.Outcome)
			}
			if len(dec.MissingInputs) == 0 {
				t.Fatal("expected missing input provenance for derived field collision")
			}
		})
	}
}

func TestAggregateMissingAsOfFieldAttribution(t *testing.T) {
	rp := &Rulepack{
		SchemaVersion: 1,
		ID:            "in.example.aggregate-as-of",
		Version:       "0.1.0",
		Status:        "draft",
		Jurisdiction:  "IN",
		Authority:     "Example Welfare Board",
		Effective:     EffectiveInterval{From: "2026-01-01"},
		Inputs:        []InputSpec{{ID: "members", Type: "list<person>"}},
		Criteria: []Criterion{
			{ID: "aggregate", Kind: "require", When: `any(members, "as_of")`, Source: "notif", Clause: "1(a)"},
		},
	}
	dec, err := Evaluate(rp, Inputs{
		"members": []map[string]any{{}},
	}, "2026-06-01", Options{})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if dec.Outcome != OutcomeNeedsInfo {
		t.Fatalf("expected needs_info, got %s", dec.Outcome)
	}
	if len(dec.MissingInputs) == 0 {
		t.Fatal("expected non-empty MissingInputs")
	}
}

func TestIsSetNilAndDerived(t *testing.T) {
	rp := &Rulepack{
		SchemaVersion: 1,
		ID:            "in.example.is-set",
		Version:       "0.1.0",
		Status:        "draft",
		Jurisdiction:  "IN",
		Authority:     "Example Welfare Board",
		Effective:     EffectiveInterval{From: "2026-01-01"},
		Inputs:        []InputSpec{{ID: "value", Type: "string"}},
		Derived:       []DerivedSpec{{ID: "derived_value", Expr: "value"}},
		Criteria: []Criterion{
			{ID: "value-set", Kind: "require", When: "is_set(derived_value)", Source: "notif", Clause: "1(a)"},
		},
	}

	dec, err := Evaluate(rp, Inputs{"value": "set"}, "2026-06-01", Options{})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if dec.Outcome != OutcomeEligible {
		t.Fatalf("expected derived identifier to be set, got %s", dec.Outcome)
	}

	dec, err = Evaluate(rp, Inputs{"value": nil}, "2026-06-01", Options{})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if dec.Outcome != OutcomeIneligible {
		t.Fatalf("expected nil to be unset, got %s", dec.Outcome)
	}
}

func TestAggregateMissingFieldAttribution(t *testing.T) {
	tests := []struct {
		name  string
		when  string
		field string
	}{
		{name: "sum", when: `sum(members, "income") >= 0`, field: "members.income"},
		{name: "any", when: `any(members, "flag")`, field: "members.flag"},
		{name: "all", when: `all(members, "flag")`, field: "members.flag"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			rp := &Rulepack{
				SchemaVersion: 1,
				ID:            "in.example.aggregate-missing",
				Version:       "0.1.0",
				Status:        "draft",
				Jurisdiction:  "IN",
				Authority:     "Example Welfare Board",
				Effective:     EffectiveInterval{From: "2026-01-01"},
				Inputs:        []InputSpec{{ID: "members", Type: "list<person>"}},
				Criteria: []Criterion{
					{ID: "aggregate", Kind: "require", When: tt.when, Source: "notif", Clause: "1(a)"},
				},
			}
			dec, err := Evaluate(rp, Inputs{
				"members": []map[string]any{{"other": true}},
			}, "2026-06-01", Options{})
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if dec.Outcome != OutcomeNeedsInfo {
				t.Fatalf("expected needs_info, got %s", dec.Outcome)
			}
			if len(dec.MissingInputs) != 1 || dec.MissingInputs[0] != tt.field {
				t.Fatalf("expected missing field %q, got %v", tt.field, dec.MissingInputs)
			}
		})
	}
}

func TestAggregatePartialMembersMissingFieldAttribution(t *testing.T) {
	tests := []struct {
		name    string
		when    string
		members []map[string]any
		want    string
	}{
		{
			name: "sum partial income",
			when: `sum(members, "income") <= 500000`,
			members: []map[string]any{
				{"income": 150000},
				{"is_senior": true},
			},
			want: "members.income",
		},
		{
			name: "any partial flag",
			when: `any(members, "is_senior")`,
			members: []map[string]any{
				{"is_senior": false},
				{"income": 100000},
			},
			want: "members.is_senior",
		},
		{
			name: "all partial flag",
			when: `all(members, "resident")`,
			members: []map[string]any{
				{"resident": true},
				{"income": 100000},
			},
			want: "members.resident",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			rp := &Rulepack{
				SchemaVersion: 1,
				ID:            "in.example.aggregate-partial-missing",
				Version:       "0.1.0",
				Status:        "draft",
				Jurisdiction:  "IN",
				Authority:     "Example Welfare Board",
				Effective:     EffectiveInterval{From: "2026-01-01"},
				Inputs:        []InputSpec{{ID: "members", Type: "list<person>"}},
				Criteria: []Criterion{
					{ID: "aggregate", Kind: "require", When: tt.when, Source: "notif", Clause: "1(a)"},
				},
			}
			dec, err := Evaluate(rp, Inputs{"members": tt.members}, "2026-06-01", Options{})
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if dec.Outcome != OutcomeNeedsInfo {
				t.Fatalf("expected needs_info, got %s", dec.Outcome)
			}
			if len(dec.MissingInputs) != 1 || dec.MissingInputs[0] != tt.want {
				t.Fatalf("expected missing_inputs [%q], got %v", tt.want, dec.MissingInputs)
			}
		})
	}
}

func TestAggregateMissingFieldQualifiedDerivedCollision(t *testing.T) {
	rp := &Rulepack{
		SchemaVersion: 1,
		ID:            "in.example.aggregate-qualified-derived-collision",
		Version:       "0.1.0",
		Status:        "draft",
		Jurisdiction:  "IN",
		Authority:     "Example Welfare Board",
		Effective:     EffectiveInterval{From: "2026-01-01"},
		Inputs:        []InputSpec{{ID: "members", Type: "list<person>"}},
		Derived:       []DerivedSpec{{ID: "members.income", Expr: "1"}},
		Criteria: []Criterion{
			{ID: "aggregate", Kind: "require", When: `sum(members, "income") >= 0`, Source: "notif", Clause: "1(a)"},
		},
	}
	dec, err := Evaluate(rp, Inputs{
		"members": []map[string]any{{}},
	}, "2026-06-01", Options{})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if dec.Outcome != OutcomeNeedsInfo {
		t.Fatalf("expected needs_info, got %s", dec.Outcome)
	}
	if len(dec.MissingInputs) != 1 || dec.MissingInputs[0] != "members" {
		t.Fatalf("expected missing_inputs [\"members\"], got %v", dec.MissingInputs)
	}
}

func TestAggregateDerivedListAliasWithInputSelector(t *testing.T) {
	tests := []struct {
		name string
		when string
	}{
		{name: "sum", when: `sum(group, selector) >= 0`},
		{name: "any", when: `any(group, selector)`},
		{name: "all", when: `all(group, selector)`},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			rp := &Rulepack{
				SchemaVersion: 1,
				ID:            "in.example.aggregate-derived-alias-selector",
				Version:       "0.1.0",
				Status:        "draft",
				Jurisdiction:  "IN",
				Authority:     "Example Welfare Board",
				Effective:     EffectiveInterval{From: "2026-01-01"},
				Inputs: []InputSpec{
					{ID: "members", Type: "list<person>"},
					{ID: "selector", Type: "string"},
				},
				Derived: []DerivedSpec{{ID: "group", Expr: "members"}},
				Criteria: []Criterion{
					{ID: "aggregate", Kind: "require", When: tt.when, Source: "notif", Clause: "1(a)"},
				},
			}
			dec, err := Evaluate(rp, Inputs{
				"members":  []map[string]any{{}},
				"selector": "income",
			}, "2026-06-01", Options{})
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if dec.Outcome != OutcomeNeedsInfo {
				t.Fatalf("expected needs_info, got %s", dec.Outcome)
			}
			if len(dec.MissingInputs) != 1 || dec.MissingInputs[0] != "members.income" {
				t.Fatalf("expected missing_inputs [\"members.income\"], got %v", dec.MissingInputs)
			}
		})
	}
}

func sumHoursRulepack(when string) *Rulepack {
	return &Rulepack{
		SchemaVersion: 1,
		ID:            "in.example.sum-hours",
		Version:       "0.1.0",
		Status:        "draft",
		Jurisdiction:  "IN",
		Authority:     "Example Welfare Board",
		Effective:     EffectiveInterval{From: "2026-01-01"},
		Inputs:        []InputSpec{{ID: "members", Type: "list<person>"}},
		Criteria: []Criterion{
			{ID: "hours", Kind: "require", When: when, Source: "notif", Clause: "1(a)"},
		},
	}
}

func TestSumFractionalMembers(t *testing.T) {
	tests := []struct {
		name  string
		hours []any
		want  string
	}{
		{name: "json number", hours: []any{json.Number("1.5")}, want: "1.5"},
		{name: "float64", hours: []any{float64(1.5)}, want: "1.5"},
		{name: "decimal", hours: []any{Decimal{Scaled: 15, Scale: 1}}, want: "1.5"},
		{name: "whole then fractional", hours: []any{2, json.Number("1.5")}, want: "3.5"},
		{name: "fractional then whole", hours: []any{json.Number("1.5"), 2}, want: "3.5"},
		{name: "exact float sum", hours: []any{float64(0.1), float64(0.2)}, want: "0.3"},
		{name: "whole numbers", hours: []any{2, json.Number("3"), float64(4)}, want: "9"},
		{name: "positive exponent", hours: []any{json.Number("1.5e1")}, want: "15"},
		{name: "negative exponent", hours: []any{json.Number("15e-1")}, want: "1.5"},
		{name: "zero with extreme exponent", hours: []any{json.Number("0e9223372036854775807"), 2}, want: "2"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			members := make([]map[string]any, 0, len(tt.hours))
			for _, h := range tt.hours {
				members = append(members, map[string]any{"hours": h})
			}
			rp := sumHoursRulepack(`sum(members, "hours") == ` + tt.want)
			dec, err := Evaluate(rp, Inputs{"members": members}, "2026-06-01", Options{})
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if dec.Outcome != OutcomeEligible {
				t.Fatalf("expected sum to equal %s, got outcome %s", tt.want, dec.Outcome)
			}
		})
	}
}

func TestSumRejectsNonNumericMembers(t *testing.T) {
	tests := []struct {
		name  string
		hours any
	}{
		{name: "text", hours: "abc"},
		{name: "numeric text", hours: "1.5"},
		{name: "invalid json number", hours: json.Number("abc")},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			rp := sumHoursRulepack(`sum(members, "hours") >= 0`)
			_, err := Evaluate(rp, Inputs{
				"members": []map[string]any{{"hours": tt.hours}},
			}, "2026-06-01", Options{})
			if err == nil || !strings.Contains(err.Error(), "must be numeric") {
				t.Fatalf("expected must be numeric error, got %v", err)
			}
		})
	}
}

func TestSumRejectsExtremeExponents(t *testing.T) {
	tests := []struct {
		name  string
		hours json.Number
	}{
		{name: "min int64", hours: "1e-9223372036854775808"},
		{name: "max int64", hours: "1e9223372036854775807"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			rp := sumHoursRulepack(`sum(members, "hours") >= 0`)
			// Evaluate in a goroutine so a regression fails here instead of hanging.
			done := make(chan error, 1)
			go func() {
				_, err := Evaluate(rp, Inputs{
					"members": []map[string]any{{"hours": tt.hours}},
				}, "2026-06-01", Options{})
				done <- err
			}()
			select {
			case err := <-done:
				if err == nil || !strings.Contains(err.Error(), "must be numeric") {
					t.Fatalf("expected must be numeric error, got %v", err)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("evaluation timed out")
			}
		})
	}
}
