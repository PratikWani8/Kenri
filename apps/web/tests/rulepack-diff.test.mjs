import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import {
  buildSyntheticPersonas,
  createWasmRulepackEvaluator,
  diffRulepacks,
  simulateRulepackImpact,
} from "../src/lib/rulepack-diff.ts";
import { LOCALE_DICTIONARIES, SUPPORTED_LOCALES } from "../src/lib/i18n.ts";

const activeRulepack = {
  id: "in.example.aid",
  version: "1.0.0",
  effective: { from: "2026-01-01" },
  inputs: [
    { id: "age", type: "int" },
    { id: "income", type: "money" },
  ],
  parameters: [{ id: "cap", type: "money", values: [{ from: "2026-01-01", value: 1000 }] }],
  derived: [{ id: "adult", expr: "age >= 18" }],
  criteria: [
    { id: "c_age", kind: "require", when: "adult" },
    { id: "c_income", kind: "require", when: "income <= cap" },
  ],
  tests: [
    { name: "qualifying adult", as_of: "2026-06-01", given: { age: 25, income: 800 }, expect: "eligible" },
  ],
};

const draftRulepack = {
  id: "in.example.aid",
  version: "1.1.0",
  effective: { from: "2026-01-01" },
  inputs: [
    { id: "age", type: "int" },
    { id: "income", type: "money" },
    { id: "resident", type: "bool" },
  ],
  parameters: [{ id: "cap", type: "money", values: [{ from: "2026-01-01", value: 1500 }] }],
  derived: [{ id: "adult", expr: "age >= 18" }],
  criteria: [
    { id: "c_age", kind: "require", when: "age >= 21" },
    { id: "c_resident", kind: "require", when: "resident == true" },
  ],
  tests: [
    { name: "new resident case", as_of: "2026-06-01", given: { age: 22, income: 1200, resident: true }, expect: "eligible" },
  ],
};

test("diffRulepacks identifies added, removed, and modified items across sections", () => {
  const diff = diffRulepacks(activeRulepack, draftRulepack);
  assert.equal(diff.addedCount, 2); // inputs.resident, criteria.c_resident
  assert.equal(diff.removedCount, 1); // criteria.c_income
  assert.equal(diff.modifiedCount, 2); // parameters.cap, criteria.c_age
  assert.equal(diff.totalChanges, 5);

  assert.ok(diff.items.some((i) => i.section === "inputs" && i.id === "resident" && i.kind === "added"));
  assert.ok(diff.items.some((i) => i.section === "criteria" && i.id === "c_resident" && i.kind === "added"));
  assert.ok(diff.items.some((i) => i.section === "criteria" && i.id === "c_income" && i.kind === "removed"));
  assert.ok(diff.items.some((i) => i.section === "parameters" && i.id === "cap" && i.kind === "modified"));
  assert.ok(diff.items.some((i) => i.section === "criteria" && i.id === "c_age" && i.kind === "modified"));

  const same = diffRulepacks(activeRulepack, activeRulepack);
  assert.equal(same.totalChanges, 0);
});

test("buildSyntheticPersonas reuses embedded test cases and generates synthetic households", () => {
  const personas = buildSyntheticPersonas(activeRulepack, draftRulepack, "2026-06-01");
  assert.ok(personas.some((p) => p.source === "test_case" && p.label === "qualifying adult"));
  assert.ok(personas.some((p) => p.source === "test_case" && p.label === "new resident case"));
  assert.ok(personas.some((p) => p.source === "synthetic" && p.id === "synthetic-baseline-low"));
  assert.ok(personas.some((p) => p.source === "synthetic" && p.id === "synthetic-baseline-high"));
  assert.ok(personas.some((p) => p.source === "synthetic" && p.id === "synthetic-missing"));
});

