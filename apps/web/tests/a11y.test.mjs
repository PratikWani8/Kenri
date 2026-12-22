import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import axe from 'axe-core';

const OUT_DIR = path.resolve('apps/web/out');

const ROUTES = [
  { route: '/', file: path.join(OUT_DIR, 'index.html') },
  { route: '/programs/detail/', file: path.join(OUT_DIR, 'programs/detail/index.html') },
  { route: '/workspace/', file: path.join(OUT_DIR, 'workspace/index.html') },
];

const ARIA_ID_REF_ATTRS = [
  'aria-labelledby',
  'aria-describedby',
  'aria-controls',
  'aria-owns',
];

function getAccessibleName(el, doc) {
  const ariaLabel = el.getAttribute('aria-label')?.trim();
  if (ariaLabel) return ariaLabel;

  const labelledBy = el.getAttribute('aria-labelledby')?.trim();
  if (labelledBy) {
    const text = labelledBy
      .split(/\s+/)
      .map((id) => doc.getElementById(id)?.textContent?.trim() ?? '')
      .filter(Boolean)
      .join(' ');
    if (text) return text;
  }

  if (el.id) {
    const label = [...doc.querySelectorAll('label[for]')].find(
      (candidate) => candidate.getAttribute('for') === el.id,
    );
    if (label?.textContent?.trim()) return label.textContent.trim();
  }

  const wrappingLabel = el.closest('label');
  if (wrappingLabel?.textContent?.trim()) return wrappingLabel.textContent.trim();

  if (el.tagName === 'INPUT') {
    const type = (el.getAttribute('type') || 'text').toLowerCase();
    if (type === 'submit' || type === 'reset' || type === 'button') {
      const val = el.getAttribute('value')?.trim();
      if (val) return val;
    }
    const placeholder = el.getAttribute('placeholder')?.trim();
    if (placeholder) return placeholder;
  }

  const title = el.getAttribute('title')?.trim();
  if (title) return title;

  return el.textContent?.trim() ?? '';
}

function validateLandmarks(doc) {
  const issues = [];
  const mains = doc.querySelectorAll('main, [role="main"]');
  if (mains.length === 0) {
    issues.push('Missing <main> landmark.');
  } else if (mains.length > 1) {
    issues.push(`Expected 1 <main> landmark, found ${mains.length}.`);
  }

  if (doc.querySelectorAll('h1').length === 0) {
    issues.push('Missing <h1> heading.');
  }

  const navs = [...doc.querySelectorAll('nav, [role="navigation"]')];
  if (navs.length > 1) {
    const seen = new Set();
    for (const nav of navs) {
      const name = (
        nav.getAttribute('aria-label')?.trim() ||
        nav.getAttribute('aria-labelledby')?.trim() ||
        ''
      ).toLowerCase();
      if (!name) {
        issues.push('Multiple <nav> landmarks present, but one is missing an accessible name.');
      } else if (seen.has(name)) {
        issues.push(`Duplicate <nav> accessible name: "${name}".`);
      } else {
        seen.add(name);
      }
    }
  }
  return issues;
}

function validateAriaReferences(doc) {
  const issues = [];
  const idCounts = new Map();
  for (const el of doc.querySelectorAll('[id]')) {
    const id = el.id;
    idCounts.set(id, (idCounts.get(id) ?? 0) + 1);
  }
  for (const [id, count] of idCounts) {
    if (id && count > 1) {
      issues.push(`Duplicate element id="${id}" (${count} occurrences).`);
    }
  }

  for (const attr of ARIA_ID_REF_ATTRS) {
    for (const el of doc.querySelectorAll(`[${attr}]`)) {
      const raw = el.getAttribute(attr)?.trim();
      if (!raw) continue;
      for (const id of raw.split(/\s+/)) {
        if (!doc.getElementById(id)) {
          issues.push(`${el.tagName.toLowerCase()} has ${attr}="${raw}" referencing missing id="${id}".`);
        }
      }
    }
  }
  return issues;
}

function validateAccessibleNames(doc) {
  const issues = [];
  const selector = 'button, a[href], input:not([type="hidden"]), select, textarea';
  for (const el of doc.querySelectorAll(selector)) {
    if (el.getAttribute('aria-hidden') === 'true') continue;
    const name = getAccessibleName(el, doc);
    if (!name) {
      const snippet = el.outerHTML.slice(0, 120);
      issues.push(`Interactive element missing accessible name: ${snippet}`);
    }
  }
  return issues;
}

function formatAxeViolations(route, violations) {
  return violations
    .map((v) => {
      const nodes = v.nodes
        .slice(0, 5)
        .map((n) => `    - ${n.html}\n      ${n.failureSummary ?? ''}`.trimEnd())
        .join('\n');
      return [
        `[${route}] ${v.id} (${v.impact ?? 'unknown'}) — ${v.nodes.length} node(s): ${v.help}`,
        `  More info: ${v.helpUrl}`,
        nodes,
      ].join('\n');
    })
    .join('\n\n');
}

