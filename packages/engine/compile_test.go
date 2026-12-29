package engine

import (
	"math"
	"strings"
	"sync"
	"testing"
)

func TestCompileRejectsBadRulepacks(t *testing.T) {
	if _, err := Compile(nil); err == nil {
		t.Fatal("expected error for nil rulepack")
	}
	base := func() *Rulepack {
		return &Rulepack{
			ID: "x", Version: "1", Jurisdiction: "IN",
			Effective: EffectiveInterval{From: "2026-01-01"},
			Inputs:    []InputSpec{{ID: "n", Type: "int"}},
			Criteria:  []Criterion{{ID: "c", Kind: "require", When: "n > 0", Source: "s", Clause: "1"}},
		}
	}
	cases := []struct {
		name   string
		mutate func(*Rulepack)
		want   string
	}{
		{"derived cycle", func(rp *Rulepack) {
			rp.Derived = []DerivedSpec{{ID: "a", Expr: "b + 1"}, {ID: "b", Expr: "a + 1"}}
		}, "derived cycle detected: a -> b -> a"},
		{"derived self cycle", func(rp *Rulepack) {
			rp.Derived = []DerivedSpec{{ID: "a", Expr: "a + 1"}}
		}, "derived cycle detected: a -> a"},
		{"duplicate derived", func(rp *Rulepack) {
			rp.Derived = []DerivedSpec{{ID: "a", Expr: "1"}, {ID: "a", Expr: "2"}}
		}, `duplicate derived id "a"`},
		{"bad derived expr", func(rp *Rulepack) {
			rp.Derived = []DerivedSpec{{ID: "a", Expr: "1 +"}}
		}, `derived "a"`},
		{"bad criterion expr", func(rp *Rulepack) {
			rp.Criteria[0].When = "n >>"
		}, `criterion "c"`},
		{"missing when", func(rp *Rulepack) {
			rp.Criteria[0].When = " "
		}, "when is required"},
		{"duplicate criterion", func(rp *Rulepack) {
			rp.Criteria = append(rp.Criteria, rp.Criteria[0])
		}, `duplicate criterion id "c"`},
	}
	for _, tt := range cases {
		t.Run(tt.name, func(t *testing.T) {
			rp := base()
			tt.mutate(rp)
			if _, err := Compile(rp); err == nil || !strings.Contains(err.Error(), tt.want) {
				t.Fatalf("expected error containing %q, got %v", tt.want, err)
			}
		})
	}
}

func TestCompiledEvaluateMatchesEvaluateAndIsConcurrentSafe(t *testing.T) {
	rp := sampleRulepack()
	compiled, err := Compile(rp)
	if err != nil {
		t.Fatal(err)
	}
	in := Inputs{"dob": "2007-01-01", "annual_family_income": 800000, "enrolled": true}
	want, err := Evaluate(rp, in, "2026-06-01", Options{})
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			got, err := compiled.Evaluate(in, "2026-06-01", Options{})
			if err != nil || got.DecisionDigest != want.DecisionDigest {
				t.Errorf("compiled evaluate mismatch: %v %+v", err, got)
			}
		}()
	}
	wg.Wait()
	if compiled.Digest() != want.RulepackDigest || compiled.Rulepack() != rp {
		t.Fatal("compiled digest/rulepack accessor mismatch")
	}
}

func TestDerivedMemoizationAcrossCriteria(t *testing.T) {
	// Diamond derived graph: without memoization `d` is recomputed for
	// every criterion and every level; outcome/deps must stay correct.
	rp := &Rulepack{
		ID: "x", Version: "1", Jurisdiction: "IN",
		Effective: EffectiveInterval{From: "2026-01-01"},
		Inputs:    []InputSpec{{ID: "n", Type: "int"}},
		Derived: []DerivedSpec{
			{ID: "d1", Expr: "n + 1"},
			{ID: "d2", Expr: "d1 + d1"},
			{ID: "d3", Expr: "d2 + d2"},
		},
		Criteria: []Criterion{
			{ID: "a", Kind: "require", When: "d3 >= 8", Source: "s", Clause: "1"},
			{ID: "b", Kind: "require", When: "d3 <= 8", Source: "s", Clause: "2"},
		},
	}
	dec, err := Evaluate(rp, Inputs{"n": 1}, "2026-06-01", Options{})
	if err != nil || dec.Outcome != OutcomeEligible {
		t.Fatalf("expected eligible, got %v %+v", err, dec)
	}
	// Missing input through memoized derived still attributes to `n`.
	dec, err = Evaluate(rp, Inputs{}, "2026-06-01", Options{})
	if err != nil || dec.Outcome != OutcomeNeedsInfo ||
		len(dec.MissingInputs) != 1 || dec.MissingInputs[0] != "n" {
		t.Fatalf("expected needs_info [n], got %v %+v", err, dec)
	}
}

