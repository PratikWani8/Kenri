import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDirectRun } from "./is-direct-run.mjs";

export function validateProgram(program, seenSlugs) {
  if (!/^[a-z0-9-]+$/.test(program.slug) || seenSlugs.has(program.slug)) {
    throw new Error(`Invalid or duplicate program URL: ${program.slug}`);
  }
  for (const url of [program.source, program.apply].filter(Boolean)) {
    if (new URL(url).protocol !== "https:") throw new Error(`Expected an HTTPS source for ${program.slug}`);
  }
}

export function validateRulepack(program, rulepack) {
  if (rulepack.id !== program.check.id || !["draft", "reviewed", "source-verified"].includes(rulepack.status)) {
    throw new Error(`Unexpected rulepack identity or status for ${program.slug}`);
  }
  if (rulepack.inputs.length !== Object.keys(program.check.questions).length ||
      rulepack.inputs.some(({ id, type }) => !Object.hasOwn(program.check.questions, id) || !["bool", "int", "money"].includes(type)) ||
      rulepack.criteria.some(({ id, kind }) => kind !== "verify" && !Object.hasOwn(program.check.criteria, id))) {
    throw new Error(`Form metadata does not match rulepack ${rulepack.id}`);
  }
}

function main() {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const publicDir = join(root, "apps/web/public");
  const runGo = (args, options) => execFileSync("go", args, { cwd: root, encoding: "utf8", ...options });

  const { programs } = JSON.parse(readFileSync(join(root, "apps/web/src/lib/programs.json"), "utf8"));
  const checks = {};
  const seenSlugs = new Set();
  for (const program of programs) {
    validateProgram(program, seenSlugs);
    seenSlugs.add(program.slug);
    if (!program.check) continue;

    const { rulepack, review_due } = JSON.parse(runGo(["run", "./tools/bundle", "web", program.check.path]));
    validateRulepack(program, rulepack);
    checks[program.slug] = { rulepack, review_due };
  }
  const goroot = runGo(["env", "GOROOT"]).trim();
  const runtime = ["lib", "misc"].map((dir) => join(goroot, dir, "wasm", "wasm_exec.js")).find(existsSync);
  if (!runtime) throw new Error("Go WebAssembly runtime was not found in GOROOT");

  runGo(["build", "-ldflags=-s -w", "-o", join(publicDir, "kenri.wasm"), "./packages/engine/cmd/wasm"], {
    env: { ...process.env, GOOS: "js", GOARCH: "wasm" },
    stdio: "inherit",
  });
  copyFileSync(runtime, join(publicDir, "kenri-wasm-runtime.js"));
  writeFileSync(join(publicDir, "checks.json"), JSON.stringify(checks));
  // Generate the standalone eligibility widget distribution.
  const widgetSourceDir = join(
    root,
    "packages/sdk-ts/widget",
  );

  const widgetOutputDir = join(
    publicDir,
    "widget",
  );

  mkdirSync(widgetOutputDir, {
    recursive: true,
  });

  const widgetModules = [
    "kenri-check.mjs",
    "checker-core.mjs",
    "wasm-loader.mjs",
  ];

  for (const filename of widgetModules) {
    copyFileSync(
      join(widgetSourceDir, filename),
      join(widgetOutputDir, filename),
    );
  }

  // Reuse the existing compiled Go WASM binary.
  copyFileSync(
    join(publicDir, "kenri.wasm"),
    join(widgetOutputDir, "kenri.wasm"),
  );

  // Reuse the runtime matching the compiled Go version.
  copyFileSync(
    join(publicDir, "kenri-wasm-runtime.js"),
    join(widgetOutputDir, "kenri-wasm-runtime.js"),
  );

  console.log("Standalone Kenri widget assets generated.");
  // Generate a standalone example using an existing rulepack.
  const demoProgram = programs.find(
    (program) => program.slug === "tv-licence",
  );

  const demoCheck = checks["tv-licence"];

  if (!demoProgram?.check || !demoCheck?.rulepack) {
    throw new Error(
      "Widget demonstration rulepack is unavailable.",
    );
  }

  const demoConfig = {
    rulepack_spec: demoCheck.rulepack,

    review_due: demoCheck.review_due,

    questions_spec: demoProgram.check.questions,

    criteria_spec: demoProgram.check.criteria,
  };

  writeFileSync(
    join(widgetOutputDir, "demo-rulepack.json"),
    JSON.stringify(demoConfig, null, 2),
  );

  for (const filename of ["index.html", "demo.mjs"]) {
    copyFileSync(
      join(widgetSourceDir, "examples", filename),
      join(widgetOutputDir, filename),
    );
  }
}

if (isDirectRun(import.meta.url)) {
  main();
}
