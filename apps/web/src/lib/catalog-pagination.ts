// Pagination display rules for the public catalog. The total can include
// programs merged in from offline regional bundles, so the summary is driven by
// what is actually shown and whether the server has more pages, not by page size.

export interface PaginationSummaryState {
  shown: number;
  total: number;
  hasMore: boolean;
}

/** Show "Showing X of Y" whenever some programs are not on screen yet. */
export function shouldShowPaginationSummary({ shown, total, hasMore }: PaginationSummaryState): boolean {
  return shown < total || hasMore;
}

export interface LoadMoreState {
  loadingMore: boolean;
  moreError: boolean;
}

/** i18n key for the load-more button: loading, retry after a failed load, or the default. */
export function loadMoreLabelKey({ loadingMore, moreError }: LoadMoreState): string {
  if (loadingMore) return "catalog.loading_more";
  if (moreError) return "catalog.retry_load_more";
  return "catalog.load_more";
}
