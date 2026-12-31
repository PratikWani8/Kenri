import type { WasmDecision } from "./wasm-engine.ts";

export type DiffSection = "effective" | "inputs" | "parameters" | "derived" | "criteria";
export type DiffChangeKind = "added" | "removed" | "modified";

export interface RulepackDiffItem {
  section: DiffSection;
  id: string;
  kind: DiffChangeKind;
  changedFields: string[];
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
}

export interface RulepackDiffResult {
  items: RulepackDiffItem[];
  addedCount: number;
  removedCount: number;
  modifiedCount: number;
  totalChanges: number;
}

export interface SimulationPersona {
  id: string;
  label: string;
  labelKey?: string;
  source: "test_case" | "synthetic";
  asOf: string;
  inputs: Record<string, unknown>;
}

export type OutcomeTransitionKind =
  | "eligible_to_ineligible"
  | "ineligible_to_eligible"
  | "needs_info_to_eligible"
  | "eligible_to_needs_info"
  | "other_change"
  | "unchanged";

export interface PersonaImpactRow {
  persona: SimulationPersona;
  activeOutcome?: WasmDecision["outcome"];
  draftOutcome?: WasmDecision["outcome"];
  transition: OutcomeTransitionKind;
  changedCriteriaIds: string[];
  activeMissingInputs: string[];
  draftMissingInputs: string[];
  activeError?: RulepackDiffError;
  draftError?: RulepackDiffError;
}

export interface RulepackDiffError {
  category: "compile" | "evaluate" | "wasm_unavailable" | "invalid_spec";
  side: "active" | "draft";
  criterionId?: string;
  message: string;
  context: string;
}

export interface ImpactSummary {
  eligibleToIneligible: number;
  ineligibleToEligible: number;
  needsInfoToEligible: number;
  eligibleToNeedsInfo: number;
  otherChanged: number;
  unchanged: number;
  errors: number;
}

export interface RulepackImpactReport {
  diff: RulepackDiffResult;
  rows: PersonaImpactRow[];
  summary: ImpactSummary;
  errors: RulepackDiffError[];
}

export type RulepackEvaluator = (
  rulepack: Record<string, unknown>,
  inputs: Record<string, unknown>,
  asOf: string,
) => { ok: true; decision: WasmDecision } | { ok: false; error: RulepackDiffError };

const DIFF_SECTIONS: readonly Exclude<DiffSection, "effective">[] = ["inputs", "parameters", "derived", "criteria"];

