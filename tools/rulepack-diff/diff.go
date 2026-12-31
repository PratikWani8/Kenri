package main

import (
	"fmt"
	"reflect"
	"sort"
	"strings"

	"github.com/SynthReaper/Kenri/packages/engine"
	"github.com/SynthReaper/Kenri/packages/engine/rpfile"
)

// Report is the outcome of diffing two rulepack documents: human-readable
// lines plus the counters the CLI summary prints.
type Report struct {
	Structural   []string
	Lines        []string
	Gained       int
	Lost         int
	Changed      int
	AddedTests   int
	RemovedTests int
	RenamedTests int

	// Tests holds one structured entry per test case (in the same order as
	// the test-related Lines) so JSON and Markdown output can be rendered
	// without re-parsing the text lines.
	Tests []TestDiff
}

// TestDiff is the per-test result of a comparison.
type TestDiff struct {
	Name string `json:"name"`
	// Status is one of unchanged, changed, added, removed, renamed.
	Status      string `json:"status"`
	RenamedFrom string `json:"renamed_from,omitempty"`
	OldOutcome  string `json:"old_outcome"`
	NewOutcome  string `json:"new_outcome"`
	// OutcomeChanged is true when the overall outcome flipped.
	OutcomeChanged bool `json:"outcome_changed"`
	// Criteria lists per-criterion result changes for this test.
	Criteria []CriterionChange `json:"criteria,omitempty"`
	// MissingInputs is set when the missing_inputs set changed.
	MissingInputs *MissingInputsChange `json:"missing_inputs,omitempty"`
}

// CriterionChange records one criterion whose evaluated result differs.
type CriterionChange struct {
	ID string `json:"id"`
	// Old and New are true, false, unknown, or absent (criterion not evaluated).
	Old string `json:"old"`
	New string `json:"new"`
}

// MissingInputsChange records a change to the missing_inputs set.
type MissingInputsChange struct {
	Old     []string `json:"old"`
	New     []string `json:"new"`
	Added   []string `json:"added,omitempty"`
	Removed []string `json:"removed,omitempty"`
}

