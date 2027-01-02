import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

for (const script of ["check-doc-links", "check-i18n", "build-web-assets"]) {
  test(`importing ${script} needs no project data, writes or subprocesses`, () => {
    const output = execFileSync(process.execPath, [
      "--permission", "--allow-fs-read=.",
      "--input-type=module", "--eval", `await import("./${script}.mjs"); console.log("imported");`,
    ], { cwd: new URL(".", import.meta.url), encoding: "utf8" });

    assert.equal(output.trim(), "imported");
  });
}

test("direct execution through a symlink still reports a missing reference locale", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "kenri-cli-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, "apps/web/src/i18n"), { recursive: true });
  symlinkSync(
    fileURLToPath(new URL(".", import.meta.url)),
    join(cwd, "scripts"),
    process.platform === "win32" ? "junction" : "dir",
  );

  const result = spawnSync(process.execPath, ["scripts/check-i18n.mjs"], { cwd, encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /en\.json reference locale missing/);
});