function hasRulepack(spec: Record<string, unknown> | null | undefined): spec is Record<string, unknown> {
  return isRecord(spec) && Object.keys(spec).length > 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`;
}

function indexById(spec: Record<string, unknown> | null | undefined, section: DiffSection): Map<string, Record<string, unknown>> {
  const map = new Map<string, Record<string, unknown>>();
  if (!spec || !Array.isArray(spec[section])) return map;
  for (const entry of spec[section] as unknown[]) {
    if (!isRecord(entry)) continue;
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    if (id) map.set(id, entry);
  }
  return map;
}

/**
 * Computes structural differences between an active and draft rulepack spec
 * across inputs, parameters, derived expressions, and criteria.
 */
export function diffRulepacks(
  active: Record<string, unknown> | null | undefined,
  draft: Record<string, unknown> | null | undefined,
): RulepackDiffResult {
  const items: RulepackDiffItem[] = [];
  let addedCount = 0;
  let removedCount = 0;
  let modifiedCount = 0;

  const activeEff = hasRulepack(active) && isRecord(active.effective) ? active.effective : undefined;
  const draftEff = hasRulepack(draft) && isRecord(draft.effective) ? draft.effective : undefined;
  if (activeEff || draftEff) {
    if (!activeEff && draftEff) {
      addedCount += 1;
      items.push({ section: "effective", id: "effective", kind: "added", changedFields: Object.keys(draftEff).sort(), after: draftEff });
    } else if (activeEff && !draftEff) {
      removedCount += 1;
      items.push({ section: "effective", id: "effective", kind: "removed", changedFields: Object.keys(activeEff).sort(), before: activeEff });
    } else if (activeEff && draftEff) {
      const keys = [...new Set([...Object.keys(activeEff), ...Object.keys(draftEff)])].sort();
      const changedFields = keys.filter((k) => stableStringify(activeEff[k]) !== stableStringify(draftEff[k]));
      if (changedFields.length > 0) {
        modifiedCount += 1;
        items.push({ section: "effective", id: "effective", kind: "modified", changedFields, before: activeEff, after: draftEff });
      }
    }
  }

  for (const section of DIFF_SECTIONS) {
    const activeMap = indexById(active, section);
    const draftMap = indexById(draft, section);
    const allIds = [...new Set([...activeMap.keys(), ...draftMap.keys()])].sort();

    for (const id of allIds) {
      const before = activeMap.get(id);
      const after = draftMap.get(id);
      if (!before && after) {
        addedCount += 1;
        items.push({ section, id, kind: "added", changedFields: Object.keys(after).sort(), after });
      } else if (before && !after) {
        removedCount += 1;
        items.push({ section, id, kind: "removed", changedFields: Object.keys(before).sort(), before });
      } else if (before && after) {
        const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
        const changedFields = keys.filter((k) => stableStringify(before[k]) !== stableStringify(after[k]));
        if (changedFields.length > 0) {
          modifiedCount += 1;
          items.push({ section, id, kind: "modified", changedFields, before, after });
        }
      }
    }
  }

  return {
    items,
    addedCount,
    removedCount,
    modifiedCount,
    totalChanges: addedCount + removedCount + modifiedCount,
  };
}

function defaultAsOf(spec: Record<string, unknown> | null | undefined, fallback: string): string {
  if (spec && isRecord(spec.effective)) {
    const from = spec.effective.from;
    if (typeof from === "string" && /^\d{4}-\d{2}-\d{2}$/.test(from)) {
      return from > fallback ? from : fallback;
    }
  }
  return fallback;
}

function extractTestCases(
  spec: Record<string, unknown> | null | undefined,
  prefix: string,
  fallbackAsOf: string,
  seen: Set<string>,
): SimulationPersona[] {
  if (!spec || !Array.isArray(spec.tests)) return [];
  const out: SimulationPersona[] = [];
  for (let i = 0; i < spec.tests.length; i += 1) {
    const raw = spec.tests[i];
    if (!isRecord(raw)) continue;
    const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : `test-${i + 1}`;
    const asOf = typeof raw.as_of === "string" && /^\d{4}-\d{2}-\d{2}$/.test(raw.as_of) ? raw.as_of : fallbackAsOf;
    const inputs = isRecord(raw.given) ? raw.given : {};
    const dedupeKey = `${asOf}|${stableStringify(inputs)}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push({
      id: `${prefix}-${i + 1}`,
      label: name,
      source: "test_case",
      asOf,
      inputs,
    });
  }
  return out;
}

function syntheticValue(input: Record<string, unknown>, profile: "low" | "high"): unknown {
  const type = typeof input.type === "string" ? input.type : "string";
  if (type === "bool") return profile === "high";
  if (type === "int") return profile === "low" ? 0 : 65;
  if (type === "decimal" || type === "money") return profile === "low" ? 0 : 50000;
  if (type === "date") return profile === "low" ? "2008-01-01" : "1955-01-01";
  if (type === "enum" && Array.isArray(input.values) && input.values.length > 0) {
    return profile === "low" ? input.values[0] : input.values[input.values.length - 1];
  }
  if (type.startsWith("list<")) return [];
  return profile === "low" ? "low" : "high";
}

/**
 * Collects existing rulepack test cases and generates deterministic synthetic
 * household personas strictly in-memory for client-side comparison.
 */