// diffDocuments compares structure (effective window, inputs, parameters,
// derived values, criteria) and test coverage/outcomes between two versions
// of a rulepack. Evaluation errors are returned, never swallowed: a test
// that cannot be evaluated on either side is a broken diff, not "unchanged".
func diffDocuments(oldDoc, newDoc *rpfile.Document) (Report, error) {
	var r Report
	r.Structural = structuralLines(oldDoc, newDoc)
	r.Lines = append(r.Lines, r.Structural...)

	oldTests := testsByName(oldDoc.Tests)
	newTests := testsByName(newDoc.Tests)

	// Renames: a removed and an added test with identical given/as_of/expect
	// is almost certainly the same case under a new name. Report it as a
	// rename instead of a removal plus an addition so reviewers do not
	// think coverage was dropped.
	renamedFrom := map[string]string{} // new name -> old name
	usedOld := map[string]bool{}
	for _, name := range sortedKeys(newTests) {
		if _, ok := oldTests[name]; ok {
			continue
		}
		for _, oldName := range sortedKeys(oldTests) {
			if _, ok := newTests[oldName]; ok || usedOld[oldName] {
				continue
			}
			if sameTestBody(oldTests[oldName], newTests[name]) {
				renamedFrom[name] = oldName
				usedOld[oldName] = true
				break
			}
		}
	}

	// Union of test names, in deterministic order. Removed tests are still
	// evaluated on both rulepacks (using their old given) so an outcome
	// flip hiding behind a deletion is visible.
	names := map[string]bool{}
	for n := range oldTests {
		names[n] = true
	}
	for n := range newTests {
		names[n] = true
	}
	for _, name := range sortedKeys(names) {
		oldTC, inOld := oldTests[name]
		newTC, inNew := newTests[name]
		switch {
		case inOld && !inNew && usedOld[name]:
			continue // reported under its new name below
		case inOld && !inNew:
			r.RemovedTests++
			r.Lines = append(r.Lines, fmt.Sprintf("REMOVED TEST [%s]", name))
		case !inOld && inNew && renamedFrom[name] != "":
			r.RenamedTests++
			r.Lines = append(r.Lines, fmt.Sprintf("RENAMED TEST [%s] -> [%s]", renamedFrom[name], name))
		case !inOld && inNew:
			r.AddedTests++
			r.Lines = append(r.Lines, fmt.Sprintf("ADDED TEST [%s]", name))
		}

		tc := newTC
		if !inNew {
			tc = oldTC
		}
		dOld, err := engine.Evaluate(&oldDoc.Rulepack, tc.Given, tc.AsOf, engine.Options{})
		if err != nil {
			return r, fmt.Errorf("evaluate old rulepack for test %q: %w", name, err)
		}
		dNew, err := engine.Evaluate(&newDoc.Rulepack, tc.Given, tc.AsOf, engine.Options{})
		if err != nil {
			return r, fmt.Errorf("evaluate new rulepack for test %q: %w", name, err)
		}
		entry := TestDiff{Name: name, Status: "unchanged", OldOutcome: string(dOld.Outcome), NewOutcome: string(dNew.Outcome)}
		switch {
		case inOld && !inNew:
			entry.Status = "removed"
		case !inOld && inNew && renamedFrom[name] != "":
			entry.Status, entry.RenamedFrom = "renamed", renamedFrom[name]
		case !inOld && inNew:
			entry.Status = "added"
		}
		criteriaChanges := diffCriteria(dOld.Criteria, dNew.Criteria)
		missingChange := diffMissingInputs(dOld.MissingInputs, dNew.MissingInputs)
		// A rulepack outside its effective window evaluates no criteria,
		// so a not_in_force side would otherwise report every criterion as
		// absent. Only compare details when both sides were in force.
		if dOld.Outcome == engine.OutcomeNotInForce || dNew.Outcome == engine.OutcomeNotInForce {
			criteriaChanges, missingChange = nil, nil
		}
		// Added/removed tests keep their existing reporting unless the
		// outcome itself flipped.
		if (entry.Status == "removed" || entry.Status == "added") && dOld.Outcome == dNew.Outcome {
			criteriaChanges, missingChange = nil, nil
		}
		if dOld.Outcome != dNew.Outcome {
			r.Changed++
			if entry.Status == "unchanged" || entry.Status == "renamed" {
				entry.Status = "changed"
			}
			entry.OutcomeChanged = true
			r.Lines = append(r.Lines, fmt.Sprintf("CHANGED [%s]: %s -> %s", name, dOld.Outcome, dNew.Outcome))
			if dNew.Outcome == engine.OutcomeEligible {
				r.Gained++
			} else if dOld.Outcome == engine.OutcomeEligible {
				r.Lost++
			}
		} else if len(criteriaChanges) > 0 || missingChange != nil {
			// The outcome is the same, but the reasons behind it moved:
			// a different criterion now fails, or different inputs are
			// missing. Reviewers must see this, so count it as changed.
			r.Changed++
			if entry.Status == "unchanged" || entry.Status == "renamed" {
				entry.Status = "changed"
			}
			r.Lines = append(r.Lines, fmt.Sprintf("CHANGED [%s]: %s (outcome unchanged)", name, dOld.Outcome))
		}
		for _, c := range criteriaChanges {
			r.Lines = append(r.Lines, fmt.Sprintf("  CRITERION [%s] %s: %s -> %s", name, c.ID, c.Old, c.New))
		}
		if missingChange != nil {
			r.Lines = append(r.Lines, fmt.Sprintf("  MISSING_INPUTS [%s]: %s -> %s", name,
				formatSet(missingChange.Old), formatSet(missingChange.New)))
		}
		entry.Criteria = criteriaChanges
		entry.MissingInputs = missingChange
		r.Tests = append(r.Tests, entry)
	}
	return r, nil
}

