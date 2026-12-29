import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const workspacePath = path.resolve("apps/web/src/app/workspace/workspace.tsx");

test("Workspace keeps live, imports, team, and account panels mounted with hidden to preserve filter state", () => {
  const source = fs.readFileSync(workspacePath, "utf8");
  for (const [id, tab] of [
    ["workspace-panel-live", "live"],
    ["workspace-panel-imports", "imports"],
    ["workspace-panel-team", "team"],
  ]) {
    assert.match(
      source,
      new RegExp(`id="${id}"[\\s\\S]*?hidden=\\{workspaceTab !== "${tab}"\\}`),
      `${id} should stay mounted with hidden`,
    );
  }
  assert.match(
    source,
    /id="workspace-panel-account"[\s\S]*?hidden=\{Boolean\(showEditorial && workspaceTab !== "account"\)\}/,
  );
});

test("Workspace provides an accessible Select all eligible on page checkbox with indeterminate support", () => {
  const source = fs.readFileSync(workspacePath, "utf8");
  assert.match(source, /Select all eligible on page \(\{eligibleProposals\.length\}\)/);
  assert.match(source, /selectAllEligibleRef\.current\.indeterminate = someEligibleSelected && !allEligibleSelected/);
  assert.match(source, /eligibleProposals\.length > 0 &&/);
  assert.match(source, /for \(const proposal of eligibleProposals\)/);
});