test("simulateRulepackImpact classifies all outcome transitions and changed criteria", () => {
  const personas = [
    { id: "p1", label: "e->i", source: "synthetic", asOf: "2026-06-01", inputs: { c: "e_i" } },
    { id: "p2", label: "i->e", source: "synthetic", asOf: "2026-06-01", inputs: { c: "i_e" } },
    { id: "p3", label: "n->e", source: "synthetic", asOf: "2026-06-01", inputs: { c: "n_e" } },
    { id: "p4", label: "e->n", source: "synthetic", asOf: "2026-06-01", inputs: { c: "e_n" } },
    { id: "p5", label: "same", source: "synthetic", asOf: "2026-06-01", inputs: { c: "same" } },
  ];
  const transitions = {
    e_i: ["eligible", "ineligible"],
    i_e: ["ineligible", "eligible"],
    n_e: ["needs_info", "eligible"],
    e_n: ["eligible", "needs_info"],
    same: ["eligible", "eligible"],
  };
  const evaluator = (rp, inputs) => {
    const [a, d] = transitions[inputs.c];
    const isDraft = rp.version === "1.1.0";
    const outcome = isDraft ? d : a;
    return {
      ok: true,
      decision: {
        scheme_id: rp.id,
        version: rp.version,
        status: "draft",
        as_of: "2026-06-01",
        outcome,
        missing_inputs: outcome === "needs_info" ? ["resident"] : [],
        criteria: [{ id: "c_age", result: outcome === "eligible" ? 1 : 0 }],
        assurance: "self",
        rulepack_digest: "a",
        decision_digest: "b",
      },
    };
  };

  const report = simulateRulepackImpact(activeRulepack, draftRulepack, { evaluator, personas });
  assert.equal(report.summary.eligibleToIneligible, 1);
  assert.equal(report.summary.ineligibleToEligible, 1);
  assert.equal(report.summary.needsInfoToEligible, 1);
  assert.equal(report.summary.eligibleToNeedsInfo, 1);
  assert.equal(report.summary.unchanged, 1);
  assert.equal(report.summary.errors, 0);
  assert.deepEqual(report.rows[0].changedCriteriaIds, ["c_age"]);
  assert.deepEqual(report.rows[4].changedCriteriaIds, []);
});

test("simulateRulepackImpact isolates draft compile errors without breaking active results", () => {
  const originalWindow = globalThis.window;
  const originalFetch = globalThis.fetch;
  let fetchCalled = false;
  globalThis.fetch = async () => {
    fetchCalled = true;
    throw new Error("network must never be called");
  };
  globalThis.window = {
    kenriEvaluate: (rpJson) => {
      const rp = JSON.parse(rpJson);
      if (rp.version === "1.1.0") {
        return JSON.stringify({ error: 'compile error in criterion "c_age": unexpected token' });
      }
      return JSON.stringify({
        scheme_id: rp.id,
        version: rp.version,
        status: "reviewed",
        as_of: "2026-06-01",
        outcome: "eligible",
        missing_inputs: [],
        criteria: [{ id: "c_age", result: 1 }],
        assurance: "self",
        rulepack_digest: "a",
        decision_digest: "b",
      });
    },
  };

  try {
    const personas = [{ id: "p1", label: "test", source: "test_case", asOf: "2026-06-01", inputs: { age: 25 } }];
    const report = simulateRulepackImpact(activeRulepack, draftRulepack, {
      evaluator: createWasmRulepackEvaluator(),
      personas,
    });
    assert.equal(fetchCalled, false, "simulation must never transmit persona data over the network");
    assert.equal(report.summary.errors, 1);
    assert.equal(report.rows[0].activeOutcome, "eligible");
    assert.equal(report.rows[0].draftOutcome, undefined);
    assert.equal(report.rows[0].draftError?.category, "compile");
    assert.equal(report.rows[0].draftError?.criterionId, "c_age");
    assert.equal(report.rows[0].draftError?.side, "draft");
  } finally {
    globalThis.fetch = originalFetch;
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
  }
});

test("diff.* keys exist across all 7 locales and RulepackDiffPanel uses useI18n", () => {
  const diffKeys = Object.keys(LOCALE_DICTIONARIES.en).filter((k) => k.startsWith("diff."));
  assert.ok(diffKeys.length >= 25);
  for (const locale of SUPPORTED_LOCALES) {
    for (const key of diffKeys) {
      assert.ok(
        typeof LOCALE_DICTIONARIES[locale][key] === "string" &&
          LOCALE_DICTIONARIES[locale][key].trim().length > 0,
        `Missing ${locale}:${key}`,
      );
    }
  }
  const src = fs.readFileSync("apps/web/src/app/workspace/rulepack-diff-panel.tsx", "utf8");
  assert.match(src, /useI18n\(/);
});
