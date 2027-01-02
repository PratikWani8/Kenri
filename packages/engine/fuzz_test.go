package engine

import (
	"fmt"
	"strings"
	"testing"
)

func FuzzParseExpr(f *testing.F) {
	seeds := []string{
		"annual_family_income > income_cap",
		"age >= 17 and enrolled",
		"not (a == 1 or b in [1, 2, 3])",
		"years_between(dob, as_of) >= 18",
		"(((",
		"",
		strings.Repeat("not ", 200) + "true",
		strings.Repeat("(", 100) + "1" + strings.Repeat(")", 100),
		strings.Repeat("-", 100) + "1",
		strings.Repeat("not (-[f(", 20) + "1" + strings.Repeat(")])", 20),
	}
	for _, s := range seeds {
		f.Add(s)
	}
	f.Fuzz(func(t *testing.T, src string) {
		ast, err := parseExpr(src)
		if err == nil && ast != nil {
			ctx := &evalCtx{env: map[string]any{"as_of": "2026-06-01"}}
			_, _ = ctx.eval(ast)
		}
	})
}

func FuzzEvaluate(f *testing.F) {
	f.Add(int64(800000), true, "2026-06-01")
	f.Add(int64(-1), false, "2026-03-31")
	f.Fuzz(func(t *testing.T, income int64, enrolled bool, asOf string) {
		rp := sampleRulepack()
		_, _ = Evaluate(rp, Inputs{
			"dob":                  "2007-01-01",
			"annual_family_income": income,
			"enrolled":             enrolled,
		}, asOf, Options{IncludeHints: true})
	})
}

func FuzzParseDecimal(f *testing.F) {
	seeds := []string{
		"",
		"0",
		"0.0",
		"12",
		"12.5",
		".5",
		"0.123456789",
		"0.1234567890",
		"12.",
		"1.2.3",
		"-1.5",
		"9223372036854775807",
		"9223372036854775808",
		"abc",
	}
	for _, s := range seeds {
		f.Add(s)
	}
	f.Fuzz(func(t *testing.T, raw string) {
		d, err := ParseDecimal(raw)
		if err == nil {
			_ = d.String()
			_ = d.Normalize()
			_, _ = d.Neg()
		}
	})
}

func FuzzDecimalArith(f *testing.F) {
	f.Add(int64(100), 2, int64(25), 1)
	f.Add(int64(0), 0, int64(0), 0)
	f.Add(int64(-9223372036854775808), 0, int64(-1), 0)
	f.Add(int64(9223372036854775807), 0, int64(1), 0)
	f.Fuzz(func(t *testing.T, aScaled int64, aScale int, bScaled int64, bScale int) {
		if aScale < 0 {
			aScale = -aScale
		}
		if bScale < 0 {
			bScale = -bScale
		}
		aScale %= MaxDecimalScale + 1
		bScale %= MaxDecimalScale + 1
		a := Decimal{Scaled: aScaled, Scale: aScale}
		b := Decimal{Scaled: bScaled, Scale: bScale}
		_, _ = AddDecimal(a, b)
		_, _ = SubDecimal(a, b)
		_, _ = MulDecimal(a, b)
		_, _ = DivDecimal(a, b)
		_ = CompareDecimal(a, b)
	})
}

func FuzzCompileCycle(f *testing.F) {
	f.Add("a", "b", "c", "a")
	f.Add("a", "a", "b", "1")
	f.Add("a", "b + 1", "c", "a + 2")
	f.Fuzz(func(t *testing.T, id1, expr1, id2, expr2 string) {
		rp := &Rulepack{
			ID:        "fuzz.cycle",
			Version:   "0.1.0",
			Status:    "draft",
			Effective: EffectiveInterval{From: "2020-01-01"},
			Derived: []DerivedSpec{
				{ID: id1, Expr: expr1},
				{ID: id2, Expr: expr2},
			},
			Criteria: []Criterion{
				{ID: "c1", Kind: "require", When: "true"},
			},
		}
		_, _ = Compile(rp)
	})
}

func FuzzParseISODate(f *testing.F) {
	seeds := []string{
		"",
		"2026-06-01",
		"2024-02-29",
		"2026-02-29",
		"2026-13-01",
		"2026-00-10",
		"2026/06/01",
		"0001-01-01",
		"9999-12-31",
		"not-a-date",
		"2026-6-1",
		"0000-01-01",
		"2026-06-01T10:00:00Z",
	}
	for _, s := range seeds {
		f.Add(s)
	}
	f.Fuzz(func(t *testing.T, s string) {
		y, m, d, err := parseISODate(s)
		if err != nil {
			return
		}
		if y < 1 || y > 9999 || fmt.Sprintf("%04d-%02d-%02d", y, m, d) != s {
			t.Errorf("parseISODate(%q) accepted a non-strict date", s)
		}
	})
}

func FuzzSimulate(f *testing.F) {
	f.Add(int64(800000), true, "2026-01-01", "2026-06-01", "1m")
	f.Add(int64(0), false, "2026-03-31", "2026-03-31", "1d")
	f.Add(int64(-1), true, "0001-01-01", "0001-01-05", "")
	f.Add(int64(100000), false, "9999-12-28", "9999-12-31", "7d")
	f.Add(int64(50000), true, "2026-06-01", "2026-01-01", "1w")
	f.Add(int64(50000), true, "", "", "1y")
	f.Add(int64(50000), true, "2026-01-01", "2026-12-31", "0")
	f.Add(int64(50000), true, "2026-01-01", "2026-12-31", "-5d")
	f.Add(int64(50000), true, "not-a-date", "2026-02-29", "bad-step")
	f.Fuzz(func(t *testing.T, income int64, enrolled bool, from, to, step string) {
		rp := sampleRulepack()
		_, _ = Simulate(rp, Inputs{
			"dob":                  "2007-01-01",
			"annual_family_income": income,
			"enrolled":             enrolled,
		}, from, to, step)
	})
}

func FuzzEvaluateOpenFisca(f *testing.F) {
	f.Add("p1", "", "2026-06", "2026-06-01", int64(800000), true)
	f.Add("", "", "2026-06", "2026-06-01", int64(0), false)
	f.Add("missing", "", "2026-06", "2026-06-01", int64(1000), true)
	f.Add("p1", "h1", "2026-06", "2026-06-01", int64(-100), false)
	f.Add("p1", "missing_hh", "", "", int64(50000), true)
	f.Add("p1", "h1", "2026-06-01", "2026-06-01", int64(9223372036854775807), true)
	f.Fuzz(func(t *testing.T, personKey, householdKey, period, asOf string, income int64, enrolled bool) {
		rp := sampleRulepack()
		req := OpenFiscaRequest{
			Persons: map[string]map[string]map[string]any{
				"p1": {
					"dob":                  {period: "2007-01-01"},
					"annual_family_income": {period: income},
					"enrolled":             {asOf: enrolled},
				},
			},
			Households: map[string]map[string]map[string]any{
				"h1": {
					"annual_family_income": {period: income},
				},
			},
			Period:    period,
			Person:    personKey,
			Household: householdKey,
		}
		_, _ = EvaluateOpenFisca(rp, req, asOf)
	})
}
