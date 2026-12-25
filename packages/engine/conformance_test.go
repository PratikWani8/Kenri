package engine

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"
)

type conformanceHint struct {
	Field  string `json:"field"`
	Change string `json:"change"`
	Value  any    `json:"value"`
}

type conformanceFile struct {
	Version  string    `json:"version"`
	Rulepack *Rulepack `json:"rulepack"`
	Vectors  []struct {
		Name     string `json:"name"`
		SchemeID string `json:"scheme_id"`
		AsOf     string `json:"as_of"`
		Inputs   Inputs `json:"inputs"`
		Options  struct {
			IncludeHints bool `json:"include_hints"`
		} `json:"options"`
		ExpectedOutcome        string            `json:"expected_outcome"`
		ExpectedMissingInputs  []string          `json:"expected_missing_inputs"`
		ExpectedHints          []conformanceHint `json:"expected_hints"`
		ExpectedError          string            `json:"expected_error"`
		ExpectedRulepackDigest string            `json:"expected_rulepack_digest"`
		ExpectedDecisionDigest string            `json:"expected_decision_digest"`
	} `json:"vectors"`
	Simulations []struct {
		Name                       string   `json:"name"`
		From                       string   `json:"from"`
		To                         string   `json:"to"`
		Step                       string   `json:"step"`
		Inputs                     Inputs   `json:"inputs"`
		ExpectedUpcomingCliffDates []string `json:"expected_upcoming_cliff_dates"`
		ExpectedRetroactiveCliffs  []string `json:"expected_retroactive_cliff_dates"`
		ExpectedStartOutcome       string   `json:"expected_start_outcome"`
		ExpectedEndOutcome         string   `json:"expected_end_outcome"`
	} `json:"simulations"`
}

func runConformanceSuite(t *testing.T, path string) {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read conformance vectors: %v", err)
	}

	var cf conformanceFile
	if err := json.Unmarshal(raw, &cf); err != nil {
		t.Fatalf("parse conformance vectors: %v", err)
	}
	if cf.Rulepack == nil {
		t.Fatal("missing shared rulepack")
	}
	if len(cf.Vectors) == 0 && len(cf.Simulations) == 0 {
		t.Fatal("no conformance vectors or simulations found")
	}

	for _, v := range cf.Vectors {
		t.Run(v.Name, func(t *testing.T) {
			if v.SchemeID != cf.Rulepack.ID {
				t.Fatalf("scheme ID mismatch: %s", v.SchemeID)
			}

			dec, err := Evaluate(
				cf.Rulepack,
				v.Inputs,
				v.AsOf,
				Options{IncludeHints: v.Options.IncludeHints},
			)
			if v.ExpectedError != "" {
				if err == nil || !strings.Contains(err.Error(), v.ExpectedError) {
					t.Fatalf("expected error containing %q, got %v", v.ExpectedError, err)
				}
				return
			}
			if err != nil {
				t.Fatalf("evaluate failed: %v", err)
			}

			if v.ExpectedMissingInputs == nil {
				t.Fatal("missing expected_missing_inputs")
			}
			if v.ExpectedRulepackDigest == "" || v.ExpectedDecisionDigest == "" {
				t.Fatal("missing expected digest")
			}
			if string(dec.Outcome) != v.ExpectedOutcome {
				t.Errorf("outcome: expected %s, got %s", v.ExpectedOutcome, dec.Outcome)
			}
			if !reflect.DeepEqual(dec.MissingInputs, v.ExpectedMissingInputs) {
				t.Errorf("missing_inputs: expected %#v, got %#v", v.ExpectedMissingInputs, dec.MissingInputs)
			}
			if dec.RulepackDigest != v.ExpectedRulepackDigest {
				t.Errorf("rulepack_digest: expected %s, got %s", v.ExpectedRulepackDigest, dec.RulepackDigest)
			}
			if dec.DecisionDigest != v.ExpectedDecisionDigest {
				t.Errorf("decision_digest: expected %s, got %s", v.ExpectedDecisionDigest, dec.DecisionDigest)
			}
			if len(v.ExpectedHints) > 0 {
				if len(dec.Hints) != len(v.ExpectedHints) {
					t.Fatalf("hints count: expected %d, got %d (%+v)", len(v.ExpectedHints), len(dec.Hints), dec.Hints)
				}
				for i, want := range v.ExpectedHints {
					got := dec.Hints[i]
					if got.Field != want.Field || got.Change != want.Change {
						t.Errorf("hint[%d]: expected %+v, got %+v", i, want, got)
					}
					wantNum, wantOk := toInt64(want.Value)
					gotNum, gotOk := toInt64(got.Value)
					if !wantOk || !gotOk || wantNum != gotNum {
						t.Errorf("hint[%d] value: expected %#v, got %#v", i, want.Value, got.Value)
					}
				}
			}
		})
	}

	for _, simSpec := range cf.Simulations {
		t.Run("sim/"+simSpec.Name, func(t *testing.T) {
			sim, err := Simulate(cf.Rulepack, simSpec.Inputs, simSpec.From, simSpec.To, simSpec.Step)
			if err != nil {
				t.Fatalf("simulate failed: %v", err)
			}
			if len(sim.Points) == 0 {
				t.Fatal("simulation returned 0 points")
			}
			if string(sim.Points[0].Outcome) != simSpec.ExpectedStartOutcome {
				t.Errorf("start outcome: expected %s, got %s", simSpec.ExpectedStartOutcome, sim.Points[0].Outcome)
			}
			last := sim.Points[len(sim.Points)-1]
			if string(last.Outcome) != simSpec.ExpectedEndOutcome {
				t.Errorf("end outcome: expected %s, got %s", simSpec.ExpectedEndOutcome, last.Outcome)
			}
			if !reflect.DeepEqual(sim.UpcomingCliffDates, simSpec.ExpectedUpcomingCliffDates) {
				t.Errorf("upcoming_cliff_dates: expected %#v, got %#v", simSpec.ExpectedUpcomingCliffDates, sim.UpcomingCliffDates)
			}
			if !reflect.DeepEqual(sim.RetroactiveCliffDates, simSpec.ExpectedRetroactiveCliffs) {
				t.Errorf("retroactive_cliff_dates: expected %#v, got %#v", simSpec.ExpectedRetroactiveCliffs, sim.RetroactiveCliffDates)
			}
		})
	}
}

func TestConformanceSuites(t *testing.T) {
	paths, err := filepath.Glob(filepath.Join("..", "..", "spec", "conformance", "*.json"))
	if err != nil {
		t.Fatal(err)
	}
	sort.Strings(paths)
	if len(paths) < 4 {
		t.Fatalf("expected v0 + v1 conformance fixtures, got %v", paths)
	}
	for _, path := range paths {
		t.Run(filepath.Base(path), func(t *testing.T) {
			runConformanceSuite(t, path)
		})
	}
}