func triString(t engine.Tri) string {
	switch t {
	case engine.TriTrue:
		return "true"
	case engine.TriFalse:
		return "false"
	case engine.TriUnknown:
		return "unknown"
	}
	return fmt.Sprintf("tri(%d)", int(t))
}

// diffCriteria compares per-criterion results by criterion ID. A criterion
// evaluated on only one side is reported as absent on the other.
func diffCriteria(oldRes, newRes []engine.CriterionResult) []CriterionChange {
	oldByID := map[string]string{}
	for _, c := range oldRes {
		oldByID[c.ID] = triString(c.Result)
	}
	newByID := map[string]string{}
	for _, c := range newRes {
		newByID[c.ID] = triString(c.Result)
	}
	ids := map[string]bool{}
	for id := range oldByID {
		ids[id] = true
	}
	for id := range newByID {
		ids[id] = true
	}
	var out []CriterionChange
	for _, id := range sortedKeys(ids) {
		o, inOld := oldByID[id]
		n, inNew := newByID[id]
		if !inOld {
			o = "absent"
		}
		if !inNew {
			n = "absent"
		}
		if o != n {
			out = append(out, CriterionChange{ID: id, Old: o, New: n})
		}
	}
	return out
}

// diffMissingInputs compares missing_inputs as sets. It returns nil when
// both sides hold the same inputs.
func diffMissingInputs(oldMissing, newMissing []string) *MissingInputsChange {
	oldSet := map[string]bool{}
	for _, m := range oldMissing {
		oldSet[m] = true
	}
	newSet := map[string]bool{}
	for _, m := range newMissing {
		newSet[m] = true
	}
	change := &MissingInputsChange{Old: []string{}, New: []string{}}
	for _, k := range sortedKeys(oldSet) {
		change.Old = append(change.Old, k)
		if !newSet[k] {
			change.Removed = append(change.Removed, k)
		}
	}
	for _, k := range sortedKeys(newSet) {
		change.New = append(change.New, k)
		if !oldSet[k] {
			change.Added = append(change.Added, k)
		}
	}
	if len(change.Added) == 0 && len(change.Removed) == 0 {
		return nil
	}
	return change
}

func formatSet(items []string) string {
	return "[" + strings.Join(items, ", ") + "]"
}

func testsByName(tests []rpfile.TestCase) map[string]rpfile.TestCase {
	out := make(map[string]rpfile.TestCase, len(tests))
	for _, tc := range tests {
		out[tc.Name] = tc
	}
	return out
}

func sameTestBody(a, b rpfile.TestCase) bool {
	return a.AsOf == b.AsOf && a.Expect == b.Expect && reflect.DeepEqual(a.Given, b.Given)
}

func sortedKeys[V any](m map[string]V) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

