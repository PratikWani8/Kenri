import test from "node:test";
import assert from "node:assert/strict";
import { validateProgram, validateRulepack } from "./build-web-assets.mjs";

const program = {
  slug: "test-program",
  source: "https://example.org/info",
  check: {
    id: "test",
    questions: { income: {} },
    criteria: { limit: {} },
  },
};
const rulepack = {
  id: "test",
  status: "reviewed",
  inputs: [{ id: "income", type: "money" }],
  criteria: [{ id: "limit", kind: "require" }, { id: "proof", kind: "verify" }],
};

test("programs can omit an application URL and an eligibility check", () => {
  validateProgram({ slug: "info-only", source: program.source }, new Set());
});

test("invalid or duplicate program slugs are rejected", () => {
  assert.throws(() => validateProgram({ slug: "bad slug" }, new Set()), /Invalid or duplicate/);
  assert.throws(() => validateProgram(program, new Set([program.slug])), /Invalid or duplicate/);
});

test("both source and application URLs require HTTPS", () => {
  for (const field of ["source", "apply"]) {
    assert.throws(() => validateProgram({ ...program, [field]: "http://example.org" }, new Set()), /HTTPS/);
  }
});

test("supported rulepack statuses allow verify-only criteria without form labels", () => {
  for (const status of ["draft", "reviewed", "source-verified"]) {
    validateRulepack(program, { ...rulepack, status });
  }
});

test("a rulepack must match the program ID and have a known status", () => {
  for (const change of [{ id: "other" }, { status: "unknown" }]) {
    assert.throws(() => validateRulepack(program, { ...rulepack, ...change }), /identity or status/);
  }
});

test("form metadata must cover inputs and non-verification criteria", () => {
  for (const change of [
    { inputs: [] },
    { inputs: [{ id: "other", type: "money" }] },
    { inputs: [{ id: "income", type: "unsupported" }] },
    { criteria: [{ id: "other", kind: "require" }] },
  ]) {
    assert.throws(() => validateRulepack(program, { ...rulepack, ...change }), /Form metadata/);
  }
});
