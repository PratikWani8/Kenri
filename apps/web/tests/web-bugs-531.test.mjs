import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

test("life-event screener aborts pending fetch on unmount and gates /workspace/ link", () => {
  const src = fs.readFileSync("apps/web/src/app/life-event-screener.tsx", "utf8");
  assert.match(src, /return \(\) => \{\s*active = false;\s*controller\.abort\(\);\s*\};/);
  assert.match(src, /\{workspaceKey && <Link className="button secondary" href="\/workspace\/"/);
});

test("eligibility checker clears prefill banner and originalAnswers on reset", () => {
  const src = fs.readFileSync("apps/web/src/app/programs/detail/eligibility-check.tsx", "utf8");
  assert.match(src, /onReset=\{\(\) => \{\s*clearResult\(\); setAnswered\(0\); setPrefilledIds\(\[\]\); setOriginalAnswers\(null\);\s*\}\}/);
});

test("workspace reports partial bulk claim progress and refreshes when claimed > 0", () => {
  const src = fs.readFileSync("apps/web/src/app/workspace/workspace.tsx", "utf8");
  assert.match(src, /if \(claimed > 0\)/);
  assert.match(src, /Claimed \$\{claimed\} of \$\{batch\.length\} source\(s\) before error:/);
  assert.match(src, /setRefresh\(\(value\) => value \+ 1\);/);
});

test("workspace tools cap bulk uploads at 1 MiB with try/catch and strip rule keys in WASM dry-run", () => {
  const src = fs.readFileSync("apps/web/src/app/workspace/workspace-tools.tsx", "utf8");
  assert.match(src, /const MAX_BULK_UPLOAD_BYTES = 1024 \* 1024;/);
  assert.match(src, /file\.size > MAX_BULK_UPLOAD_BYTES/);
  assert.match(src, /try \{\s*const text = await file\.text\(\);/);
  assert.match(src, /buildSpecsFromRules\(ruleSlug, rules\.map\(stripRuleKey\), ruleDates\)/);
});

test("regional bundle panel requires confirm/cancel and catches deletion errors", () => {
  const src = fs.readFileSync("apps/web/src/app/regional-bundle-panel.tsx", "utf8");
  assert.match(src, /confirmRemoveId/);
  assert.match(src, /deleteRegionalBundle\(bundle\.id\)[\s\S]*?\.catch\(/);
  assert.match(src, /Cancel/);
});

test("profile page gates /workspace/ link on workspaceKey", () => {
  const src = fs.readFileSync("apps/web/src/app/profile/page.tsx", "utf8");
  assert.match(src, /import \{ workspaceKey \} from "\.\.\/\.\.\/lib\/cloud-programs";/);
  assert.match(src, /\{workspaceKey && \(\s*<article className="panel hub-card">/);
});

test("catalog pagination reads has_more from displayResult and guards offline fallback", () => {
  const src = fs.readFileSync("apps/web/src/app/catalog.tsx", "utf8");
  assert.match(src, /hasMore: !bundleOnly && !usingCachedFallback && Boolean\(displayResult\?\.has_more\)/);
  assert.match(src, /\{!bundleOnly && !usingCachedFallback && displayResult\?\.has_more && \(/);
  assert.match(src, /usingCachedFallback \|\|/);
});
