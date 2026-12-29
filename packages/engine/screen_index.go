package engine

import (
	"sort"
	"strings"
	"sync"
)

// SchemeIndex pre-indexes rulepacks by jurisdiction.
type SchemeIndex struct {
	ByJurisdiction map[string][]*Rulepack

	mu       sync.Mutex
	compiled map[*Rulepack]*CompiledRulepack
}

// compiledFor returns the cached compiled form of rp, compiling on first
// use so catalog screens do not re-parse every rulepack on every call.
func (idx *SchemeIndex) compiledFor(rp *Rulepack) (*CompiledRulepack, error) {
	idx.mu.Lock()
	defer idx.mu.Unlock()
	if idx.compiled == nil {
		idx.compiled = make(map[*Rulepack]*CompiledRulepack)
	}
	if c, ok := idx.compiled[rp]; ok {
		return c, nil
	}
	c, err := Compile(rp)
	if err != nil {
		return nil, err
	}
	idx.compiled[rp] = c
	return c, nil
}

func normalizeJurisdiction(jurisdiction string) string {
	return strings.ToUpper(
		strings.TrimSpace(jurisdiction),
	)
}

// BuildSchemeIndex builds an index grouped by
// normalized jurisdiction. Nil entries are skipped, so a
// slice with gaps cannot panic the index or a later Screen.
func BuildSchemeIndex(rps []*Rulepack) *SchemeIndex {
	idx := &SchemeIndex{
		ByJurisdiction: make(map[string][]*Rulepack),
	}

	for _, rp := range rps {
		if rp == nil {
			continue
		}

		jurisdiction := normalizeJurisdiction(
			rp.Jurisdiction,
		)

		idx.ByJurisdiction[jurisdiction] = append(
			idx.ByJurisdiction[jurisdiction],
			rp,
		)
	}

	return idx
}

// reservedScreenInputs identifies engine-controlled bindings.
func reservedScreenInputs(rp *Rulepack) map[string]bool {
	reserved := map[string]bool{
		"as_of": true,
	}

	for _, derived := range rp.Derived {
		reserved[derived.ID] = true
	}

	for _, parameter := range rp.Parameters {
		reserved[parameter.ID] = true
	}

	return reserved
}

// declaredScreenInputs applies the strict catalog policy.
func declaredScreenInputs(rp *Rulepack, in Inputs) Inputs {
	filtered := make(Inputs)
	reserved := reservedScreenInputs(rp)

	for _, spec := range rp.Inputs {
		if reserved[spec.ID] {
			continue
		}

		if value, exists := in[spec.ID]; exists {
			filtered[spec.ID] = value
		}
	}

	return filtered
}

// explicitScreenInputs preserves legacy non-reserved inputs.
func explicitScreenInputs(rp *Rulepack, in Inputs) Inputs {
	filtered := make(Inputs)
	reserved := reservedScreenInputs(rp)

	for key, value := range in {
		if !reserved[key] {
			filtered[key] = value
		}
	}

	return filtered
}

// Screen evaluates catalog rulepacks using declared inputs only.
func (idx *SchemeIndex) Screen(
	jurisdiction string,
	in Inputs,
	asOf string,
	opt Options,
) ([]Decision, error) {
	return idx.screen(
		jurisdiction,
		in,
		asOf,
		opt,
		declaredScreenInputs,
	)
}

// ScreenExplicit evaluates caller-supplied rulepacks while
// preserving legacy non-reserved inputs.
func (idx *SchemeIndex) ScreenExplicit(
	jurisdiction string,
	in Inputs,
	asOf string,
	opt Options,
) ([]Decision, error) {
	return idx.screen(
		jurisdiction,
		in,
		asOf,
		opt,
		explicitScreenInputs,
	)
}