func TestInputValidation(t *testing.T) {
	rp := &Rulepack{
		ID: "x", Version: "1", Jurisdiction: "IN",
		Effective: EffectiveInterval{From: "2026-01-01"},
		Inputs: []InputSpec{
			{ID: "age", Type: "int"},
			{ID: "income", Type: "money", Currency: "INR"},
			{ID: "enrolled", Type: "bool"},
			{ID: "dob", Type: "date"},
			{ID: "category", Type: "enum", Values: []string{"general", "obc"}},
			{ID: "members", Type: "list<person>"},
		},
		Criteria: []Criterion{{ID: "c", Kind: "require", When: "age >= 0", Source: "s", Clause: "1"}},
	}
	bad := []struct {
		name string
		in   Inputs
		want string
	}{
		{"fractional int", Inputs{"age": 17.9}, `input "age": expected int`},
		{"fractional money", Inputs{"age": 1, "income": 100.5}, `input "income": expected money`},
		{"money currency", Inputs{"age": 1, "income": Money{Amount: 5, Currency: "EUR"}}, "does not match declared"},
		{"bool as string", Inputs{"age": 1, "enrolled": "yes"}, `input "enrolled": expected bool`},
		{"bad date", Inputs{"age": 1, "dob": "2007-02-30"}, "not a valid YYYY-MM-DD date"},
		{"enum outside values", Inputs{"age": 1, "category": "xyz"}, `input "category": "xyz" is not one of [general, obc]`},
		{"list as scalar", Inputs{"age": 1, "members": 3}, `input "members": expected list<person>`},
	}
	for _, tt := range bad {
		t.Run(tt.name, func(t *testing.T) {
			if _, err := Evaluate(rp, tt.in, "2026-06-01", Options{}); err == nil ||
				!strings.Contains(err.Error(), tt.want) {
				t.Fatalf("expected error containing %q, got %v", tt.want, err)
			}
		})
	}
	// Integral floats (JSON numbers), matching Money, nil-as-missing and
	// undeclared inputs stay accepted.
	ok := Inputs{
		"age": float64(18), "income": Money{Amount: 5, Currency: "inr"},
		"enrolled": nil, "category": "obc", "undeclared": "anything",
	}
	if _, err := Evaluate(rp, ok, "2026-06-01", Options{}); err != nil {
		t.Fatalf("expected valid inputs to pass, got %v", err)
	}
}

