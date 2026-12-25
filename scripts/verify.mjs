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
  const budget = 1200 * 1024;
  console.log(`WASM Brotli size: ${compressedSize} bytes (budget: ${budget} bytes)`);
  if (compressedSize > budget) throw new Error("The exported WASM exceeds the size budget");
  web("typecheck");
  web("test");
  run(process.execPath, ["scripts/check-doc-links.mjs"]);
  run(process.execPath, ["scripts/check-i18n.mjs"]);
  readFileSync(new URL("../apps/api/openapi.yaml", import.meta.url));
  run(process.execPath, [
    "--test", "packages/consent/consent.test.mjs", "packages/packet/packet.test.mjs",
    "packages/sdk-ts/sdk.test.mjs", ".github/scripts/wocs-guard.test.js",
    ".github/scripts/workflows.test.js",
  ]);
  run(process.platform === "win32" ? "python" : "python3", [
    "-m", "unittest", "discover", "-s", "packages/sdk-py",
  ]);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
