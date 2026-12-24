package engine

import (
	"bytes"
	"encoding/json"
	"math"
	"testing"
)

func TestToDecimalInputConversion(t *testing.T) {
	cases := []struct {
		name string
		in   any
		want string
		ok   bool
	}{
		{"int", 42, "42", true},
		{"int64", int64(42), "42", true},
		{"float64_frac", float64(3.5), "3.5", true},
		{"float64_quarter", float64(2.25), "2.25", true},
		{"json_number_frac", json.Number("3.5"), "3.5", true},
		{"json_number_high_precision", json.Number("0.123456789"), "0.123456789", true},
		{"neg_float64", float64(-3.5), "-3.5", true},
		{"neg_json_number", json.Number("-3.5"), "-3.5", true},
		{"zero_int", 0, "0", true},
		{"neg_zero_float64", math.Copysign(0, -1), "0", true},
		{"neg_zero_json_number", json.Number("-0.0"), "0", true},
		{"nan", math.NaN(), "", false},
		{"pos_inf", math.Inf(1), "", false},
		{"neg_inf", math.Inf(-1), "", false},
		{"invalid_json_number_alpha", json.Number("abc"), "", false},
		{"invalid_json_number_dots", json.Number("1.2.3"), "", false},
		{"invalid_json_number_nan", json.Number("NaN"), "", false},
		{"invalid_json_number_inf", json.Number("Inf"), "", false},
		{"invalid_json_number_empty", json.Number(""), "", false},
		{"invalid_json_number_trailing_dot", json.Number("1."), "", false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := toDecimal(tc.in)
			if ok != tc.ok {
				t.Fatalf("toDecimal(%T(%v)) ok = %v, want %v (got %+v)", tc.in, tc.in, ok, tc.ok, got)
			}
			if tc.ok && got.String() != tc.want {
				t.Fatalf("toDecimal(%T(%v)) = %q, want %q", tc.in, tc.in, got.String(), tc.want)
			}
		})
	}
}

func TestDecimalInputValidationRejectsInvalidValues(t *testing.T) {
	rp := &Rulepack{
		ID:        "test-decimal-validation",
		Version:   "1.0.0",
		Status:    "active",
		Effective: EffectiveInterval{From: "2020-01-01"},
		Inputs: []InputSpec{
			{ID: "rate", Type: "decimal"},
		},
		Criteria: []Criterion{
			{ID: "c1", Kind: "require", When: "rate > 0"},
		},
	}
	compiled, err := Compile(rp)
	if err != nil {
		t.Fatalf("Compile: %v", err)
	}

	invalid := []struct {
		name string
		val  any
	}{
		{"nan", math.NaN()},
		{"pos_inf", math.Inf(1)},
		{"neg_inf", math.Inf(-1)},
		{"invalid_json_number", json.Number("not-a-number")},
		{"json_number_nan", json.Number("NaN")},
		{"json_number_inf", json.Number("+Inf")},
	}

	for _, tc := range invalid {
		t.Run(tc.name, func(t *testing.T) {
			_, err := compiled.Evaluate(Inputs{"rate": tc.val}, "2026-01-01", Options{})
			if err == nil {
				t.Fatalf("expected validation error for %s (%v), got nil", tc.name, tc.val)
			}
		})
	}
}

func TestDecimalInputEvaluation(t *testing.T) {
	rp := &Rulepack{
		ID:        "test-decimal-eval",
		Version:   "1.0.0",
		Status:    "active",
		Effective: EffectiveInterval{From: "2020-01-01"},
		Inputs: []InputSpec{
			{ID: "a", Type: "decimal"},
			{ID: "b", Type: "decimal"},
		},
		Criteria: []Criterion{
			{ID: "cmp_gt", Kind: "require", When: "a > 3.0"},
			{ID: "add_eq", Kind: "require", When: "a + b == 5.75"},
			{ID: "mul_eq", Kind: "require", When: "a * 2 == 7"},
			{ID: "div_eq", Kind: "require", When: "a / 2 == 1.75"},
		},
	}
	compiled, err := Compile(rp)
	if err != nil {
		t.Fatalf("Compile: %v", err)
	}

	t.Run("json_float64", func(t *testing.T) {
		var in Inputs
		if err := json.Unmarshal([]byte(`{"a": 3.5, "b": 2.25}`), &in); err != nil {
			t.Fatalf("Unmarshal: %v", err)
		}
		dec, err := compiled.Evaluate(in, "2026-01-01", Options{})
		if err != nil {
			t.Fatalf("Evaluate: %v", err)
		}
		if dec.Outcome != OutcomeEligible {
			t.Fatalf("Outcome = %s, want %s (criteria: %+v)", dec.Outcome, OutcomeEligible, dec.Criteria)
		}
	})

	t.Run("json_number", func(t *testing.T) {
		dec := json.NewDecoder(bytes.NewBufferString(`{"a": 3.5, "b": 2.25}`))
		dec.UseNumber()
		var in Inputs
		if err := dec.Decode(&in); err != nil {
			t.Fatalf("Decode: %v", err)
		}
		res, err := compiled.Evaluate(in, "2026-01-01", Options{})
		if err != nil {
			t.Fatalf("Evaluate: %v", err)
		}
		if res.Outcome != OutcomeEligible {
			t.Fatalf("Outcome = %s, want %s (criteria: %+v)", res.Outcome, OutcomeEligible, res.Criteria)
		}
	})

	t.Run("negative_fractional_comparison", func(t *testing.T) {
		negRP := &Rulepack{
			ID:        "test-decimal-neg",
			Version:   "1.0.0",
			Status:    "active",
			Effective: EffectiveInterval{From: "2020-01-01"},
			Inputs: []InputSpec{
				{ID: "x", Type: "decimal"},
				{ID: "y", Type: "decimal"},
			},
			Criteria: []Criterion{
				{ID: "neg_cmp", Kind: "require", When: "x < y"},
			},
		}
		var in Inputs
		if err := json.Unmarshal([]byte(`{"x": -3.5, "y": -2.25}`), &in); err != nil {
			t.Fatalf("Unmarshal: %v", err)
		}
		res, err := Evaluate(negRP, in, "2026-01-01", Options{})
		if err != nil {
			t.Fatalf("Evaluate: %v", err)
		}
		if res.Outcome != OutcomeEligible {
			t.Fatalf("Outcome = %s, want %s", res.Outcome, OutcomeEligible)
		}
	})
}
