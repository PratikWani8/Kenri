import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const OUT_PAGES = [
  { route: '/', file: 'apps/web/out/index.html' },
  { route: '/programs/detail/', file: 'apps/web/out/programs/detail/index.html' },
  { route: '/workspace/', file: 'apps/web/out/workspace/index.html' },
];

function stripTags(html) {
  return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

function parseAttrs(attrString) {
  const attrs = new Map();
  for (const match of attrString.matchAll(/(?:^|\s)([a-zA-Z_:][a-zA-Z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    attrs.set(match[1].toLowerCase(), match[2] ?? match[3] ?? '');
  }
  return attrs;
}

function accessibleTextFromFragment(fragment) {
  const imgAlts = [...fragment.matchAll(/<img\b([^>]*)>/gi)]
    .map((m) => parseAttrs(m[1]).get('alt') ?? '')
    .filter((alt) => alt.trim().length > 0);
  const text = stripTags(fragment);
  return [text, ...imgAlts].filter(Boolean).join(' ').trim();
}

function collectIdsAndText(html) {
  const idCounts = new Map();
  const idText = new Map();
  for (const match of html.matchAll(/<([a-zA-Z][a-zA-Z0-9-]*)\b([^>]*)>/g)) {
    const attrs = parseAttrs(match[2]);
    const id = attrs.get('id');
    if (!id) continue;
    idCounts.set(id, (idCounts.get(id) ?? 0) + 1);
    const tag = match[1].toLowerCase();
    const start = (match.index ?? 0) + match[0].length;
    const closeIdx = html.indexOf(`</${tag}>`, start);
    const inner = closeIdx !== -1 ? html.slice(start, closeIdx) : '';
    const ariaLabel = attrs.get('aria-label') ?? '';
    idText.set(id, accessibleTextFromFragment(inner) || ariaLabel.trim());
  }
  return { idCounts, idText };
}

function resolveAccessibleName(attrs, innerHtml, idText, labelForText = '') {
  const ariaLabel = (attrs.get('aria-label') ?? '').trim();
  if (ariaLabel) return ariaLabel;
  const labelledBy = (attrs.get('aria-labelledby') ?? '').trim();
  if (labelledBy) {
    const resolved = labelledBy
      .split(/\s+/)
      .map((id) => idText.get(id) ?? '')
      .filter(Boolean)
      .join(' ')
      .trim();
    if (resolved) return resolved;
  }
  if (labelForText.trim()) return labelForText.trim();
  const contentText = accessibleTextFromFragment(innerHtml);
  if (contentText) return contentText;
  return (attrs.get('title') ?? '').trim();
}

function hexToRgb(hex) {
  const clean = hex.replace('#', '');
  const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean;
  const num = parseInt(full, 16);
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
}

function relativeLuminance(hex) {
  const [r, g, b] = hexToRgb(hex).map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(hexA, hexB) {
  const l1 = relativeLuminance(hexA);
  const l2 = relativeLuminance(hexB);
  const [lighter, darker] = l1 >= l2 ? [l1, l2] : [l2, l1];
  return (lighter + 0.05) / (darker + 0.05);
}

test('web portal source includes landmarks, live regions, visible focus, and reduced motion', () => {
  const layout = fs.readFileSync('apps/web/src/app/layout.tsx', 'utf8');
  const chrome = fs.readFileSync('apps/web/src/app/site-chrome.tsx', 'utf8');
  const page = fs.readFileSync('apps/web/src/app/page.tsx', 'utf8');
  const checker = fs.readFileSync('apps/web/src/app/programs/detail/eligibility-check.tsx', 'utf8');
  const screener = fs.readFileSync('apps/web/src/app/life-event-screener.tsx', 'utf8');
  const home = fs.readFileSync('apps/web/src/app/home-content.tsx', 'utf8');
  const css = fs.readFileSync('apps/web/src/app/globals.css', 'utf8');

  assert.match(layout, /<html\b[^>]*lang=/);
  assert.match(layout, /<html\b[^>]*dir=/);
  assert.match(page, /<main\b/);
  assert.match(chrome, /href="#main"/);
  assert.match(checker, /aria-live="polite"/);
  assert.match(home, /id="screen"/);
  assert.match(home, /aria-labelledby="screen-heading"/);
  assert.match(screener, /aria-live="polite"/);
  assert.match(screener, /aria-pressed=/);
  assert.match(screener, /<select/);
  assert.match(screener, /type="submit"/);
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

test('rendered static pages satisfy landmark uniqueness, ARIA integrity, accessible names, and skip links', (t) => {
  const missing = OUT_PAGES.filter((p) => !fs.existsSync(p.file));
  if (missing.length > 0) {
    t.skip(`Exported static pages not present (${missing.map((m) => m.file).join(', ')}); run next build first`);
    return;
  }

  for (const { route, file } of OUT_PAGES) {
    const html = fs.readFileSync(file, 'utf8');
    const { idCounts, idText } = collectIdsAndText(html);

    // 1. Document language & single main landmark
    assert.match(html, /<html\b[^>]*\blang="[^"]+"/i, `${route}: missing <html lang>`);
    const mainMatches = html.match(/<main\b/gi) ?? [];
    assert.equal(mainMatches.length, 1, `${route}: expected exactly 1 <main> landmark, found ${mainMatches.length}`);

    // 2. Skip link target exists
    assert.match(html, /href="#main"/i, `${route}: missing skip link to #main`);
    assert.ok(idCounts.has('main'), `${route}: skip link target id="main" not found`);

    // 3. Unique element IDs
    const duplicateIds = [...idCounts.entries()].filter(([, count]) => count > 1).map(([id]) => id);
    assert.deepEqual(duplicateIds, [], `${route}: duplicate element IDs found: ${duplicateIds.join(', ')}`);

    // 4. ARIA reference integrity (exact attributes only)
    for (const elMatch of html.matchAll(/<[a-zA-Z][a-zA-Z0-9-]*\b([^>]*)>/g)) {
      const attrs = parseAttrs(elMatch[1]);
      for (const refAttr of ['aria-labelledby', 'aria-describedby', 'aria-controls']) {
        const raw = attrs.get(refAttr);
        if (!raw) continue;
        for (const refId of raw.trim().split(/\s+/)) {
          assert.ok(idCounts.has(refId), `${route}: ${refAttr}="${refId}" references missing element ID`);
        }
      }
    }

    // 5. Heading presence on landing page and no skipped heading levels
    const headingLevels = [...html.matchAll(/<h([1-6])\b/gi)].map((m) => Number(m[1]));
    if (route === '/') {
      assert.ok(headingLevels.includes(1), `${route}: missing <h1> heading`);
    }
    for (let i = 1; i < headingLevels.length; i++) {
      assert.ok(
        headingLevels[i] <= headingLevels[i - 1] + 1,
        `${route}: heading level skipped from h${headingLevels[i - 1]} to h${headingLevels[i]}`
      );
    }

    // 6. Interactive buttons and links resolve a non-empty accessible name (including img[alt] and aria-labelledby)
    for (const btnMatch of html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/gi)) {
      const attrs = parseAttrs(btnMatch[1]);
      const name = resolveAccessibleName(attrs, btnMatch[2], idText);
      assert.ok(name.length > 0, `${route}: <button> missing resolved accessible name`);
    }

    for (const linkMatch of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
      const attrs = parseAttrs(linkMatch[1]);
      const name = resolveAccessibleName(attrs, linkMatch[2], idText);
      assert.ok(name.length > 0, `${route}: <a> missing resolved accessible name`);
    }

    // 7. Form inputs/selects resolve non-empty accessible labels
    const labelForText = new Map();
    const wrappedLabelRanges = [];
    for (const lblMatch of html.matchAll(/<label\b([^>]*)>([\s\S]*?)<\/label>/gi)) {
      const lblAttrs = parseAttrs(lblMatch[1]);
      const text = accessibleTextFromFragment(lblMatch[2]);
      const forId = lblAttrs.get('for');
      if (forId && text) labelForText.set(forId, text);
      if (text) wrappedLabelRanges.push([lblMatch.index ?? 0, (lblMatch.index ?? 0) + lblMatch[0].length]);
    }
    for (const ctrlMatch of html.matchAll(/<(input|select|textarea)\b([^>]*)>/gi)) {
      const tag = ctrlMatch[1].toLowerCase();
      const attrs = parseAttrs(ctrlMatch[2]);
      const pos = ctrlMatch.index ?? -1;
      const type = (attrs.get('type') ?? '').toLowerCase();
      if (tag === 'input' && (type === 'hidden' || type === 'submit' || type === 'button')) continue;
      const id = attrs.get('id') ?? '';
      const resolvedName = resolveAccessibleName(attrs, '', idText, id ? labelForText.get(id) ?? '' : '');
      const hasWrappedLabel = wrappedLabelRanges.some(([start, end]) => pos >= start && pos <= end);
      assert.ok(resolvedName.length > 0 || hasWrappedLabel, `${route}: <${tag}> (id=${id || 'none'}) missing accessible label`);
    }
  }
});

test('CSS tokens meet WCAG AA contrast ratios and global :focus-visible outline is active', () => {
  const cssPath = path.join('apps/web/src/app/globals.css');
  const css = fs.readFileSync(cssPath, 'utf8');

  // Global :focus-visible rule must define a visible outline (not none/0)
  const focusMatch = css.match(/(?:^|\n)\s*:focus-visible\s*\{([^}]+)\}/);
  assert.ok(focusMatch, 'missing global :focus-visible rule');
  assert.match(focusMatch[1], /outline:\s*(?!none\b|0\b)[^;]+/i);

  // Extract :root hex color tokens and verify WCAG 2.1 AA contrast (>= 4.5:1 for normal text)
  const rootMatch = css.match(/:root\s*\{([^}]+)\}/);
  assert.ok(rootMatch, 'missing :root token block');
  const tokens = new Map();
  for (const m of rootMatch[1].matchAll(/(--[a-z-]+)\s*:\s*(#[0-9a-fA-F]{3,6})\s*;/g)) {
    tokens.set(m[1], m[2]);
  }

  const normalTextPairs = [
    ['--ink', '--paper'],
    ['--ink', '--white'],
    ['--ink', '--lilac'],
    ['--muted', '--paper'],
    ['--muted', '--white'],
    ['--violet', '--paper'],
    ['--violet', '--white'],
    ['--white', '--ink'],
  ];

  for (const [fgToken, bgToken] of normalTextPairs) {
    const fg = tokens.get(fgToken);
    const bg = tokens.get(bgToken);
    assert.ok(fg && bg, `missing color token for pair ${fgToken} / ${bgToken}`);
    const ratio = contrastRatio(fg, bg);
    assert.ok(
      ratio >= 4.5,
      `WCAG AA contrast failed for ${fgToken} (${fg}) on ${bgToken} (${bg}): ${ratio.toFixed(2)}:1 < 4.5:1`
    );
  }
});