func TestValidateInputValueMoneyCurrency(t *testing.T) {
	// No declared currency: empty/malformed codes must still be rejected
	// here instead of failing later during comparison.
	noCurrency := InputSpec{ID: "income", Type: "money"}
	for _, cur := range []string{"", "   ", "IN", "INRR", "I1R", "I R", " INR", "INR "} {
		err := validateInputValue(noCurrency, Money{Amount: 100, Currency: cur})
		if err == nil || !strings.Contains(err.Error(), "not a valid 3-letter ISO 4217 code") {
			t.Fatalf("currency %q: expected ISO 4217 error, got %v", cur, err)
		}
	}
	// Map form (as decoded from JSON) goes through the same check.
	if err := validateInputValue(noCurrency, map[string]any{"amount": 100, "currency": ""}); err == nil ||
		!strings.Contains(err.Error(), "not a valid 3-letter ISO 4217 code") {
		t.Fatalf("map money with empty currency: expected ISO 4217 error, got %v", err)
	}
	for _, cur := range []string{"INR", "inr", "InR"} {
		if err := validateInputValue(noCurrency, Money{Amount: 100, Currency: cur}); err != nil {
			t.Fatalf("currency %q: expected valid, got %v", cur, err)
		}
	}

	declared := InputSpec{ID: "income", Type: "money", Currency: "INR"}
	// Malformed beats mismatched: empty is an ISO 4217 error, not a mismatch.
	if err := validateInputValue(declared, Money{Amount: 100, Currency: ""}); err == nil ||
		!strings.Contains(err.Error(), "not a valid 3-letter ISO 4217 code") {
		t.Fatalf("empty currency vs declared INR: expected ISO 4217 error, got %v", err)
	}
	// Well-formed but different currency keeps the mismatch error.
	if err := validateInputValue(declared, Money{Amount: 100, Currency: "EUR"}); err == nil ||
		!strings.Contains(err.Error(), "does not match declared") {
		t.Fatalf("EUR vs declared INR: expected mismatch error, got %v", err)
	}
	if err := validateInputValue(declared, Money{Amount: 100, Currency: "inr"}); err != nil {
		t.Fatalf("inr vs declared INR: expected valid, got %v", err)
	}
}

func TestToInt64RejectsNonIntegerFloats(t *testing.T) {
	for _, v := range []any{1.5, -0.1, math.NaN(), math.Inf(1), 1e30} {
		if _, ok := toInt64(v); ok {
			t.Fatalf("toInt64(%v) should be rejected", v)
		}
	}
	if n, ok := toInt64(float64(42)); !ok || n != 42 {
		t.Fatalf("toInt64(42.0) = %d, %v", n, ok)
	}
}

func TestAssuranceWeakestLink(t *testing.T) {
	rp := sampleRulepack()
	in := Inputs{"dob": "2007-01-01", "annual_family_income": 500000, "enrolled": true}
	cases := []struct {
		name string
		prov map[string]string
		want string
	}{
		{"none", nil, AssuranceSelfDeclared},
		{"all verified", map[string]string{
			"dob": "issuer_verified", "annual_family_income": "verified", "enrolled": "verified",
		}, AssuranceVerified},
		{"one partial", map[string]string{
			"dob": "verified", "annual_family_income": "document_extracted", "enrolled": "verified",
		}, AssurancePartiallyVerified},
		{"one missing entry", map[string]string{
			"dob": "verified", "enrolled": "verified",
		}, AssuranceSelfDeclared},
		{"unknown provenance", map[string]string{
			"dob": "verified", "annual_family_income": "verified", "enrolled": "trust-me",
		}, AssuranceSelfDeclared},
	}
	for _, tt := range cases {
		t.Run(tt.name, func(t *testing.T) {
			dec, err := Evaluate(rp, in, "2026-06-01", Options{Provenances: tt.prov})
			if err != nil || dec.Assurance != tt.want {
				t.Fatalf("expected assurance %q, got %v %+v", tt.want, err, dec)
			}
		})
	}
}

