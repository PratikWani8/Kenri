const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const dir = path.join(__dirname, '..', 'workflows');
const workflows = fs.readdirSync(dir)
  .filter((name) => /\.ya?ml$/.test(name))
  .map((name) => ({ name, source: fs.readFileSync(path.join(dir, name), 'utf8').replace(/\r\n/g, '\n') }));

// Each job is a two-space key under `jobs:`; its own keys sit at four spaces.
function jobsOf(source) {
  const body = source.split(/^jobs:.*\n/m)[1] ?? '';
  return body.split(/^(?=  [\w-]+:)/m).filter((block) => /^  [\w-]+:/.test(block));
}

test('workflows are found and every one defines a job', () => {
  assert.ok(workflows.length > 0);
  for (const { name, source } of workflows) assert.ok(jobsOf(source).length > 0, name);
});

test('actions are pinned to full commit SHAs', () => {
  for (const { name, source } of workflows) {
    for (const [, ref] of source.matchAll(/^\s*(?:- )?uses:\s*["']?([^\s"'#]+)/gm)) {
      if (ref.startsWith('./')) continue;
      assert.match(ref, /@[0-9a-f]{40}$/, `${name}: ${ref}`);
    }
  }
});

test('permissions are empty at the top level and declared on every job', () => {
  for (const { name, source } of workflows) {
    assert.match(source, /^permissions: \{\}$/m, `${name}: top-level permissions must be {}`);
    for (const job of jobsOf(source)) {
      assert.match(job, /^    permissions:/m, `${name}: job ${job.split(':')[0].trim()} must declare permissions`);
    }
  }
});

test('pull_request_target is never used', () => {
  for (const { name, source } of workflows) assert.doesNotMatch(source, /^\s*pull_request_target:/m, name);
});

test('Go versions come from .go-version or go.work', () => {
  for (const { name, source } of workflows) {
    assert.doesNotMatch(source, /^\s*go-version:/m, `${name}: use go-version-file`);
    const setups = source.match(/uses: actions\/setup-go@/g) ?? [];
    const files = source.match(/^\s*go-version-file: (?:\.go-version|go\.work)$/gm) ?? [];
    assert.equal(files.length, setups.length, name);
  }
});