export function buildSyntheticPersonas(
  active: Record<string, unknown> | null | undefined,
  draft: Record<string, unknown> | null | undefined,
  todayIso: string = new Date().toISOString().slice(0, 10),
): SimulationPersona[] {
  const asOf = defaultAsOf(draft ?? active, todayIso);
  const seen = new Set<string>();
  const personas: SimulationPersona[] = [
    ...extractTestCases(active, "active-test", asOf, seen),
    ...extractTestCases(draft, "draft-test", asOf, seen),
  ];

  const mergedInputs = new Map<string, Record<string, unknown>>();
  for (const [id, spec] of indexById(active, "inputs")) mergedInputs.set(id, spec);
  for (const [id, spec] of indexById(draft, "inputs")) mergedInputs.set(id, spec);

  if (mergedInputs.size > 0) {
    const lowInputs: Record<string, unknown> = {};
    const highInputs: Record<string, unknown> = {};
    for (const [id, spec] of mergedInputs) {
      lowInputs[id] = syntheticValue(spec, "low");
      highInputs[id] = syntheticValue(spec, "high");
    }

    const candidates: SimulationPersona[] = [
      { id: "synthetic-baseline-low", label: "Baseline (low values)", labelKey: "diff.persona_low", source: "synthetic", asOf, inputs: lowInputs },
      { id: "synthetic-baseline-high", label: "Baseline (high values)", labelKey: "diff.persona_high", source: "synthetic", asOf, inputs: highInputs },
      { id: "synthetic-missing", label: "Incomplete household (missing inputs)", labelKey: "diff.persona_missing", source: "synthetic", asOf, inputs: {} },
    ];
    for (const p of candidates) {
      const key = `${p.asOf}|${stableStringify(p.inputs)}`;
      if (!seen.has(key)) {
        seen.add(key);
        personas.push(p);
      }
    }
  } else if (personas.length === 0 && (hasRulepack(active) || hasRulepack(draft))) {
    personas.push({
      id: "synthetic-missing",
      label: "Incomplete household (missing inputs)",
      labelKey: "diff.persona_missing",
      source: "synthetic",
      asOf,
      inputs: {},
    });
  }

  return personas;
}

function classifyTransition(
  from?: WasmDecision["outcome"],
  to?: WasmDecision["outcome"],
): OutcomeTransitionKind {
  if (!from || !to) return "other_change";
  if (from === to) return "unchanged";
  if (from === "eligible" && to === "ineligible") return "eligible_to_ineligible";
  if (from === "ineligible" && to === "eligible") return "ineligible_to_eligible";
  if (from === "needs_info" && to === "eligible") return "needs_info_to_eligible";
  if (from === "eligible" && to === "needs_info") return "eligible_to_needs_info";
  return "other_change";
}

function findChangedCriteriaIds(
  active?: WasmDecision,
  draft?: WasmDecision,
): string[] {
  const aMap = new Map<string, number>();
  const dMap = new Map<string, number>();
  for (const c of active?.criteria ?? []) aMap.set(c.id, c.result);
  for (const c of draft?.criteria ?? []) dMap.set(c.id, c.result);
  const allIds = [...new Set([...aMap.keys(), ...dMap.keys()])].sort();
  return allIds.filter((id) => aMap.get(id) !== dMap.get(id));
}

function extractCriterionIdFromError(message: string): string | undefined {
  const match = /criterion(?:\s+id)?\s+"([^"]+)"/i.exec(message);
  return match?.[1];
}

/**
 * Creates the default client-side evaluator backed exclusively by
 * window.kenriEvaluate (zero network requests).
 */
