export interface WasmHint {
  field: string;
  change: string;
  value: unknown;
  message_key: string;
  field2?: string;
  change2?: string;
  value2?: unknown;
}

export interface WasmEvalOptions {
  include_hints?: boolean;
  provenances?: Record<string, string>;
}

export interface WasmSimulation {
  from: string;
  to: string;
  step: string;
  points: Array<{ as_of: string; outcome: WasmDecision["outcome"] }>;
  transitions: Array<{
    date: string;
    from_outcome: WasmDecision["outcome"];
    to_outcome: WasmDecision["outcome"];
  }>;
  cliffs: Array<{
    date: string;
    timing: "retroactive" | "upcoming";
    kind: "loss" | "gain";
    from_outcome: WasmDecision["outcome"];
    to_outcome: WasmDecision["outcome"];
  }>;
  retroactive_cliff_dates: string[];
  upcoming_cliff_dates: string[];
}

export interface WasmDecision {
  scheme_id: string;
  version: string;
  status: string;
  as_of: string;
  outcome: "eligible" | "ineligible" | "needs_info" | "not_in_force";
  missing_inputs: string[];
  criteria: Array<{ id: string; kind?: string; result: 0 | 1 | 2 }>;
  hints?: WasmHint[];
  assurance: string;
  rulepack_digest: string;
  decision_digest: string;
}

declare global {
  interface Window {
    Go?: new () => { importObject: WebAssembly.Imports; run(instance: WebAssembly.Instance): void };
    kenriEvaluate?: (
      rulepackJson: string,
      inputsJson: string,
      asOf: string,
      optionsJson?: string,
    ) => string;
    kenriScreen?: (
      rulepacksJson: string,
      jurisdiction: string,
      inputsJson: string,
      asOf: string,
      optionsJson?: string,
    ) => string;
    kenriSimulate?: (
      rulepackJson: string,
      inputsJson: string,
      from: string,
      to: string,
      step?: string,
    ) => string;
  }
}

export type WasmFailureReason =
  | "ssr"
  | "missing_go_runtime"
  | "network"
  | "mime"
  | "integrity"
  | "instantiate"
  | "missing_entrypoint";

export interface WasmLoadResult {
  ok: boolean;
  reason?: WasmFailureReason;
  detail?: string;
}

export interface WasmLoadOptions {
  expectedSha256?: string;
  fetchImpl?: typeof fetch;
}

let wasmLoadPromise: Promise<WasmLoadResult> | null = null;
let lastWasmLoadResult: WasmLoadResult | null = null;

function readConfiguredWasmSha256(options?: WasmLoadOptions): string | undefined {
  const explicit = options?.expectedSha256?.trim();
  if (explicit) return explicit.toLowerCase();
  const envVal =
    typeof process !== "undefined" ? process.env?.NEXT_PUBLIC_KENRI_WASM_SHA256?.trim() : undefined;
  return envVal ? envVal.toLowerCase() : undefined;
}

async function computeSha256Hex(buffer: ArrayBuffer): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", buffer);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Returns the most recent loadWasmEngine() result, if any. */
export function getLastWasmLoadResult(): WasmLoadResult | null {
  return lastWasmLoadResult;
}

/**
 * Lazy-loads kenri.wasm on demand (ADR-0001/ADR-0002) and returns a structured
 * outcome distinguishing network, MIME, integrity, runtime, and instantiation failures.
 */
