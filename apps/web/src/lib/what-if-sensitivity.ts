import type { EligibilityAnswer, EligibilityInput, EligibilityQuestionBounds } from "./eligibility-answers";
import type { WasmDecision } from "./wasm-engine";

export type WasmEvaluateFn = (
  rulepackJson: string,
  inputsJson: string,
  asOf: string,
) => string;

export interface RulepackCriterion {
  id?: string;
  description?: string;
  expr?: unknown;
}

export interface SensitivityRulepack {
  id?: string;
  inputs?: EligibilityInput[];
  parameters?: Record<string, unknown>;
  criteria?: RulepackCriterion[];
}

export interface SensitivityQuestion extends EligibilityQuestionBounds {
  label?: string;
  hint?: string;
}

export interface SensitivityItem {
  inputId: string;
  type: "bool" | "int" | "money";
  label: string;
  currency?: string;
  currentValue: boolean | number | undefined;
  suggestedValue: boolean | number;
  thresholdHint?: string;
  currentOutcome: WasmDecision["outcome"];
  counterfactualOutcome: WasmDecision["outcome"];
  changesOutcome: boolean;
  distance: number;
  reason: string;
}

const VALID_OUTCOMES = new Set<WasmDecision["outcome"]>([
  "eligible",
  "ineligible",
  "needs_info",
  "not_in_force",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function collectNumbersFromNode(
  node: unknown,
  parameters: Record<string, unknown>,
  out: Set<number>,
): void {
  if (typeof node === "number" && Number.isSafeInteger(node)) {
    out.add(node);
    return;
  }
  if (typeof node === "string") {
    const paramVal = parameters[node];
    if (typeof paramVal === "number" && Number.isSafeInteger(paramVal)) {
      out.add(paramVal);
    }
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) collectNumbersFromNode(item, parameters, out);
    return;
  }
  if (isRecord(node)) {
    if (typeof node.param === "string" && typeof parameters[node.param] === "number") {
      const val = parameters[node.param] as number;
      if (Number.isSafeInteger(val)) out.add(val);
    }
    for (const val of Object.values(node)) {
      collectNumbersFromNode(val, parameters, out);
    }
  }
}

function nodeReferencesInput(node: unknown, inputId: string): boolean {
  if (node === inputId) return true;
  if (Array.isArray(node)) return node.some((item) => nodeReferencesInput(item, inputId));
  if (isRecord(node)) {
    if (node.input === inputId || node.var === inputId || node.ref === inputId) return true;
    return Object.values(node).some((val) => nodeReferencesInput(val, inputId));
  }
  return false;
}

/**
 * Extracts integer thresholds directly from the rulepack's criteria AST
 * and parameters without hardcoding any domain-specific values.
 */
export function extractNumericThresholds(
  rulepack: SensitivityRulepack,
  inputId: string,
  bounds?: EligibilityQuestionBounds,
): number[] {
  const parameters = isRecord(rulepack.parameters) ? rulepack.parameters : {};
  const rawThresholds = new Set<number>();

  const criteria = Array.isArray(rulepack.criteria) ? rulepack.criteria : [];
  for (const criterion of criteria) {
    if (!criterion || !isRecord(criterion)) continue;
    const expr = criterion.expr;
    if (expr !== undefined && nodeReferencesInput(expr, inputId)) {
      collectNumbersFromNode(expr, parameters, rawThresholds);
    }
  }

  const candidates = new Set<number>();
  for (const threshold of rawThresholds) {
    for (const candidate of [threshold - 1, threshold, threshold + 1]) {
      if (!Number.isSafeInteger(candidate)) continue;
      if (bounds?.min !== undefined && candidate < bounds.min) continue;
      if (bounds?.max !== undefined && candidate > bounds.max) continue;
      candidates.add(candidate);
    }
  }

  return [...candidates].sort((a, b) => a - b);
}

function safeEvaluate(
  evaluate: WasmEvaluateFn,
  rulepackJson: string,
  answers: Record<string, EligibilityAnswer>,
  asOf: string,
): WasmDecision | null {
  try {
    const raw = evaluate(rulepackJson, JSON.stringify(answers), asOf);
    const parsed = JSON.parse(raw) as WasmDecision;
    if (!parsed || typeof parsed !== "object" || !VALID_OUTCOMES.has(parsed.outcome)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function formatSensitivityValue(
  value: boolean | number | undefined,
  type: "bool" | "int" | "money",
  currency?: string,
): string {
  if (value === undefined) return "Not answered";
  if (type === "bool") return value ? "Yes" : "No";
  if (type === "money" && currency) return `${currency} ${value}`;
  return String(value);
}

/**
 * Runs deterministic local counterfactual evaluations via the provided
 * WASM evaluator function. Never performs network requests or storage writes.
 */
export function analyzeWhatIfSensitivity({
  rulepack,
  questions,
  answers,
  baselineDecision,
  asOf,
  evaluate,
}: {
  rulepack: SensitivityRulepack;
  questions: Record<string, SensitivityQuestion | undefined>;
  answers: Record<string, EligibilityAnswer>;
  baselineDecision: WasmDecision;
  asOf: string;
  evaluate: WasmEvaluateFn;
}): SensitivityItem[] {
  const inputs = Array.isArray(rulepack.inputs) ? rulepack.inputs : [];
  if (inputs.length === 0) return [];

  const rulepackJson = JSON.stringify(rulepack);
  const items: SensitivityItem[] = [];

  for (const input of inputs) {
    if (!input || typeof input.id !== "string") continue;
    const question = questions[input.id];
    const label = question?.label ?? input.id;
    const currentRaw = answers[input.id];

    if (input.type === "bool") {
      const currentValue = typeof currentRaw === "boolean" ? currentRaw : undefined;
      const candidates: boolean[] =
        currentValue === undefined ? [true, false] : [!currentValue];

      let best: { candidate: boolean; outcome: WasmDecision["outcome"]; changes: boolean } | null = null;
      for (const candidate of candidates) {
        const nextAnswers: Record<string, EligibilityAnswer> = {
          ...answers,
          [input.id]: candidate,
        };
        const decision = safeEvaluate(evaluate, rulepackJson, nextAnswers, asOf);
        if (!decision) continue;
        const changes = decision.outcome !== baselineDecision.outcome;
        if (!best || (changes && !best.changes)) {
          best = { candidate, outcome: decision.outcome, changes };
        }
      }

      if (!best) continue;
      items.push({
        inputId: input.id,
        type: "bool",
        label,
        currentValue,
        suggestedValue: best.candidate,
        currentOutcome: baselineDecision.outcome,
        counterfactualOutcome: best.outcome,
        changesOutcome: best.changes,
        distance: 0,
        reason: best.changes
          ? `Changing to ${best.candidate ? "Yes" : "No"} changes the result to ${best.outcome}.`
          : `Changing to ${best.candidate ? "Yes" : "No"} keeps the result as ${best.outcome}.`,
      });
      continue;
    }

    if (input.type === "int" || input.type === "money") {
      const currentValue = typeof currentRaw === "number" && Number.isSafeInteger(currentRaw)
        ? currentRaw
        : undefined;
      const candidates = extractNumericThresholds(rulepack, input.id, question)
        .filter((candidate) => candidate !== currentValue);

      if (candidates.length === 0) continue;

      let bestFlip: { candidate: number; outcome: WasmDecision["outcome"]; distance: number } | null = null;
      let bestAny: { candidate: number; outcome: WasmDecision["outcome"]; distance: number } | null = null;

      for (const candidate of candidates) {
        const nextAnswers: Record<string, EligibilityAnswer> = {
          ...answers,
          [input.id]: candidate,
        };
        const decision = safeEvaluate(evaluate, rulepackJson, nextAnswers, asOf);
        if (!decision) continue;
        const distance = currentValue === undefined ? Number.POSITIVE_INFINITY : Math.abs(candidate - currentValue);
        const changes = decision.outcome !== baselineDecision.outcome;

        if (!bestAny || distance < bestAny.distance) {
          bestAny = { candidate, outcome: decision.outcome, distance };
        }
        if (changes && (!bestFlip || distance < bestFlip.distance)) {
          bestFlip = { candidate, outcome: decision.outcome, distance };
        }
      }

      const chosen = bestFlip ?? bestAny;
      if (!chosen) continue;

      const changesOutcome = chosen.outcome !== baselineDecision.outcome;
      items.push({
        inputId: input.id,
        type: input.type,
        label,
        currency: input.currency,
        currentValue,
        suggestedValue: chosen.candidate,
        thresholdHint: `Rule threshold nearby: ${formatSensitivityValue(chosen.candidate, input.type, input.currency)}`,
        currentOutcome: baselineDecision.outcome,
        counterfactualOutcome: chosen.outcome,
        changesOutcome,
        distance: chosen.distance,
        reason: changesOutcome
          ? `Setting this to ${formatSensitivityValue(chosen.candidate, input.type, input.currency)} changes the result to ${chosen.outcome}.`
          : `Testing ${formatSensitivityValue(chosen.candidate, input.type, input.currency)} keeps the result as ${chosen.outcome}.`,
      });
    }
  }

  return items.sort((a, b) => {
    if (a.changesOutcome !== b.changesOutcome) return a.changesOutcome ? -1 : 1;
    if (a.distance !== b.distance) return a.distance - b.distance;
    return a.inputId.localeCompare(b.inputId);
  });
}
