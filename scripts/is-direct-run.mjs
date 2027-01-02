import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export function isDirectRun(moduleUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(moduleUrl));
  } catch {
    // stdin and eval can supply an argument that isn't a file.
    return false;
  }
}