function loadRouteDom(route, file) {
  const html = fs.readFileSync(file, 'utf8');
  return new JSDOM(html, {
    url: `http://localhost:3000${route}`,
    pretendToBeVisual: true,
  });
}

test('DOM validators catch missing accessible names, broken ARIA refs, and duplicate IDs', () => {
  const badDom = new JSDOM(`
    <!doctype html>
    <html lang="en">
      <body>
        <main><h1 id="dup">Title</h1><h2 id="dup">Sub</h2></main>
        <section aria-labelledby="missing-heading"></section>
        <button></button>
        <input type="text" id="orphan" />
      </body>
    </html>
  `);
  const doc = badDom.window.document;

  const ariaIssues = validateAriaReferences(doc);
  assert.ok(ariaIssues.some((i) => i.includes('Duplicate element id="dup"')), ariaIssues.join('\n'));
  assert.ok(ariaIssues.some((i) => i.includes('missing id="missing-heading"')), ariaIssues.join('\n'));

  const nameIssues = validateAccessibleNames(doc);
  assert.ok(nameIssues.some((i) => i.includes('<button>')), nameIssues.join('\n'));
  assert.ok(nameIssues.some((i) => i.includes('id="orphan"')), nameIssues.join('\n'));
});

for (const { route, file } of ROUTES) {
  test(`rendered DOM accessibility and axe-core audit: ${route}`, async (t) => {
    if (!fs.existsSync(file)) {
      if (process.env.CI) {
        assert.fail(`Exported route missing for CI a11y audit: ${file}. Run "pnpm --dir apps/web build" first.`);
      }
      t.skip(`Exported build missing (${file}); run "pnpm --dir apps/web build" to execute DOM/axe audits.`);
      return;
    }

    const dom = loadRouteDom(route, file);
    const { window } = dom;
    const { document } = window;

    try {
      const landmarkIssues = validateLandmarks(document);
      assert.equal(landmarkIssues.length, 0, `${route} landmark issues:\n${landmarkIssues.join('\n')}`);

      const ariaIssues = validateAriaReferences(document);
      assert.equal(ariaIssues.length, 0, `${route} ARIA reference issues:\n${ariaIssues.join('\n')}`);

      const nameIssues = validateAccessibleNames(document);
      assert.equal(nameIssues.length, 0, `${route} accessible name issues:\n${nameIssues.join('\n')}`);

      // jsdom does not compute CSS layout/colors, so color-contrast cannot run accurately here.
      // Follow-up (#325): add a Playwright + Chromium job serving apps/web/out/ to run
      // axe-core with color-contrast enabled across /, /programs/detail/, and /workspace/.
      const results = await axe.run(document.documentElement, {
        rules: {
          'color-contrast': { enabled: false },
        },
      });
      assert.equal(
        results.violations.length,
        0,
        `axe-core violations on ${route}:\n\n${formatAxeViolations(route, results.violations)}`,
      );
    } finally {
      window.close();
    }
  });
}

test('styles and client components retain focus, reduced motion, and live-region semantics', () => {
  const layout = fs.readFileSync('apps/web/src/app/layout.tsx', 'utf8');
  const chrome = fs.readFileSync('apps/web/src/app/site-chrome.tsx', 'utf8');
  const checker = fs.readFileSync('apps/web/src/app/programs/detail/eligibility-check.tsx', 'utf8');
  const screener = fs.readFileSync('apps/web/src/app/life-event-screener.tsx', 'utf8');
  const css = fs.readFileSync('apps/web/src/app/globals.css', 'utf8');

  assert.match(layout, /<html\b[^>]*lang=/);
  assert.match(layout, /<html\b[^>]*dir=/);
  assert.match(chrome, /href="#main"/);
  assert.match(checker, /aria-live="polite"/);
  assert.match(screener, /aria-live="polite"/);
  assert.match(css, /:focus-visible/);
  assert.match(css, /prefers-reduced-motion:\s*reduce/);
});

test('workspace editorial summary uses accessible headings, labels, and table semantics', () => {
  const workspace = fs.readFileSync('apps/web/src/app/workspace/workspace.tsx', 'utf8');

  assert.match(workspace, /aria-labelledby="workspace-summary-heading"/);
  assert.match(workspace, /<h2 id="workspace-summary-heading">/);
  assert.match(workspace, /<dl className="workspace-summary-metrics">/);
  assert.match(workspace, /aria-labelledby="coverage-region-heading"/);
  assert.match(workspace, /aria-labelledby="coverage-category-heading"/);
  assert.match(workspace, /aria-labelledby="freshness-review-heading"/);
  assert.match(workspace, /<th scope="col">/);
});