// structuralLines reports added/removed/changed declarations. Values are
// rendered with %v so a reviewer sees exactly which field moved.
func structuralLines(oldDoc, newDoc *rpfile.Document) []string {
	var lines []string
	o, n := oldDoc.Rulepack, newDoc.Rulepack
	if o.Effective.From != n.Effective.From || !reflect.DeepEqual(o.Effective.To, n.Effective.To) {
		lines = append(lines, fmt.Sprintf("EFFECTIVE: %s..%s -> %s..%s",
			o.Effective.From, deref(o.Effective.To), n.Effective.From, deref(n.Effective.To)))
	}
	if o.Version != n.Version {
		lines = append(lines, fmt.Sprintf("VERSION: %s -> %s", o.Version, n.Version))
	}
	if o.Status != n.Status {
		lines = append(lines, fmt.Sprintf("STATUS: %s -> %s", o.Status, n.Status))
	}

	for _, field := range []struct{ name, before, after string }{
		{"JURISDICTION", o.Jurisdiction, n.Jurisdiction},
		{"AUTHORITY", o.Authority, n.Authority},
		{"REVIEW_DUE", oldDoc.ReviewDue, newDoc.ReviewDue},
		{"REVIEW_BY", oldDoc.ReviewBy, newDoc.ReviewBy},
	} {
		if field.before != field.after {
			lines = append(lines, fmt.Sprintf("%s: %q -> %q", field.name, field.before, field.after))
		}
	}
	lines = append(lines, diffByID("SOURCE", oldDoc.Sources, newDoc.Sources,
		func(v rpfile.SourceMetadata) string { return v.ID },
		func(v rpfile.SourceMetadata) string {
			return fmt.Sprintf("title=%q url=%q retrieved=%q snapshot_sha256=%q", v.Title, v.URL, v.Retrieved, v.SnapshotSHA256)
		})...)
	lines = append(lines, diffByID("INPUT", o.Inputs, n.Inputs,
		func(v engine.InputSpec) string { return v.ID },
		func(v engine.InputSpec) string {
			return fmt.Sprintf("type=%s currency=%s values=%v mutable=%v ask=%q", v.Type, v.Currency, v.Values, v.Mutable, v.Ask)
		})...)
	lines = append(lines, diffByID("PARAMETER", o.Parameters, n.Parameters,
		func(v engine.ParameterSpec) string { return v.ID },
		func(v engine.ParameterSpec) string {
			return fmt.Sprintf("type=%s currency=%s values=%v source=%s clause=%s", v.Type, v.Currency, v.Values, v.Source, v.Clause)
		})...)
	lines = append(lines, diffByID("DERIVED", o.Derived, n.Derived,
		func(v engine.DerivedSpec) string { return v.ID },
		func(v engine.DerivedSpec) string { return fmt.Sprintf("expr=%q", v.Expr) })...)
	lines = append(lines, diffByID("CRITERION", o.Criteria, n.Criteria,
		func(v engine.Criterion) string { return v.ID },
		func(v engine.Criterion) string {
			return fmt.Sprintf("kind=%s when=%q source=%s clause=%s reason_key=%q description=%q text_key=%q", v.Kind, v.When, v.Source, v.Clause, v.ReasonKey, v.Description, v.TextKey)
		})...)
	lines = append(lines, diffByID("INTERACTION", o.Interactions, n.Interactions,
		func(v engine.Interaction) string {
			if v.CriterionID != "" {
				return fmt.Sprintf("%s %q criterion=%q", v.Type, v.SchemeID, v.CriterionID)
			}
			return fmt.Sprintf("%s %q", v.Type, v.SchemeID)
		},
		func(v engine.Interaction) string { return fmt.Sprintf("note=%q", v.Note) })...)
	return lines
}

func deref(s *string) string {
	if s == nil {
		return "open"
	}
	return *s
}

func diffByID[T any](label string, oldItems, newItems []T, id func(T) string, describe func(T) string) []string {
	oldByID := map[string]T{}
	for _, v := range oldItems {
		oldByID[id(v)] = v
	}
	newByID := map[string]T{}
	for _, v := range newItems {
		newByID[id(v)] = v
	}
	var lines []string
	for _, k := range sortedKeys(oldByID) {
		nv, ok := newByID[k]
		if !ok {
			lines = append(lines, fmt.Sprintf("REMOVED %s %s (%s)", label, k, describe(oldByID[k])))
		} else if describe(oldByID[k]) != describe(nv) {
			lines = append(lines, fmt.Sprintf("CHANGED %s %s: %s -> %s", label, k, describe(oldByID[k]), describe(nv)))
		}
	}
	for _, k := range sortedKeys(newByID) {
		if _, ok := oldByID[k]; !ok {
			lines = append(lines, fmt.Sprintf("ADDED %s %s (%s)", label, k, describe(newByID[k])))
		}
	}
	return lines
}
