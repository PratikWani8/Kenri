import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import {
  parseCliArgs,
  runImport,
  toGovUkPrograms,
  writeImportSnapshot,
} from "./import-official-programs.mjs";

export function toPrograms(batches, curated, checkedOn) {
  return toGovUkPrograms(batches, curated, checkedOn);
}

export async function main(args) {
  // Keep `node scripts/import-govuk-programs.mjs [--write]` working while supporting `--source` and `--out`.
  const hasExplicitSource = args.some((arg) => arg === "--source" || arg === "--sources" || arg === "--all");
  const parsed = hasExplicitSource
    ? parseCliArgs(args)
    : parseCliArgs(["--source", "govuk", ...args]);

  const catalogDir = new URL("../apps/web/src/lib/", import.meta.url);
  const { programs: curated } = JSON.parse(await readFile(new URL("programs.json", catalogDir), "utf8"));
  const { programs, errors } = await runImport(parsed, { curated });
  for (const failure of errors) {
    console.error(`[warn] adapter ${failure.source} failed: ${failure.error}`);
  }
  if (!programs.length) throw new Error("No official guides matched the import");

  await writeImportSnapshot(parsed, programs, catalogDir);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.cause?.message ?? error.message);
    process.exitCode = 1;
  });
}
