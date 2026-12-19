export interface WasmDecision {
  scheme_id: string;
  version: string;
  status: string;
  as_of: string;
  outcome: "eligible" | "ineligible" | "needs_info" | "not_in_force";
  missing_inputs: string[];
  criteria: Array<{ id: string; result: 0 | 1 | 2 }>;
  assurance: string;
  rulepack_digest: string;
  decision_digest: string;
}

declare global {
  interface Window {
    Go?: new () => { importObject: WebAssembly.Imports; run(instance: WebAssembly.Instance): void };
    kenriEvaluate?: (rulepackJson: string, inputsJson: string, asOf: string) => string;
  }
}

let wasmReady: Promise<boolean> | null = null;

/**
 * Lazy-loads kenri.wasm on demand (ADR-0001/ADR-0002). Returns false if WASM
 * assets are unavailable so callers can show an explicit error.
 */
export async function ensureWasmEngine(): Promise<boolean> {
  if (typeof window === "undefined") return false;
  if (typeof window.kenriEvaluate === "function") return true;
  if (wasmReady) return wasmReady;

  wasmReady = (async () => {
    try {
      if (!window.Go) return false;
      const go = new window.Go();
      const resp = await fetch("/kenri.wasm");
      if (!resp.ok) return false;
      const bytes = await resp.arrayBuffer();
      const { instance } = await WebAssembly.instantiate(bytes, go.importObject);
      void go.run(instance);
      return typeof window.kenriEvaluate === "function";
    } catch {
      return false;
    }
  })();
  const ready = await wasmReady;
  if (!ready) wasmReady = null;
  return ready;
}

/**
 * Evaluates a rulepack locally via window.kenriEvaluate without any network I/O.
 * Returns null if the WASM engine is unavailable or returns an invalid payload.
 */
export function evaluateWithWasm(
  rulepack: unknown,
  answers: Record<string, unknown>,
  asOf: string,
): WasmDecision | null {
  if (typeof window === "undefined" || typeof window.kenriEvaluate !== "function") {
    return null;
  }
  try {
    const raw = window.kenriEvaluate(
      JSON.stringify(rulepack),
      JSON.stringify(answers),
      asOf,
    );
    const parsed = JSON.parse(raw) as WasmDecision;
    if (!parsed || typeof parsed !== "object" || typeof parsed.outcome !== "string") {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}
