package wasmbridge

import (
	"encoding/json"

	"github.com/SynthReaper/Kenri/packages/engine"
)

type wasmOptions struct {
	IncludeHints bool              `json:"include_hints"`
	Provenances  map[string]string `json:"provenances"`
}

// MarshalError formats a JSON {"error": msg} payload for WASM boundaries.
func MarshalError(msg string) string {
	out, err := json.Marshal(map[string]string{"error": msg})
	if err != nil {
		return `{"error":"serialization failed"}`
	}
	return string(out)
}

func parseOptionsJSON(raw string) (engine.Options, error) {
	if raw == "" {
		return engine.Options{}, nil
	}
	var opts wasmOptions
	if err := json.Unmarshal([]byte(raw), &opts); err != nil {
		return engine.Options{}, err
	}
	return engine.Options{
		IncludeHints: opts.IncludeHints,
		Provenances:  opts.Provenances,
	}, nil
}

// EvalJSON evaluates a serialized Rulepack against serialized Inputs at asOf.
func EvalJSON(rulepackJSON, inputsJSON, asOf, optionsJSON string) string {
	var rp engine.Rulepack
	if err := json.Unmarshal([]byte(rulepackJSON), &rp); err != nil {
		return MarshalError("invalid rulepack json")
	}
	var in engine.Inputs
	if err := json.Unmarshal([]byte(inputsJSON), &in); err != nil {
		return MarshalError("invalid inputs json")
	}
	opts, err := parseOptionsJSON(optionsJSON)
	if err != nil {
		return MarshalError("invalid options json")
	}
	dec, err := engine.Evaluate(&rp, in, asOf, opts)
	if err != nil {
		return MarshalError(err.Error())
	}
	out, err := json.Marshal(dec)
	if err != nil {
		return MarshalError("failed to serialize decision")
	}
	return string(out)
}

func unmarshalRulepacks(rulepacksJSON string) ([]*engine.Rulepack, string) {
	var rps []*engine.Rulepack
	if err := json.Unmarshal([]byte(rulepacksJSON), &rps); err != nil {
		return nil, MarshalError("invalid rulepacks json")
	}
	for _, rp := range rps {
		if rp == nil {
			return nil, MarshalError("rulepack entry must not be null")
		}
	}
	return rps, ""
}

// ScreenJSON screens serialized Rulepacks against serialized Inputs.
func ScreenJSON(rulepacksJSON, jurisdiction, inputsJSON, asOf, optionsJSON string, explicitOnly bool) string {
	rps, errJSON := unmarshalRulepacks(rulepacksJSON)
	if errJSON != "" {
		return errJSON
	}
	var in engine.Inputs
	if err := json.Unmarshal([]byte(inputsJSON), &in); err != nil {
		return MarshalError("invalid inputs json")
	}
	opts, err := parseOptionsJSON(optionsJSON)
	if err != nil {
		return MarshalError("invalid options json")
	}
	var decisions []engine.Decision
	if explicitOnly {
		decisions, err = engine.ScreenExplicitList(rps, jurisdiction, in, asOf, opts)
	} else {
		decisions, err = engine.BuildSchemeIndex(rps).Screen(jurisdiction, in, asOf, opts)
	}
	if err != nil {
		return MarshalError(err.Error())
	}
	out, err := json.Marshal(decisions)
	if err != nil {
		return MarshalError("failed to serialize screen decisions")
	}
	return string(out)
}

// SimulateJSON runs engine.Simulate over serialized Rulepack and Inputs JSON.
func SimulateJSON(rulepackJSON, inputsJSON, from, to, step string) string {
	var rp engine.Rulepack
	if err := json.Unmarshal([]byte(rulepackJSON), &rp); err != nil {
		return MarshalError("invalid rulepack json")
	}
	var in engine.Inputs
	if err := json.Unmarshal([]byte(inputsJSON), &in); err != nil {
		return MarshalError("invalid inputs json")
	}
	sim, err := engine.Simulate(&rp, in, from, to, step)
	if err != nil {
		return MarshalError(err.Error())
	}
	out, err := json.Marshal(sim)
	if err != nil {
		return MarshalError("failed to serialize simulation")
	}
	return string(out)
}
