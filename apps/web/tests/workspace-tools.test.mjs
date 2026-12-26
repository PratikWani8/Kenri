import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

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

test("workspace-tools.tsx supports money/date rule types, configurable dates, and hydration (#232)", () => {
  const src = readFileSync(join(root, "apps/web/src/app/workspace/workspace-tools.tsx"), "utf8");
  assert.match(src, /export type RuleType = "bool" \| "int" \| "money" \| "date"/);
  assert.match(src, /export function validateRuleDates\(/);
  assert.match(src, /export function validateRule\(/);
  assert.match(src, /export function hydrateRulesFromSpecs\(/);
  assert.match(src, /<option value="money">Money<\/option>/);
  assert.match(src, /<option value="date">Date<\/option>/);
  assert.match(src, /Effective from/);
  assert.match(src, /Effective to \(optional\)/);
  assert.match(src, /Review by/);
  assert.doesNotMatch(src, /2099-12-31/);
  assert.doesNotMatch(src, /from: "2026-01-01"/);
});