export function createWasmRulepackEvaluator(): RulepackEvaluator {
  return (rulepack, inputs, asOf) => {
    if (typeof window === "undefined" || typeof window.kenriEvaluate !== "function") {
      return {
        ok: false,
        error: {
          category: "wasm_unavailable",
          side: "draft",
          message: "kenri.wasm evaluator is not loaded in this browser tab.",
          context: `as_of=${asOf}`,
        },
      };
    }
    let raw: string;
    try {
      raw = window.kenriEvaluate(JSON.stringify(rulepack), JSON.stringify(inputs), asOf);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "WASM evaluation threw an error.";
      return {
        ok: false,
        error: {
          category: "evaluate",
          side: "draft",
          criterionId: extractCriterionIdFromError(msg),
          message: msg,
          context: `as_of=${asOf}`,
        },
      };
    }
    let parsed: (Partial<WasmDecision> & { error?: unknown }) | null = null;
    try {
      parsed = JSON.parse(raw) as Partial<WasmDecision> & { error?: unknown };
    } catch {
      return {
        ok: false,
        error: {
          category: "evaluate",
          side: "draft",
          message: "WASM evaluator returned malformed JSON.",
          context: `as_of=${asOf}`,
        },
      };
    }
    if (typeof parsed?.error === "string" && parsed.error.trim()) {
      const msg = parsed.error.trim();
      const isRuntime = /must evaluate to bool|division by zero|overflow|missing input|invalid input/i.test(msg);
      const isCompile = !isRuntime && /compile|parse|syntax|cycle|unexpected token|duplicate criterion|duplicate derived|when is required|unterminated/i.test(msg);
      return {
        ok: false,
        error: {
          category: isCompile ? "compile" : "evaluate",
          side: "draft",
          criterionId: extractCriterionIdFromError(msg),
          message: msg,
          context: `as_of=${asOf}`,
        },
      };
    }
    if (!parsed || typeof parsed.outcome !== "string" || !Array.isArray(parsed.criteria)) {
      return {
        ok: false,
        error: {
          category: "evaluate",
          side: "draft",
          message: "WASM evaluator returned an unexpected decision shape.",
          context: `as_of=${asOf}`,
        },
      };
    }
    return { ok: true, decision: parsed as WasmDecision };
  };
}

/**
 * Evaluates active and draft rulepacks against the same set of synthetic
 * personas and embedded test cases entirely on the client side.
 */
export function simulateRulepackImpact(
  active: Record<string, unknown> | null | undefined,
  draft: Record<string, unknown> | null | undefined,
  options?: {
    evaluator?: RulepackEvaluator;
    personas?: SimulationPersona[];
    todayIso?: string;
  },
): RulepackImpactReport {
  const diff = diffRulepacks(active, draft);
  const personas = options?.personas ?? buildSyntheticPersonas(active, draft, options?.todayIso);
  const evaluate = options?.evaluator ?? createWasmRulepackEvaluator();

  const summary: ImpactSummary = {
    eligibleToIneligible: 0,
    ineligibleToEligible: 0,
    needsInfoToEligible: 0,
    eligibleToNeedsInfo: 0,
    otherChanged: 0,
    unchanged: 0,
    errors: 0,
  };
  const errors: RulepackDiffError[] = [];
  const rows: PersonaImpactRow[] = [];

  for (const persona of personas) {
    const activeRes = hasRulepack(active) ? evaluate(active, persona.inputs, persona.asOf) : undefined;
    const draftRes = hasRulepack(draft) ? evaluate(draft, persona.inputs, persona.asOf) : undefined;

    const activeError = activeRes && !activeRes.ok ? { ...activeRes.error, side: "active" as const } : undefined;
    const draftError = draftRes && !draftRes.ok ? { ...draftRes.error, side: "draft" as const } : undefined;
    if (activeError) errors.push(activeError);
    if (draftError) errors.push(draftError);

    const activeDecision = activeRes && activeRes.ok ? activeRes.decision : undefined;
    const draftDecision = draftRes && draftRes.ok ? draftRes.decision : undefined;

    let transition: OutcomeTransitionKind = "unchanged";
    if (activeError || draftError) {
      summary.errors += 1;
      transition = "other_change";
    } else {
      transition = classifyTransition(activeDecision?.outcome, draftDecision?.outcome);
      if (transition === "eligible_to_ineligible") summary.eligibleToIneligible += 1;
      else if (transition === "ineligible_to_eligible") summary.ineligibleToEligible += 1;
      else if (transition === "needs_info_to_eligible") summary.needsInfoToEligible += 1;
      else if (transition === "eligible_to_needs_info") summary.eligibleToNeedsInfo += 1;
      else if (transition === "unchanged") summary.unchanged += 1;
      else summary.otherChanged += 1;
    }

    rows.push({
      persona,
      activeOutcome: activeDecision?.outcome,
      draftOutcome: draftDecision?.outcome,
      transition,
      changedCriteriaIds: activeDecision && draftDecision ? findChangedCriteriaIds(activeDecision, draftDecision) : [],
      activeMissingInputs: activeDecision?.missing_inputs ?? [],
      draftMissingInputs: draftDecision?.missing_inputs ?? [],
      activeError,
      draftError,
    });
  }

  return { diff, rows, summary, errors };
}