func TestDecisionDigestCoversCriteriaVerifyAssurance(t *testing.T) {
	rp := sampleRulepack()
	in := Inputs{"dob": "2007-01-01", "annual_family_income": 500000, "enrolled": true}
	base, err := Evaluate(rp, in, "2026-06-01", Options{})
	if err != nil {
		t.Fatal(err)
	}
	verified, err := Evaluate(rp, in, "2026-06-01", Options{Provenances: map[string]string{
		"dob": "verified", "annual_family_income": "verified", "enrolled": "verified",
	}})
	if err != nil {
		t.Fatal(err)
	}
	if base.DecisionDigest == verified.DecisionDigest {
		t.Fatal("digest must change when assurance changes")
	}
	// Same outcome, different criterion results (young but enrolled vs
	// old but not enrolled are both ineligible) must not collide.
	young, _ := Evaluate(rp, Inputs{"dob": "2012-01-01", "annual_family_income": 500000, "enrolled": true}, "2026-06-01", Options{})
	notEnrolled, _ := Evaluate(rp, Inputs{"dob": "2007-01-01", "annual_family_income": 500000, "enrolled": false}, "2026-06-01", Options{})
	if young.Outcome != notEnrolled.Outcome {
		t.Fatalf("setup: outcomes differ %s vs %s", young.Outcome, notEnrolled.Outcome)
	}
	// Inputs already differ here, so also check the digest function
	// directly with identical inputs and only criteria flipped.
	d1 := computeDecisionDigest("rp", in, "2026-06-01", &Decision{
		Outcome: OutcomeIneligible, Assurance: AssuranceSelfDeclared,
		Criteria: []CriterionResult{{ID: "a", Result: TriFalse}},
		Verify:   []VerifyItem{{ID: "v"}},
	})
	d2 := computeDecisionDigest("rp", in, "2026-06-01", &Decision{
		Outcome: OutcomeIneligible, Assurance: AssuranceSelfDeclared,
		Criteria: []CriterionResult{{ID: "a", Result: TriTrue}},
		Verify:   []VerifyItem{{ID: "v"}},
	})
	d3 := computeDecisionDigest("rp", in, "2026-06-01", &Decision{
		Outcome: OutcomeIneligible, Assurance: AssuranceSelfDeclared,
		Criteria: []CriterionResult{{ID: "a", Result: TriFalse}},
		Verify:   []VerifyItem{{ID: "other"}},
	})
	if d1 == d2 || d1 == d3 {
		t.Fatal("digest must change when criteria or verify change")
	}
}

func TestScreenCrossJurisdictionDeterministicOrder(t *testing.T) {
	mk := func(id, jur string) *Rulepack {
		return &Rulepack{
			ID: id, Version: "1", Jurisdiction: jur,
			Effective: EffectiveInterval{From: "2026-01-01"},
			Criteria:  []Criterion{{ID: "c", Kind: "require", When: "true", Source: "s", Clause: "1"}},
		}
	}
	idx := BuildSchemeIndex([]*Rulepack{
		mk("us.one", "US"), mk("in.one", "IN"), mk("eu.one", "EU"), mk("in.two", "in"),
	})
	var first []string
	for run := 0; run < 25; run++ {
		decs, err := idx.Screen("", Inputs{}, "2026-06-01", Options{})
		if err != nil {
			t.Fatal(err)
		}
		ids := make([]string, len(decs))
		for i, d := range decs {
			ids[i] = d.SchemeID
		}
		if run == 0 {
			first = ids
			want := []string{"eu.one", "in.one", "in.two", "us.one"}
			if strings.Join(ids, ",") != strings.Join(want, ",") {
				t.Fatalf("expected sorted jurisdictions %v, got %v", want, ids)
			}
		} else if strings.Join(ids, ",") != strings.Join(first, ",") {
			t.Fatalf("screen order not deterministic: %v vs %v", ids, first)
		}
	}
}

func TestOpenFiscaPersonConflictPropagates(t *testing.T) {
	// Person and household disagree on the same variable: the person-side
	// mapping error must surface instead of being silently dropped.
	rp := &Rulepack{
		ID: "x", Version: "1", Jurisdiction: "IN",
		Effective: EffectiveInterval{From: "2026-01-01"},
		Inputs:    []InputSpec{{ID: "income", Type: "money"}},
		Criteria:  []Criterion{{ID: "c", Kind: "require", When: "income > 0", Source: "s", Clause: "1"}},
	}
	req := OpenFiscaRequest{
		Period:    "2026-06",
		Person:    "p1",
		Household: "h1",
		Persons: map[string]map[string]map[string]any{
			"p1": {"income": {"2026-06": 100}},
		},
		Households: map[string]map[string]map[string]any{
			"h1": {"income": {"2026-06": 200}},
		},
	}
	if _, err := EvaluateOpenFisca(rp, req, "2026-06-01"); err == nil ||
		!strings.Contains(err.Error(), "conflicting values") {
		t.Fatalf("expected conflict error, got %v", err)
	}
}

