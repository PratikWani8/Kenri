package engine

import (
	"encoding/json"
	"math"
	"reflect"
	"testing"
)

func membershipExpr(t *testing.T, expr string, env map[string]any, derived map[string]*exprNode) k3Val {
	t.Helper()
	n, err := parseExpr(expr)
	if err != nil {
		t.Fatal(err)
	}
	v, err := (&evalCtx{env: env, derived: derived}).eval(n)
	if err != nil {
		t.Fatal(err)
	}
	return v
}

func TestK3MembershipUnknownLists(t *testing.T) {
	cases := []struct {
		expr  string
		env   map[string]any
		known bool
		value any
		deps  []string
	}{
		{`"a" in [m, "a"]`, nil, true, true, nil},
		{`"a" in ["a", m]`, nil, true, true, nil},
		{`"b" in [m]`, nil, false, nil, []string{"m"}},
		{`"b" in [m, k]`, nil, false, nil, []string{"k", "m"}},
		{`"b" in [m, "a", k]`, nil, false, nil, []string{"k", "m"}},
		{`x in ["a"]`, nil, false, nil, []string{"x"}},
		{`x in [m, "a"]`, nil, false, nil, []string{"m", "x"}},
		{`x in []`, nil, true, false, nil},
		{`"a" in ([m, "a"] or false)`, nil, false, nil, []string{"m"}},
		{`not (x in ["a"])`, nil, false, nil, []string{"x"}},
	}
	for _, tc := range cases {
		t.Run(tc.expr, func(t *testing.T) {
			got := membershipExpr(t, tc.expr, tc.env, nil)
			if got.known != tc.known || (got.known && got.val != tc.value) {
				t.Fatalf("got known=%v val=%v, want %v %v", got.known, got.val, tc.known, tc.value)
			}
			if deps := sortedKeys(got.deps); len(deps) != len(tc.deps) || (len(deps) > 0 && !reflect.DeepEqual(deps, tc.deps)) {
				t.Fatalf("deps=%v want %v", deps, tc.deps)
			}
		})
	}
}

func TestK3MembershipDerivedMemoAndStableDecisions(t *testing.T) {
	list, _ := parseExpr(`[m, "a"]`)
	n, _ := parseExpr(`"a" in allowed`)
	c := &evalCtx{env: map[string]any{}, derived: map[string]*exprNode{"allowed": list}}
	for i := 0; i < 2; i++ {
		v, err := c.eval(n)
		if err != nil || !v.known || v.val != true {
			t.Fatalf("memo pass %d: %#v %v", i, v, err)
		}
	}
	for _, fill := range []any{"b", "a", "c", "b"} {
		v := membershipExpr(t, `"a" in [m, "a"]`, map[string]any{"m": fill}, nil)
		if !v.known || v.val != true {
			t.Fatalf("filling missing input with %v changed decided result: %#v", fill, v)
		}
	}
}

func TestK3MembershipTypedLists(t *testing.T) {
	type namedString string
	cases := []struct {
		expr  string
		value any
		want  bool
	}{
		{`"b" in xs`, []string{"a", "b"}, true},
		{`2 in xs`, []int64{1, 2}, true},
		{`"b" in xs`, [2]string{"a", "b"}, true},
		{`2 in xs`, []int{1, 2}, true},
		{`2 in xs`, []uint8{1, 2}, true},
		{`"b" in xs`, []namedString{"a", "b"}, true},
		{`true in xs`, []bool{false, true}, true},
		{`1.2 in xs`, []float32{1.2}, true},
		{`1000000 in xs`, []float32{1000000, -1.5, 0.00001}, true},
		{`-1.5 in xs`, []float32{1000000, -1.5, 0.00001}, true},
		{`0.00001 in xs`, []float32{1000000, -1.5, 0.00001}, true},
		{`2 in xs`, []json.Number{"2"}, true},
		{`1.2 in xs`, []Decimal{{Scaled: 12, Scale: 1}}, true},
		{`9223372036854775807 in xs`, []uint64{math.MaxUint64}, false},
	}
	for _, tc := range cases {
		v := membershipExpr(t, tc.expr, map[string]any{"xs": tc.value}, nil)
		if !v.known || v.val != tc.want {
			t.Errorf("%T: got %#v want %v", tc.value, v, tc.want)
		}
	}
	m := Money{Amount: 1200, Currency: "USD"}
	for _, list := range []any{[]Money{m}, []*Money{&m}} {
		v := membershipExpr(t, `m in xs`, map[string]any{"m": m, "xs": list}, nil)
		if !v.known || v.val != true {
			t.Errorf("%T money membership: %#v", list, v)
		}
	}
}

