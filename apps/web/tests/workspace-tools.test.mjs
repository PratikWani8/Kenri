import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildSpecsFromRules,
  hydrateRulesFromSpecs,
  validateRule,
  validateRuleDates,
} from "../src/lib/rule-builder.ts";

const root = fileURLToPath(new URL("../../..", import.meta.url));

test("home page renders #browse, #checks, and #updates matching layout nav anchors", () => {
  const pageSrc = readFileSync(join(root, "apps/web/src/app/home-content.tsx"), "utf8");
  assert.match(pageSrc, /id="browse"/);
  assert.match(pageSrc, /id="checks"/);
  assert.match(pageSrc, /id="updates"/);
});

test("byok-ai.ts uses Global default region and AbortController timeout", () => {
  const src = readFileSync(join(root, "apps/web/src/lib/byok-ai.ts"), "utf8");
  assert.match(src, /new AbortController\(\)/);
  assert.match(src, /parsed\.region \?\? "Global"/);
  assert.doesNotMatch(src, /parsed\.region \?\? "United Kingdom"/);
});

test("buildSpecsFromRules and hydrateRulesFromSpecs round-trip bool, int, money, date, and dates (#232)", () => {
  const rules = [
    { id: "resident", label: "Qualifying resident?", type: "bool", minAgeOrVal: 0, expectedBool: true, operator: "==", kind: "require" },
    { id: "age", label: "Applicant age", type: "int", minAgeOrVal: 18, expectedBool: true, operator: ">=", kind: "require", min: 0, max: 120 },
    { id: "income", label: "Annual income", type: "money", minAgeOrVal: 50000, expectedBool: true, operator: "<=", kind: "require", currency: "inr", min: 0 },
    { id: "dob", label: "Birth date", type: "date", minAgeOrVal: 0, expectedBool: true, operator: "<=", kind: "require", dateValue: "2008-01-01" },
    { id: "proof", label: "ID verified", type: "bool", minAgeOrVal: 0, expectedBool: true, kind: "verify" },
  ];
  const dates = { effectiveFrom: "2026-04-01", effectiveTo: "2027-03-31", reviewBy: "2027-01-15" };

  const built = buildSpecsFromRules("support-grant", rules, dates);
  assert.equal(built.rulepack_spec.id, "community.support-grant");
  assert.deepEqual(built.rulepack_spec.effective, { from: "2026-04-01", to: "2027-03-31" });
  assert.deepEqual(built.rulepack_spec.provenance, { review_by: "2027-01-15" });
  assert.equal(built.rulepack_spec.inputs[2].currency, "INR");
  assert.equal(built.questions_spec.income.currency, "INR");
  assert.equal(built.rulepack_spec.criteria[3].when, 'dob <= "2008-01-01"');
  assert.equal(built.rulepack_spec.criteria[4].kind, "verify");

  const hydrated = hydrateRulesFromSpecs(built.questions_spec, built.rulepack_spec);
  assert.deepEqual(hydrated.errors, []);
  assert.equal(hydrated.slug, "support-grant");
  assert.deepEqual(hydrated.dates, dates);
  assert.equal(hydrated.rules.length, 5);
  assert.equal(hydrated.rules[2].currency, "INR");
  assert.equal(hydrated.rules[2].minAgeOrVal, 50000);
  assert.equal(hydrated.rules[3].dateValue, "2008-01-01");
  assert.equal(hydrated.rules[4].kind, "verify");
});

test("buildSpecsFromRules omits optional effective.to when empty", () => {
  const built = buildSpecsFromRules(
    "open-ended",
    [{ id: "ok", label: "OK", type: "bool", minAgeOrVal: 0, expectedBool: true, kind: "require" }],
    { effectiveFrom: "2026-01-01", effectiveTo: "", reviewBy: "2026-12-31" },
  );
  assert.deepEqual(built.rulepack_spec.effective, { from: "2026-01-01" });
});

test("hydrateRulesFromSpecs rejects unsupported compound expressions instead of substituting defaults", () => {
  const hydrated = hydrateRulesFromSpecs(
    { age: { label: "Age" }, flag: { label: "Flag" } },
    {
      id: "community.legacy",
      effective: { from: "2026-01-01" },
      inputs: [
        { id: "age", type: "int" },
        { id: "flag", type: "bool" },
      ],
      criteria: [
        { id: "check_age", kind: "require", when: "age >= 18 && age <= 60" },
        { id: "check_flag", kind: "require", when: "flag == true && x == false" },
      ],
    },
  );
  assert.equal(hydrated.errors.length, 2);
  assert.equal(hydrated.rules.length, 0);
});

test("validateRuleDates and validateRule catch invalid inputs", () => {
  assert.ok(validateRuleDates({ effectiveFrom: "", reviewBy: "" }).length > 0);
  assert.ok(validateRuleDates({ effectiveFrom: "2026-06-01", effectiveTo: "2026-01-01", reviewBy: "" }).length > 0);
  assert.deepEqual(validateRuleDates({ effectiveFrom: "2026-01-01", effectiveTo: "2026-12-31", reviewBy: "2026-09-01" }), []);
  assert.ok(validateRule({ id: "inc", label: "Income", type: "money", minAgeOrVal: 10, expectedBool: true, currency: "US" }).length > 0);
  assert.ok(validateRule({ id: "dt", label: "Date", type: "date", minAgeOrVal: 0, expectedBool: true, dateValue: "" }).length > 0);
});
