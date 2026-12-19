import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import {
  analyzeWhatIfSensitivity,
  extractNumericThresholds,
  formatSensitivityValue,
} from "../src/lib/what-if-sensitivity.ts";

const sampleRulepack = {
  id: "test-benefit",
  parameters: { income_limit: 25000, min_age: 18 },
  inputs: [
    { id: "resident", type: "bool" },
    { id: "annual_income", type: "money", currency: "USD" },
    { id: "age", type: "int" },
    { id: "birth_date", type: "date" },
  ],
  criteria: [
    { id: "c_resident", expr: { eq: [{ input: "resident" }, true] } },
    { id: "c_income", expr: { lte: [{ input: "annual_income" }, { param: "income_limit" }] } },
    { id: "c_age", expr: { gte: [{ input: "age" }, { param: "min_age" }] } },
  ],
};

const sampleQuestions = {
  resident: { label: "Are you a resident?" },
  annual_income: { label: "Annual income", min: 0 },
  age: { label: "Your age", min: 0, max: 120 },
  birth_date: { label: "Date of birth" },
};

function makeDeterministicEvaluator() {
  return (_rulepackJson, inputsJson, asOf) => {
    const answers = JSON.parse(inputsJson);
    const missing = [];
    if (typeof answers.resident !== "boolean") missing.push("resident");
    if (typeof answers.annual_income !== "number") missing.push("annual_income");
    if (typeof answers.age !== "number") missing.push("age");

    let outcome = "eligible";
    if (missing.length > 0) {
      outcome = "needs_info";
    } else if (!answers.resident || answers.annual_income > 25000 || answers.age < 18) {
      outcome = "ineligible";
    }

    return JSON.stringify({
      scheme_id: "test-benefit",
      version: "1.0.0",
      status: "active",
      as_of: asOf,
      outcome,
      missing_inputs: missing,
      criteria: [],
      assurance: "local",
      rulepack_digest: "d1",
      decision_digest: "d2",
    });
  };
}

test("extractNumericThresholds reads parameters and respects bounds", () => {
  assert.deepEqual(
    extractNumericThresholds(sampleRulepack, "annual_income", { min: 0 }),
    [24999, 25000, 25001],
  );
  assert.deepEqual(
    extractNumericThresholds(sampleRulepack, "age", { min: 18, max: 120 }),
    [18, 19],
  );
  assert.deepEqual(extractNumericThresholds(sampleRulepack, "nonexistent"), []);
});

test("analyzeWhatIfSensitivity finds numeric and boolean counterfactual flips locally", () => {
  const evaluate = makeDeterministicEvaluator();
  const baselineAnswers = { resident: true, annual_income: 26000, age: 30 };
  const baselineDecision = JSON.parse(
    evaluate(JSON.stringify(sampleRulepack), JSON.stringify(baselineAnswers), "2026-12-19"),
  );

  assert.equal(baselineDecision.outcome, "ineligible");

  const items = analyzeWhatIfSensitivity({
    rulepack: sampleRulepack,
    questions: sampleQuestions,
    answers: baselineAnswers,
    baselineDecision,
    asOf: "2026-12-19",
    evaluate,
  });

  const incomeItem = items.find((item) => item.inputId === "annual_income");
  assert.ok(incomeItem);
  assert.equal(incomeItem.currentValue, 26000);
  assert.equal(incomeItem.suggestedValue, 25000);
  assert.equal(incomeItem.changesOutcome, true);
  assert.equal(incomeItem.counterfactualOutcome, "eligible");
  assert.equal(incomeItem.distance, 1000);

  const residentItem = items.find((item) => item.inputId === "resident");
  assert.ok(residentItem);
  assert.equal(residentItem.currentValue, true);
  assert.equal(residentItem.suggestedValue, false);
  assert.equal(residentItem.changesOutcome, false);

  // Unsupported date input is gracefully omitted.
  assert.equal(items.some((item) => item.inputId === "birth_date"), false);
  // Flipping criteria are sorted before non-flipping criteria.
  assert.equal(items[0].changesOutcome, true);
});

test("analyzeWhatIfSensitivity handles missing answers and evaluator errors safely", () => {
  const evaluate = makeDeterministicEvaluator();
  const baselineDecision = {
    scheme_id: "test-benefit",
    version: "1.0.0",
    status: "active",
    as_of: "2026-12-19",
    outcome: "needs_info",
    missing_inputs: ["resident", "annual_income", "age"],
    criteria: [],
    assurance: "local",
    rulepack_digest: "d1",
    decision_digest: "d2",
  };

  const items = analyzeWhatIfSensitivity({
    rulepack: sampleRulepack,
    questions: sampleQuestions,
    answers: {},
    baselineDecision,
    asOf: "2026-12-19",
    evaluate,
  });
  assert.ok(items.length > 0);
  assert.equal(items.every((item) => item.currentValue === undefined), true);

  const throwing = () => {
    throw new Error("WASM failure");
  };
  assert.deepEqual(
    analyzeWhatIfSensitivity({
      rulepack: sampleRulepack,
      questions: sampleQuestions,
      answers: {},
      baselineDecision,
      asOf: "2026-12-19",
      evaluate: throwing,
    }),
    [],
  );
});

test("formatSensitivityValue formats booleans, numbers, and money", () => {
  assert.equal(formatSensitivityValue(undefined, "bool"), "Not answered");
  assert.equal(formatSensitivityValue(true, "bool"), "Yes");
  assert.equal(formatSensitivityValue(false, "bool"), "No");
  assert.equal(formatSensitivityValue(25000, "money", "USD"), "USD 25000");
  assert.equal(formatSensitivityValue(18, "int"), "18");
});

test("what-if helper and checker contain no network or storage exfiltration", () => {
  const helper = fs.readFileSync("apps/web/src/lib/what-if-sensitivity.ts", "utf8");
  assert.doesNotMatch(
    helper,
    /\b(?:fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon|localStorage|sessionStorage|indexedDB)\b/,
  );

  const checker = fs.readFileSync("apps/web/src/app/programs/detail/eligibility-check.tsx", "utf8");
  assert.match(checker, /What-If sensitivity explorer/);
  assert.match(checker, /Reset to original answers/);
  assert.doesNotMatch(checker, /localStorage|sessionStorage|indexedDB|sendBeacon/);
});
