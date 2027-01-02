import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { brotliCompressSync } from "node:zlib";

const cwd = fileURLToPath(new URL("../", import.meta.url));
const modules = ["./packages/engine/...", "./tools/...", "./apps/api/...", "./apps/monitor/...", "./apps/worker-packet/..."];
const raceFlags = process.argv.includes("--no-race") ? [] : ["-race"];

function run(command, args) {
  console.log(`==> ${command} ${args.join(" ")}`);
  execFileSync(command, args, { cwd, stdio: "inherit" });
}

function web(script) {
  // Windows distributes pnpm as a command shim.
  if (process.platform === "win32") run("cmd.exe", ["/d", "/c", "pnpm", "--dir", "apps/web", script]);
  else run("pnpm", ["--dir", "apps/web", script]);
}

try {
  const openApiArgs = [
    "--yes",
    "@redocly/cli@1.25.0",
    "lint",
    "apps/api/openapi.yaml",
    "--skip-rule", "no-server-example.com",
    "--skip-rule", "operation-4xx-response",
    "--skip-rule", "info-license",
  ];

  if (process.platform === "win32") {
    run("cmd.exe", ["/d", "/c", "npx", ...openApiArgs]);
  } else {
    run("npx", openApiArgs);
  }
  run("go", ["vet", ...modules]);
  run("go", ["test", ...raceFlags, "-cover", ...modules]);
  run("go", ["run", "./tools/rulepack-lint", "./rulepacks"]);
  run("go", ["run", "./tools/rulepack-test", "--mutate", "./rulepacks"]);
  const asOf = new Date().toISOString().slice(0, 10);
  run("go", [
    "run",
    "./tools/rulepack-diff",
    "--freshness",
    "--as-of",
    asOf,
    "./rulepacks",
  ]);
  web("build");
  const wasm = readFileSync(new URL("../apps/web/out/kenri.wasm", import.meta.url));
  const compressedSize = brotliCompressSync(wasm).length;
  const budgetFile = new URL("./wasm-budget-bytes.txt", import.meta.url);
  const budget = Number(readFileSync(budgetFile, "utf8").trim());

  if (!Number.isSafeInteger(budget) || budget <= 0) {
    throw new Error("scripts/wasm-budget-bytes.txt must contain a positive integer");
  }
  console.log(`WASM Brotli size: ${compressedSize} bytes (budget: ${budget} bytes)`);
  if (compressedSize > budget) throw new Error("The exported WASM exceeds the size budget");
  web("typecheck");
  web("test");
  run(process.execPath, ["scripts/check-doc-links.mjs"]);
  run(process.execPath, ["scripts/check-i18n.mjs"]);
  run(process.execPath, [
    "--test", "packages/consent/consent.test.mjs", "packages/consent/transparency.test.mjs",
    "packages/consent/sdjwt.test.mjs", "packages/packet/packet.test.mjs",
    "packages/sdk-ts/sdk.test.mjs", ".github/scripts/wocs-guard.test.js",
    ".github/scripts/workflows.test.js", "scripts/workspace-rpc-contract.test.mjs",
    "scripts/cli-imports.test.mjs", "scripts/check-doc-links.test.mjs",
    "scripts/check-i18n.test.mjs", "scripts/build-web-assets.test.mjs",
  ]);
  run(process.platform === "win32" ? "python" : "python3", [
    "-m", "unittest", "discover", "-s", "packages/sdk-py",
  ]);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
