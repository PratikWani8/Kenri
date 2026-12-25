import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { SUPPORTED_LOCALES, createTranslator } from "../src/lib/i18n.ts";
import { explainDecision, pickLocalVoice } from "../src/lib/result-explanation.ts";

const t = createTranslator("en");
const labels = {
  criteria: { age: "Aged 18 or over", owner: "Already owns a home ($& more)" },
  questions: { income: { label: "What is your income?" } },
};

test("explains an ineligible result by its failed requirements and applied exclusions", () => {
  assert.deepEqual(explainDecision({
    outcome: "ineligible",
    missing_inputs: [],
    criteria: [
      { id: "age", kind: "require", result: 0 },
      { id: "owner", kind: "exclude", result: 1 },
      { id: "met", kind: "require", result: 1 },
      { id: "not_excluded", kind: "exclude", result: 0 },
      { id: "unknown", kind: "require", result: 2 },
    ],
  }, labels, t), [
    "This required condition was not met: Aged 18 or over",
    "This exclusion applies: Already owns a home ($& more)",
  ]);
});

test("explains missing answers, eligibility and out-of-force rules", () => {
  const criteria = [{ id: "age", kind: "require", result: 1 }];
  assert.deepEqual(
    explainDecision({ outcome: "needs_info", criteria, missing_inputs: ["income", "home_region"] }, labels, t),
    ["An answer is needed to decide: What is your income?", "An answer is needed to decide: home region"],
  );
  assert.deepEqual(explainDecision({ outcome: "eligible", criteria, missing_inputs: [] }, labels, t), [t("why.all_satisfied")]);
  assert.deepEqual(explainDecision({ outcome: "eligible", criteria: [], missing_inputs: [] }, labels, t), []);
  // The engine omits criteria when the rules are not in force.
  assert.deepEqual(explainDecision({ outcome: "not_in_force", criteria: null, missing_inputs: null }, labels, t), [t("why.not_in_force")]);
});

test("every locale keeps the {item} placeholder", () => {
  for (const locale of SUPPORTED_LOCALES) {
    for (const key of ["why.require_not_met", "why.exclusion_applies", "why.answer_needed"]) {
      assert.equal(createTranslator(locale)(key).split("{item}").length, 2, `${locale}:${key}`);
    }
  }
});

test("read-aloud only ever picks an on-device voice in the active language", () => {
  const voice = (lang, localService, isDefault = false) => ({ lang, localService, default: isDefault });
  const remote = voice("en-US", false, true);
  const local = voice("en_GB", true);
  const preferred = voice("en-IN", true, true);
  assert.equal(pickLocalVoice([remote], "en"), undefined);
  assert.equal(pickLocalVoice([remote, local], "en"), local);
  assert.equal(pickLocalVoice([local, preferred], "en"), preferred);
  assert.equal(pickLocalVoice([local], "hi"), undefined);
  assert.equal(pickLocalVoice([], "en"), undefined);
});

test("explanation UI makes no network calls and requires a chosen local voice", () => {
  const ui = fs.readFileSync("apps/web/src/app/programs/detail/result-explanation.tsx", "utf8");
  assert.doesNotMatch(ui, /\b(?:fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon)\s*\(|localStorage|sessionStorage|indexedDB/);
  assert.match(ui, /pickLocalVoice\(/);
  assert.match(ui, /utterance\.voice = voice/);
});