func TestEvalCtxDerivedWithoutMemoMaps(t *testing.T) {
	// evalCtx built directly (as several tests do) has nil memo/active;
	// evaluating a derived ident must not panic on map assignment.
	node, err := parseExpr("n + 1")
	if err != nil {
		t.Fatal(err)
	}
	ident, err := parseExpr("d")
	if err != nil {
		t.Fatal(err)
	}
	ctx := &evalCtx{
		env:     map[string]any{"n": 1},
		derived: map[string]*exprNode{"d": node},
	}
	kv, err := ctx.eval(ident)
	if err != nil || kv.val == nil {
		t.Fatalf("derived eval = %v, %+v", err, kv)
	}
	// Second eval hits the lazily-created memo.
	if _, err := ctx.eval(ident); err != nil {
		t.Fatal(err)
	}
}

func TestToDecimalFloatAndEvaluate(t *testing.T) {
	want, err := ParseDecimal("3.75")
	if err != nil {
		t.Fatal(err)
	}
	got, ok := toDecimal(float64(3.75))
	if !ok || got != want {
		t.Fatalf("toDecimal(3.75) = (%+v, %v), want (%+v, true)", got, ok, want)
	}
	if _, ok := toDecimal(math.NaN()); ok {
		t.Fatal("expected toDecimal(NaN) to return false")
	}
	if _, ok := toDecimal(math.Inf(1)); ok {
		t.Fatal("expected toDecimal(+Inf) to return false")
	}

	rp := &Rulepack{
		ID: "gpa-check", Version: "1", Jurisdiction: "IN",
		Effective: EffectiveInterval{From: "2026-01-01"},
		Inputs:    []InputSpec{{ID: "gpa", Type: "decimal"}},
		Criteria: []Criterion{
			{ID: "min-gpa", Kind: "require", When: "gpa >= 3 and min(gpa + 0.25, 4) >= 4", Source: "s", Clause: "1"},
		},
	}
	compiled, err := Compile(rp)
	if err != nil {
		t.Fatal(err)
	}
	dec, err := compiled.Evaluate(Inputs{"gpa": float64(3.75)}, "2026-06-01", Options{})
	if err != nil || dec.Outcome != OutcomeEligible {
		t.Fatalf("expected eligible with float64(3.75), got err=%v dec=%+v", err, dec)
	}
}

func TestScreenExplicitListOrderAndInputPolicy(t *testing.T) {
	rpUS := &Rulepack{
		ID: "us-scheme", Version: "1", Jurisdiction: "US",
		Effective: EffectiveInterval{From: "2026-01-01"},
		Inputs:    []InputSpec{{ID: "n", Type: "int"}},
		Criteria: []Criterion{
			{ID: "c1", Kind: "require", When: "enrolled == true and n > 0", Source: "s", Clause: "1"},
		},
	}
	rpIN := &Rulepack{
		ID: "in-scheme", Version: "1", Jurisdiction: "IN-KA",
		Effective: EffectiveInterval{From: "2026-01-01"},
		Inputs:    []InputSpec{{ID: "n", Type: "int"}},
		Criteria: []Criterion{
			{ID: "c2", Kind: "require", When: "enrolled == true and n > 10", Source: "s", Clause: "2"},
		},
	}

	in := Inputs{
		"n":        5,
		"enrolled": true,
		"as_of":    "2099-01-01",
	}

	decs, err := ScreenExplicitList([]*Rulepack{rpUS, rpIN}, "", in, "2026-06-01", Options{})
	if err != nil {
		t.Fatal(err)
	}
	if len(decs) != 2 || decs[0].SchemeID != "us-scheme" || decs[1].SchemeID != "in-scheme" {
		t.Fatalf("expected [us-scheme, in-scheme] order preserved, got %+v", decs)
	}
	if decs[0].Outcome != OutcomeEligible || decs[1].Outcome != OutcomeIneligible {
		t.Fatalf("unexpected outcomes with undeclared enrolled input: %+v", decs)
	}
	if decs[0].AsOf != "2026-06-01" {
		t.Fatalf("expected reserved as_of override to be ignored, got AsOf=%q", decs[0].AsOf)
	}

	filtered, err := ScreenExplicitList([]*Rulepack{rpUS, rpIN}, " in-ka ", in, "2026-06-01", Options{})
	if err != nil {
		t.Fatal(err)
	}
	if len(filtered) != 1 || filtered[0].SchemeID != "in-scheme" {
		t.Fatalf("expected normalized jurisdiction filter to return only in-scheme, got %+v", filtered)
	}
}
