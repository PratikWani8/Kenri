import fs from 'node:fs';
import path from 'node:path';
import { isDirectRun } from './is-direct-run.mjs';

export function localeErrors(ref, data) {
  const errors = [];
  for (const k of Object.keys(ref).sort()) {
    if (!(k in data) || typeof data[k] !== 'string' || data[k].trim() === '') {
      errors.push(`missing or empty key "${k}"`);
    }
  }
  for (const k of Object.keys(data).sort()) {
    if (!(k in ref)) {
      errors.push(`extra unknown key "${k}"`);
    }
  }
  return errors;
}

function main() {
  const i18nDir = path.resolve('apps/web/src/i18n');
  const files = fs.readdirSync(i18nDir).filter((f) => f.endsWith('.json')).sort();
  if (!files.includes('en.json')) {
    console.error('ERROR: en.json reference locale missing');
    process.exitCode = 1;
    return;
  }

  const ref = JSON.parse(fs.readFileSync(path.join(i18nDir, 'en.json'), 'utf8'));
  let failed = false;
  for (const file of files) {
    const data = JSON.parse(fs.readFileSync(path.join(i18nDir, file), 'utf8'));
    for (const error of localeErrors(ref, data)) {
      console.error(`FAIL ${file}: ${error}`);
      failed = true;
    }
    if (!failed) {
      console.log(`OK   ${file} (${Object.keys(data).length} keys)`);
    }
  }
  if (failed) process.exitCode = 1;
}

if (isDirectRun(import.meta.url)) {
  main();
}