func (idx *SchemeIndex) screen(
	jurisdiction string,
	in Inputs,
	asOf string,
	opt Options,
	filterInputs func(*Rulepack, Inputs) Inputs,
) ([]Decision, error) {
	jurisdiction = normalizeJurisdiction(jurisdiction)

	var targets []*Rulepack

	if jurisdiction != "" {
		targets = idx.ByJurisdiction[jurisdiction]
	} else {
		// Deterministic cross-jurisdiction order (Invariant I1): sort
		// jurisdiction keys instead of ranging the map.
		jurisdictions := make([]string, 0, len(idx.ByJurisdiction))
		for j := range idx.ByJurisdiction {
			jurisdictions = append(jurisdictions, j)
		}
		sort.Strings(jurisdictions)
		for _, j := range jurisdictions {
			targets = append(targets, idx.ByJurisdiction[j]...)
		}
	}

	out := make([]Decision, 0, len(targets))

	for _, rp := range targets {
		filteredInputs := filterInputs(rp, in)

		compiled, err := idx.compiledFor(rp)
		if err != nil {
			return nil, err
		}

		dec, err := compiled.Evaluate(
			filteredInputs,
			asOf,
			opt,
		)

		if err != nil {
			return nil, err
		}

		out = append(out, dec)
	}

	return out, nil
}

// ScreenExplicitList evaluates caller-supplied rulepacks in caller order while
// applying normalized jurisdiction filtering and preserving explicit non-reserved inputs.
func ScreenExplicitList(
	rps []*Rulepack,
	jurisdiction string,
	in Inputs,
	asOf string,
	opt Options,
) ([]Decision, error) {
	want := normalizeJurisdiction(jurisdiction)
	idx := &SchemeIndex{}
	out := make([]Decision, 0, len(rps))

	for _, rp := range rps {
		if rp == nil {
			continue
		}
		if want != "" && normalizeJurisdiction(rp.Jurisdiction) != want {
			continue
		}
		compiled, err := idx.compiledFor(rp)
		if err != nil {
			return nil, err
		}
		dec, err := compiled.Evaluate(explicitScreenInputs(rp, in), asOf, opt)
		if err != nil {
			return nil, err
		}
		out = append(out, dec)
	}

	return out, nil
}
// BuildSchemeIndexCompiled is BuildSchemeIndex for rulepacks that are
// already compiled (e.g. from the wasmbridge cache): the index reuses those
// compilations instead of compiling each rulepack again on Screen. Nil
// entries and entries without a rulepack are skipped.
func BuildSchemeIndexCompiled(compiled []*CompiledRulepack) *SchemeIndex {
	idx := &SchemeIndex{
		ByJurisdiction: make(map[string][]*Rulepack),
		compiled:       make(map[*Rulepack]*CompiledRulepack, len(compiled)),
	}
	for _, c := range compiled {
		if c == nil || c.rp == nil {
			continue
		}
		jurisdiction := normalizeJurisdiction(c.rp.Jurisdiction)
		idx.ByJurisdiction[jurisdiction] = append(idx.ByJurisdiction[jurisdiction], c.rp)
		idx.compiled[c.rp] = c
	}
	return idx
}

// ScreenExplicitCompiledList is ScreenExplicitList for rulepacks that are
// already compiled: caller order, normalized jurisdiction filtering and
// explicit non-reserved inputs are preserved, without re-compiling.
func ScreenExplicitCompiledList(
	compiled []*CompiledRulepack,
	jurisdiction string,
	in Inputs,
	asOf string,
	opt Options,
) ([]Decision, error) {
	want := normalizeJurisdiction(jurisdiction)
	out := make([]Decision, 0, len(compiled))
	for _, c := range compiled {
		if c == nil || c.rp == nil {
			continue
		}
		if want != "" && normalizeJurisdiction(c.rp.Jurisdiction) != want {
			continue
		}
		dec, err := c.Evaluate(explicitScreenInputs(c.rp, in), asOf, opt)
		if err != nil {
			return nil, err
		}
		out = append(out, dec)
	}
	return out, nil
}
// EvaluateExplicit evaluates a compiled rulepack with only the caller's
// explicit non-reserved inputs, as explicit screening does. It lets callers
// that cache compilations (wasmbridge) compile and evaluate one pack at a
// time, preserving first-error order.
func (c *CompiledRulepack) EvaluateExplicit(in Inputs, asOf string, opt Options) (Decision, error) {
	return c.Evaluate(explicitScreenInputs(c.rp, in), asOf, opt)
}
