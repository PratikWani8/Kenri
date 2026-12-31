import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { loadMoreLabelKey, shouldShowPaginationSummary } from "../src/lib/catalog-pagination.ts";

const catalogPath = "apps/web/src/app/catalog.tsx";

test("summary shows while the server has more pages, even when merged bundles fill the page", () => {
  // 9 cloud programs + 3 offline bundle programs on screen, total also counts the bundles.
  assert.equal(shouldShowPaginationSummary({ shown: 12, total: 12, hasMore: true }), true);
});

test("summary shows when fewer programs are shown than the total", () => {
  assert.equal(shouldShowPaginationSummary({ shown: 9, total: 20, hasMore: false }), true);
});

test("summary hides once everything is shown and there are no more pages", () => {
  // Previously `total > pageSize` kept it visible after the last page when bundles pushed the total over 9.
  assert.equal(shouldShowPaginationSummary({ shown: 12, total: 12, hasMore: false }), false);
  assert.equal(shouldShowPaginationSummary({ shown: 0, total: 0, hasMore: false }), false);
});

test("load-more label switches to retry after a failed load", () => {
  assert.equal(loadMoreLabelKey({ loadingMore: false, moreError: false }), "catalog.load_more");
  assert.equal(loadMoreLabelKey({ loadingMore: false, moreError: true }), "catalog.retry_load_more");
  // While a retry is in flight the loading label wins.
  assert.equal(loadMoreLabelKey({ loadingMore: true, moreError: true }), "catalog.loading_more");
  assert.equal(loadMoreLabelKey({ loadingMore: true, moreError: false }), "catalog.loading_more");
});

test("catalog uses the pagination rules instead of the page-size check", () => {
  const ui = fs.readFileSync(catalogPath, "utf8");
  assert.doesNotMatch(ui, /totalCount > pageSize/);
  assert.match(ui, /shouldShowPaginationSummary\(\{\s+shown: results\.length,\s+total: totalCount,\s+hasMore: !bundleOnly && !usingCachedFallback && Boolean\(displayResult\?\.has_more\),/);
  assert.match(ui, /t\(loadMoreLabelKey\(\{ loadingMore, moreError \}\)\)/);
});

test("retry label exists in every locale", () => {
  for (const file of fs.readdirSync("apps/web/src/i18n").filter((name) => name.endsWith(".json"))) {
    const dict = JSON.parse(fs.readFileSync(`apps/web/src/i18n/${file}`, "utf8"));
    assert.equal(typeof dict["catalog.retry_load_more"], "string", file);
    assert.ok(dict["catalog.retry_load_more"].trim().length > 0, file);
    assert.notEqual(dict["catalog.retry_load_more"], dict["catalog.load_more"], file);
  }
  const en = JSON.parse(fs.readFileSync("apps/web/src/i18n/en.json", "utf8"));
  assert.equal(en["catalog.retry_load_more"], "Retry loading more");
});