func TestK3MembershipMoneyErrorsAndDeps(t *testing.T) {
	usd := Money{Amount: 1200, Currency: "USD"}
	v := membershipExpr(t, `m in [missing, target]`, map[string]any{"m": usd, "target": usd}, nil)
	if !v.known || v.val != true || !reflect.DeepEqual(sortedKeys(v.deps), []string{"m", "target"}) {
		t.Fatalf("match deps/result: %#v", v)
	}
	n, _ := parseExpr(`m in [missing, other]`)
	_, err := (&evalCtx{env: map[string]any{"m": usd, "other": Money{Amount: 1200, Currency: "EUR"}}}).eval(n)
	if err == nil || err.Error() != "currency mismatch: USD vs EUR" {
		t.Fatalf("currency error: %v", err)
	}
	n, _ = parseExpr(`m in [4]`)
	_, err = (&evalCtx{env: map[string]any{"m": usd}}).eval(n)
	if err == nil || err.Error() != "cannot compare money with non-money using in" {
		t.Fatalf("money type error: %v", err)
	}
}

func TestK3MembershipEvaluateAndDigest(t *testing.T) {
	rp := &Rulepack{SchemaVersion: 1, ID: "in.example.membership", Version: "1", Status: "draft", Jurisdiction: "IN", Authority: "Example", Effective: EffectiveInterval{From: "2026-01-01"}, Inputs: []InputSpec{{ID: "items", Type: "list"}}, Criteria: []Criterion{{ID: "member", Kind: "require", When: `"a" in items`, Source: "spec", Clause: "1"}}}
	d, err := Evaluate(rp, Inputs{}, "2026-06-01", Options{})
	if err != nil || d.Outcome != OutcomeNeedsInfo || !reflect.DeepEqual(d.MissingInputs, []string{"items"}) {
		t.Fatalf("full evaluation: %+v %v", d, err)
	}
	if len(d.Criteria) != 1 || len(d.Criteria[0].InputsUsed) != 0 {
		t.Fatalf("unknown criterion inputs_used: %+v", d.Criteria)
	}
	a, err := Evaluate(rp, Inputs{"items": []string{"a"}}, "2026-06-01", Options{})
	if err != nil {
		t.Fatal(err)
	}
	b, err := Evaluate(rp, Inputs{"items": []any{"a"}}, "2026-06-01", Options{})
	if err != nil {
		t.Fatal(err)
	}
	if a.DecisionDigest != b.DecisionDigest {
		t.Fatalf("equivalent lists have different digests: %s != %s", a.DecisionDigest, b.DecisionDigest)
	}
	if !reflect.DeepEqual(a.Criteria[0].InputsUsed, []string{"items"}) {
		t.Fatalf("known criterion inputs_used: %v", a.Criteria[0].InputsUsed)
	}
	leftMatched, err := Evaluate(&Rulepack{SchemaVersion: 1, ID: "in.example.left-match", Version: "1", Status: "draft", Jurisdiction: "IN", Authority: "Example", Effective: EffectiveInterval{From: "2026-01-01"}, Inputs: []InputSpec{{ID: "x", Type: "string"}}, Criteria: []Criterion{{ID: "member", Kind: "require", When: `x in [missing, "a"]`, Source: "spec", Clause: "1"}}}, Inputs{"x": "a"}, "2026-06-01", Options{})
	if err != nil || leftMatched.Outcome != OutcomeEligible || !reflect.DeepEqual(leftMatched.Criteria[0].InputsUsed, []string{"x"}) {
		t.Fatalf("known left match evaluation: %+v %v", leftMatched, err)
	}

	derived := *rp
	derived.ID = "in.example.derived-membership"
	derived.Derived = []DerivedSpec{{ID: "allowed", Expr: `[missing, "a"]`}}
	derived.Inputs = nil
	derived.Criteria = []Criterion{{ID: "first", Kind: "require", When: `"a" in allowed`, Source: "spec", Clause: "1"}, {ID: "second", Kind: "require", When: `"a" in allowed`, Source: "spec", Clause: "2"}}
	dd, err := Evaluate(&derived, Inputs{}, "2026-06-01", Options{})
	if err != nil || dd.Outcome != OutcomeEligible || len(dd.Criteria) != 2 {
		t.Fatalf("derived list used by two criteria: %+v %v", dd, err)
	}
}
