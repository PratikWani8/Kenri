package wasmbridge

import (
	"encoding/json"
	"reflect"
	"testing"

	"github.com/SynthReaper/Kenri/packages/engine"
)

func sampleRulepackForWasmTest() *engine.Rulepack {
	toDate := "2027-12-31"
	return &engine.Rulepack{
		SchemaVersion: 1,
		ID:            "test.scheme.wasm",
		Version:       "1.0.0",
		Status:        "draft",
		Jurisdiction:  "us",
		Authority:     "Test Authority",
		Effective:     engine.EffectiveInterval{From: "2025-01-01", To: &toDate},
		Inputs: []engine.InputSpec{
			{ID: "income", Type: "int"},
		},
		Parameters: []engine.ParameterSpec{
			{
				ID:     "cap",
				Type:   "int",
				Source: "s1",
				Clause: "c1",
				Values: []engine.ParameterValue{
					{From: "2025-01-01", To: "2026-06-30", Value: 1000},
				},
			},
		},
		Criteria: []engine.Criterion{
			{ID: "below_cap", Kind: "require", Source: "s1", Clause: "c1", When: "income <= cap"},
		},
	}
}

func TestParseOptionsForwardsProvenancesAndHints(t *testing.T) {
	opts, err := parseOptionsJSON(`{"include_hints":true,"provenances":{"income":"verified"}}`)
	if err != nil {
		t.Fatal(err)
	}
	if !opts.IncludeHints {
		t.Fatal("expected IncludeHints to be true")
	}
	if opts.Provenances["income"] != "verified" {
		t.Fatalf("expected income provenance verified, got %+v", opts.Provenances)
	}

	rpBytes, err := json.Marshal(sampleRulepackForWasmTest())
	if err != nil {
		t.Fatal(err)
	}
	raw := EvalJSON(string(rpBytes), `{"income":500}`, "2026-06-15", `{"provenances":{"income":"verified"}}`)
	var dec engine.Decision
	if err := json.Unmarshal([]byte(raw), &dec); err != nil {
		t.Fatal(err)
	}
	if dec.Assurance != engine.AssuranceVerified {
		t.Fatalf("expected assurance %q, got %q", engine.AssuranceVerified, dec.Assurance)
	}
}

func TestSimulateJSONMatchesEngineSimulateAndReturnsErrorJSON(t *testing.T) {
	rp := sampleRulepackForWasmTest()
	rpBytes, err := json.Marshal(rp)
	if err != nil {
		t.Fatal(err)
	}
	in := engine.Inputs{"income": 500}
	inBytes, err := json.Marshal(in)
	if err != nil {
		t.Fatal(err)
	}

	expected, err := engine.Simulate(rp, in, "2026-06-29", "2026-07-02", "1d")
	if err != nil {
		t.Fatal(err)
	}

	raw := SimulateJSON(string(rpBytes), string(inBytes), "2026-06-29", "2026-07-02", "1d")
	var got engine.Simulation
	if err := json.Unmarshal([]byte(raw), &got); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got, expected) {
		t.Fatalf("SimulateJSON mismatch:\ngot:  %+v\nwant: %+v", got, expected)
	}

	for _, rawErr := range []string{
		SimulateJSON("{bad", `{}`, "2026-06-01", "2026-06-02", "1d"),
		SimulateJSON(string(rpBytes), "{bad", "2026-06-01", "2026-06-02", "1d"),
		SimulateJSON(string(rpBytes), `{"income":500}`, "2026-07-02", "2026-06-01", "1d"),
	} {
		var errObj map[string]string
		if err := json.Unmarshal([]byte(rawErr), &errObj); err != nil {
			t.Fatalf("expected valid JSON error object, got %q: %v", rawErr, err)
		}
		if errObj["error"] == "" {
			t.Fatalf("expected non-empty error field, got %q", rawErr)
		}
	}
}
