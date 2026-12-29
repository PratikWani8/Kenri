import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import {
  ENUM_RADIO_MAX_OPTIONS,
  collectEligibilityAnswers,
  enumControlKind,
} from "../src/lib/eligibility-answers.ts";
import { evaluateWithWasm } from "../src/lib/wasm-engine.ts";

const checkPath = "apps/web/src/app/programs/detail/eligibility-check.tsx";
const categoryInput = { id: "category", type: "enum", values: ["general", "obc", "sc", "st"] };

// Synthetic rulepack: eligible only for the sc and st categories.
const enumRulepack = {
  schema_version: 1,
  id: "xx.example.enum-check",
  version: "0.1.0",
  status: "draft",
  jurisdiction: "XX",
  authority: "Example Authority (synthetic)",
  effective: { from: "2026-01-01" },
  inputs: [categoryInput],
  criteria: [
    {
      id: "category",
      kind: "require",
      when: 'category in ["sc", "st"]',
      source: "synthetic",
      clause: "1",
      reason_key: "r.category",
    },
  ],
  sources: [{ id: "synthetic", title: "Synthetic test source", url: "https://example.org/synthetic" }],
};

test("enum answers pass through as the chosen value", () => {
  const answers = collectEligibilityAnswers([categoryInput], () => " sc ");
  assert.deepEqual(answers, { category: "sc" });
});

test("a blank enum answer is left out so the engine reports it as missing", () => {
  assert.deepEqual(collectEligibilityAnswers([categoryInput], () => ""), {});
  assert.deepEqual(collectEligibilityAnswers([categoryInput], () => null), {});
});

test("an enum answer outside the listed values is rejected", () => {
  assert.throws(
    () => collectEligibilityAnswers([categoryInput], () => "xyz"),
    /choose one of the listed options for category/,
  );
  assert.throws(
    () => collectEligibilityAnswers([{ id: "category", type: "enum" }], () => "sc"),
    /choose one of the listed options/,
  );
});

test("enum inputs use radios up to four options and a select above that", () => {
  assert.equal(ENUM_RADIO_MAX_OPTIONS, 4);
  assert.equal(enumControlKind(["a"]), "radio");
  assert.equal(enumControlKind(["a", "b", "c", "d"]), "radio");
  assert.equal(enumControlKind(["a", "b", "c", "d", "e"]), "select");
});

test("enum answers reach the engine as strings", () => {
  const previous = globalThis.window;
  let sentInputs;
  globalThis.window = {
    kenriEvaluate(_rulepackJson, inputsJson) {
      sentInputs = JSON.parse(inputsJson);
      return JSON.stringify({ outcome: "eligible" });
    },
  };
  try {
    const answers = collectEligibilityAnswers([categoryInput], () => "st");
    const decision = evaluateWithWasm(enumRulepack, answers, "2026-06-01");
    assert.equal(decision?.outcome, "eligible");
    assert.deepEqual(sentInputs, { category: "st" });
  } finally {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  }
});

const widgetOutput = new URL("../out/widget/", import.meta.url);
const haveWasm = existsSync(new URL("kenri.wasm", widgetOutput));

test("the Go WASM engine evaluates enum answers", { skip: !haveWasm && "needs 'pnpm --dir apps/web build' (Go) first" }, async (t) => {
  t.mock.method(globalThis, "fetch", async (url) => new Response(readFileSync(new URL(url))));
  const { loadWasmEngine } = await import(new URL("wasm-loader.mjs", widgetOutput).href);
  const evaluate = await loadWasmEngine();
  const run = (value) => {
    const answers = collectEligibilityAnswers([categoryInput], () => value);
    return JSON.parse(evaluate(JSON.stringify(enumRulepack), JSON.stringify(answers), "2026-06-01"));
  };
  assert.equal(run("sc").outcome, "eligible");
  assert.equal(run("general").outcome, "ineligible");
  assert.equal(run("").outcome, "needs_info");
});

test("the checker renders enum inputs and scopes its DOM ids with useId", () => {
  const ui = readFileSync(checkPath, "utf8");
  // Enum branch: select above four options, radio group otherwise, both with the hint.
  assert.match(ui, /type === "enum"/);
  assert.match(ui, /enumControlKind\(values\) === "select"/);
  assert.match(ui, /<select name=\{id\} defaultValue="" aria-describedby=\{hintId\}>/);
  assert.match(ui, /<fieldset className="question" key=\{id\} aria-describedby=\{hintId\}>\s+<legend>\{question\.label\}<\/legend>/);
  assert.match(ui, /question\.options\?\.\[value\] \?\? value/);
  // Hardcoded ids are gone.
  assert.match(ui, /const idPrefix = useId\(\);/);
  assert.doesNotMatch(ui, /id="answer-progress"/);
  assert.doesNotMatch(ui, /htmlFor="answer-progress"/);
  assert.doesNotMatch(ui, /`hint-\$\{id\}`/);
  assert.match(ui, /`\$\{idPrefix\}-hint-\$\{id\}`/);
  assert.match(ui, /<progress id=\{progressId\}/);
  // What-If and reset can put an enum answer back into a radio group or select.
  assert.match(ui, /field instanceof HTMLInputElement \|\| field instanceof HTMLSelectElement/);
});