export async function loadWasmEngine(options?: WasmLoadOptions): Promise<WasmLoadResult> {
  if (typeof window === "undefined") {
    return { ok: false, reason: "ssr", detail: "WASM engine is only available in the browser." };
  }
  if (typeof window.kenriEvaluate === "function") {
    const ok: WasmLoadResult = { ok: true };
    lastWasmLoadResult = ok;
    return ok;
  }

  const useCache = !options?.fetchImpl && options?.expectedSha256 === undefined;
  if (useCache && wasmLoadPromise) return wasmLoadPromise;

  const attempt = (async (): Promise<WasmLoadResult> => {
    if (!window.Go) {
      return {
        ok: false,
        reason: "missing_go_runtime",
        detail: "Go WASM runtime (wasm_exec.js) is not loaded.",
      };
    }

    const fetchFn = options?.fetchImpl ?? fetch;
    let resp: Response;
    try {
      resp = await fetchFn("/kenri.wasm");
    } catch (err) {
      return {
        ok: false,
        reason: "network",
        detail: err instanceof Error ? err.message : "Failed to fetch /kenri.wasm.",
      };
    }
    if (!resp.ok) {
      return {
        ok: false,
        reason: "network",
        detail: `/kenri.wasm returned HTTP ${resp.status}.`,
      };
    }

    const contentType = resp.headers?.get("content-type")?.trim().toLowerCase() ?? "";
    if (contentType && !contentType.includes("application/wasm")) {
      return {
        ok: false,
        reason: "mime",
        detail: `Unexpected Content-Type for /kenri.wasm: ${contentType}.`,
      };
    }

    let bytes: ArrayBuffer;
    try {
      bytes = await resp.arrayBuffer();
    } catch (err) {
      return {
        ok: false,
        reason: "network",
        detail: err instanceof Error ? err.message : "Failed to read /kenri.wasm body.",
      };
    }

    const expectedSha256 = readConfiguredWasmSha256(options);
    if (expectedSha256) {
      if (!/^[0-9a-f]{64}$/.test(expectedSha256)) {
        return {
          ok: false,
          reason: "integrity",
          detail: "Configured WASM SHA-256 digest is not a valid 64-character hex string.",
        };
      }
      const actualSha256 = await computeSha256Hex(bytes);
      if (actualSha256 !== expectedSha256) {
        return {
          ok: false,
          reason: "integrity",
          detail: `SHA-256 mismatch for /kenri.wasm: expected ${expectedSha256}, got ${actualSha256}.`,
        };
      }
    }

    try {
      const go = new window.Go();
      const { instance } = await WebAssembly.instantiate(bytes, go.importObject);
      void go.run(instance);
    } catch (err) {
      return {
        ok: false,
        reason: "instantiate",
        detail: err instanceof Error ? err.message : "Failed to instantiate /kenri.wasm.",
      };
    }

    if (typeof window.kenriEvaluate !== "function") {
      return {
        ok: false,
        reason: "missing_entrypoint",
        detail: "kenri.wasm loaded but did not register window.kenriEvaluate.",
      };
    }
    return { ok: true };
  })();

  if (useCache) wasmLoadPromise = attempt;
  const result = await attempt;
  lastWasmLoadResult = result;
  if (useCache && !result.ok) wasmLoadPromise = null;
  return result;
}

/**
 * Lazy-loads kenri.wasm on demand (ADR-0001/ADR-0002). Returns false if WASM
 * assets are unavailable so callers can inspect getLastWasmLoadResult() or
 * call loadWasmEngine() directly for structured failure reasons.
 */
export async function ensureWasmEngine(options?: WasmLoadOptions): Promise<boolean> {
  const result = await loadWasmEngine(options);
  return result.ok;
}

/**
 * Evaluates a rulepack locally via window.kenriEvaluate without any network I/O.
 * Returns null if the WASM engine is unavailable or returns an invalid payload.
 */
export function evaluateWithWasm(
  rulepack: unknown,
  answers: Record<string, unknown>,
  asOf: string,
  options?: WasmEvalOptions,
): WasmDecision | null {
  if (typeof window === "undefined" || typeof window.kenriEvaluate !== "function") {
    return null;
  }
  try {
    const raw = window.kenriEvaluate(
      JSON.stringify(rulepack),
      JSON.stringify(answers),
      asOf,
      options ? JSON.stringify(options) : undefined,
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

/**
 * Screens multiple rulepacks locally via window.kenriScreen without any network I/O.
 * Returns null if the WASM engine is unavailable or returns an invalid payload.
 */
export function screenWithWasm(
  rulepacks: unknown[],
  jurisdiction: string,
  answers: Record<string, unknown>,
  asOf: string,
  options?: WasmEvalOptions,
): WasmDecision[] | null {
  if (typeof window === "undefined" || typeof window.kenriScreen !== "function") {
    return null;
  }
  try {
    const raw = window.kenriScreen(
      JSON.stringify(rulepacks),
      jurisdiction,
      JSON.stringify(answers),
      asOf,
      options ? JSON.stringify(options) : undefined,
    );
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      return null;
    }
    return parsed as WasmDecision[];
  } catch {
    return null;
  }
}

/**
 * Simulates a rulepack over [from, to] via window.kenriSimulate without network I/O.
 * Returns null if the WASM engine is unavailable or returns an error/invalid payload.
 */
export function simulateWithWasm(
  rulepack: unknown,
  answers: Record<string, unknown>,
  from: string,
  to: string,
  step = "1d",
): WasmSimulation | null {
  if (typeof window === "undefined" || typeof window.kenriSimulate !== "function") {
    return null;
  }
  try {
    const raw = window.kenriSimulate(
      JSON.stringify(rulepack),
      JSON.stringify(answers),
      from,
      to,
      step,
    );
    const parsed = JSON.parse(raw) as WasmSimulation & { error?: string };
    if (!parsed || typeof parsed !== "object" || typeof parsed.error === "string" || !Array.isArray(parsed.points)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}
