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
		{"json_number_min_int64", json.Number("-9223372036854775808"), "-9223372036854775808", true},
		{"json_number_below_min_int64", json.Number("-9223372036854775809"), "", false},
		{"json_number_exponent", json.Number("2.5E-1"), "0.25", true},
		{"json_number_huge_exponent", json.Number("1e100000000"), "", false},
		{"json_number_trailing_zeros", json.Number("1.0000000000"), "1", true},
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

	t.Run("sub_min_int64_no_negation_overflow", func(t *testing.T) {
		rp := &Rulepack{
			ID:        "test-decimal-sub-min-int64",
			Version:   "1.0.0",
			Status:    "active",
			Effective: EffectiveInterval{From: "2020-01-01"},
			Inputs:    []InputSpec{{ID: "x", Type: "decimal"}},
			Criteria:  []Criterion{{ID: "sub_self", Kind: "require", When: "x - x == 0"}},
		}
		res, err := Evaluate(rp, Inputs{"x": int64(math.MinInt64)}, "2026-01-01", Options{})
		if err != nil {
			t.Fatalf("Evaluate: %v", err)
		}
		if res.Outcome != OutcomeEligible {
			t.Fatalf("Outcome = %s, want %s", res.Outcome, OutcomeEligible)
		}
	})

	t.Run("div_large_exact_decimal", func(t *testing.T) {
		rp := &Rulepack{
			ID:        "test-decimal-div-large",
			Version:   "1.0.0",
			Status:    "active",
			Effective: EffectiveInterval{From: "2020-01-01"},
			Inputs:    []InputSpec{{ID: "x", Type: "decimal"}},
			Criteria:  []Criterion{{ID: "div_one", Kind: "require", When: "x / 1 == x"}},
		}
		res, err := Evaluate(rp, Inputs{"x": int64(10000000000)}, "2026-01-01", Options{})
		if err != nil {
			t.Fatalf("Evaluate: %v", err)
		}
		if res.Outcome != OutcomeEligible {
			t.Fatalf("Outcome = %s, want %s", res.Outcome, OutcomeEligible)
		}
	})

	t.Run("preserves_decimal_across_whole_number_intermediate", func(t *testing.T) {
		rp := &Rulepack{
			ID:        "test-decimal-intermediate",
			Version:   "1.0.0",
			Status:    "active",
			Effective: EffectiveInterval{From: "2020-01-01"},
			Inputs:    []InputSpec{{ID: "x", Type: "decimal"}},
			Criteria:  []Criterion{{ID: "add_zero_div", Kind: "require", When: "x / 2 == (x + 0) / 2"}},
		}
		res, err := Evaluate(rp, Inputs{"x": float64(5)}, "2026-01-01", Options{})
		if err != nil {
			t.Fatalf("Evaluate: %v", err)
		}
		if res.Outcome != OutcomeEligible {
			t.Fatalf("Outcome = %s, want %s", res.Outcome, OutcomeEligible)
		}
	})
}
