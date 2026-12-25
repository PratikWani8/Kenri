//go:build js && wasm

package main

import (
	"syscall/js"

	"github.com/SynthReaper/Kenri/packages/engine/wasmbridge"
)

func optionalArgString(args []js.Value, index int) string {
	if len(args) <= index || args[index].IsUndefined() || args[index].IsNull() {
		return ""
	}
	return args[index].String()
}

func main() {
	js.Global().Set("kenriEvaluate", js.FuncOf(func(_ js.Value, args []js.Value) any {
		if len(args) < 3 {
			return wasmbridge.MarshalError("expected (rulepackJson, inputsJson, asOf[, optionsJson])")
		}
		return wasmbridge.EvalJSON(
			args[0].String(),
			args[1].String(),
			args[2].String(),
			optionalArgString(args, 3),
		)
	}))

	js.Global().Set("kenriScreen", js.FuncOf(func(_ js.Value, args []js.Value) any {
		if len(args) < 4 {
			return wasmbridge.MarshalError("expected (rulepacksJson, jurisdiction, inputsJson, asOf[, optionsJson])")
		}
		return wasmbridge.ScreenJSON(
			args[0].String(),
			args[1].String(),
			args[2].String(),
			args[3].String(),
			optionalArgString(args, 4),
			false,
		)
	}))

	js.Global().Set("kenriScreenExplicit", js.FuncOf(func(_ js.Value, args []js.Value) any {
		if len(args) < 4 {
			return wasmbridge.MarshalError("expected (rulepacksJson, jurisdiction, inputsJson, asOf[, optionsJson])")
		}
		return wasmbridge.ScreenJSON(
			args[0].String(),
			args[1].String(),
			args[2].String(),
			args[3].String(),
			optionalArgString(args, 4),
			true,
		)
	}))

	js.Global().Set("kenriSimulate", js.FuncOf(func(_ js.Value, args []js.Value) any {
		if len(args) < 4 {
			return wasmbridge.MarshalError("expected (rulepackJson, inputsJson, from, to[, step])")
		}
		return wasmbridge.SimulateJSON(
			args[0].String(),
			args[1].String(),
			args[2].String(),
			args[3].String(),
			optionalArgString(args, 4),
		)
	}))

	select {}
}
