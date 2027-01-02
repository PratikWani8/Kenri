"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import {
  clearCatalogCache,
  loadCachedCatalogSearch,
  saveCachedCatalogSearch,
  searchLivePrograms,
  programDetailHref,
  catalogReturnHref,
  saveProgramHref,
  toCheckFromLive,
  workspaceKey,
  type ProgramSearchResult,
  type ProgramSearchFacets,
} from "../lib/cloud-programs";
import { CategoryIcon, Icon } from "./ui-icon";
import { useI18n } from "./locale-provider";
import { countSupportedInputs } from "../lib/eligibility-answers";
import { classifyFreshness, resolveReviewDate } from "../lib/freshness";
import { groupRegions } from "../lib/region-search";
import { loadMoreLabelKey, shouldShowPaginationSummary } from "../lib/catalog-pagination";
import {
  SKELETON_CARD_COUNT,
  isRefreshingPreviousResults,
  resolveCatalogResultsView,
  resolveDisplayedFilters,
  type CatalogFilterSnapshot,
  type LoadedCatalogResult,
} from "../lib/catalog-state";
import {
  mergeBundlePrograms,
  searchBundlePrograms,
  REGIONAL_BUNDLES_CHANGED_EVENT,
  type CachedRegionalBundle,
} from "../lib/regional-bundle";
import { listRegionalBundles } from "../lib/vault-idb";

const popular = [
  { value: "Income & savings", labelKey: "catalog.popular_income_savings" },
  { value: "Health", labelKey: "catalog.popular_health" },
  { value: "Housing", labelKey: "catalog.popular_housing" },
  { value: "Education", labelKey: "catalog.popular_education" },
  { value: "Families", labelKey: "catalog.popular_families" },
] as const;
const pageSize = 9;

interface Filters {
  query: string;
  region: string;
  category: string;
  checksOnly: boolean;
}

const defaults: Filters = { query: "", region: "", category: "", checksOnly: false };

function readFilters(): Filters {
  const params = new URLSearchParams(window.location.search);
  return {
    query: params.get("q") ?? "",
    region: params.get("region") ?? "",
    category: params.get("support") ?? "",
    checksOnly: params.get("private") === "1",
  };
}

export function Catalog() {
  const { t } = useI18n();
  const [filters, setFilters] = useState<Filters>(defaults);
  const [ready, setReady] = useState(false);

  const [loadedResult, setLoadedResult] =
    useState<LoadedCatalogResult<ProgramSearchResult> | null>(null);
  const result = loadedResult?.result ?? null;
  const [offlineFilters, setOfflineFilters] =
    useState<CatalogFilterSnapshot | null>(null);
const [facets, setFacets] =
  useState<ProgramSearchFacets>({
    regions: [],
    categories: [],
  });
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [cloudError, setCloudError] = useState(false);
  const [usingCachedFallback, setUsingCachedFallback] = useState(false);
  const [cacheNotice, setCacheNotice] = useState("");
  const [retryTick, setRetryTick] = useState(0);
  const cacheGeneration = useRef(0);
  const [moreError, setMoreError] = useState(false);
  const [bundles, setBundles] = useState<CachedRegionalBundle[]>([]);

  // Verified regional bundles feed the offline catalog; Supabase
  // remains the directory source when it is reachable.
  useEffect(() => {
    const load = () => {
      listRegionalBundles<CachedRegionalBundle>()
        .then(setBundles)
        .catch(() => setBundles([]));
    };
    load();
    window.addEventListener(REGIONAL_BUNDLES_CHANGED_EVENT, load);
    return () => window.removeEventListener(REGIONAL_BUNDLES_CHANGED_EVENT, load);
  }, []);

  const grid = useRef<HTMLUListElement>(null);
  const nextFocus = useRef<number | null>(null);
  const forceRefresh = useRef(false);

  const activeRequest =
    useRef<AbortController | null>(null);

  function resetResults() {
    activeRequest.current?.abort("reset");
    nextFocus.current = null;

    setLoading(true);
    setLoadingMore(false);
    setCloudError(false);
    setUsingCachedFallback(false);
    setMoreError(false);
  }

  function retrySearch() {
    activeRequest.current?.abort("retry");
    forceRefresh.current = true;
    setLoadingMore(false);
    setMoreError(false);
    setRetryTick((previous) => previous + 1);
  }

  // Restore filters from the URL.
  useEffect(() => {
    const restore = () => {
      resetResults();
      setFilters(readFilters());
      setReady(true);
    };

    restore();

    window.addEventListener("popstate", restore);

    return () => {
      window.removeEventListener("popstate", restore);
    };
  }, []);

  // Fetch only the first page when filters change.
  useEffect(() => {
    if (!ready) return;

    const refresh = forceRefresh.current;
    forceRefresh.current = false;
    const clearGeneration = cacheGeneration.current;
    const controller = new AbortController();
    activeRequest.current = controller;

    setLoading(true);
    setCloudError(false);
    setUsingCachedFallback(false);

    const snapshot = { ...filters };
    const searchParams = {
      query: snapshot.query,
      region: snapshot.region,
      category: snapshot.category,
      hasCheck: snapshot.checksOnly,
      limit: pageSize,
    };

    const timer = window.setTimeout(() => {
      void searchLivePrograms(searchParams, controller.signal, { refresh })
        .then((page) => {
          if (controller.signal.aborted) return;

          if (!page.fromCache && cacheGeneration.current === clearGeneration) {
            saveCachedCatalogSearch(searchParams, page);
          }
          setLoadedResult({ result: page, filters: snapshot });
          setOfflineFilters(null);
          setFacets(page.facets);
          setUsingCachedFallback(Boolean(page.fromCache));
          setLoading(false);
        })
        .catch(() => {
          if (controller.signal.aborted) return;

          const cached = loadCachedCatalogSearch(searchParams);
          if (cached) {
            setLoadedResult({ result: cached, filters: snapshot });
            setOfflineFilters(null);
            setFacets(cached.facets);
            setUsingCachedFallback(true);
            setCloudError(false);
            setLoading(false);
            return;
          }

          setLoadedResult(null);
          setOfflineFilters(snapshot);
          setCloudError(true);
          setLoading(false);
        });
    }, 250);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
      activeRequest.current?.abort();
    };
  }, [filters, ready, retryTick]);

  // Restore keyboard focus after loading more programs.
  useEffect(() => {
    if (nextFocus.current === null) return;

    grid.current
      ?.querySelectorAll<HTMLAnchorElement>("h3 a")
      [nextFocus.current]?.focus();

    nextFocus.current = null;
  }, [result]);

  function change(next: Filters) {
    const url = new URL(window.location.href);

    const entries = {
      q: next.query,
      region: next.region,
      support: next.category,
      private: next.checksOnly ? "1" : "",
    };

    for (const [key, value] of Object.entries(entries)) {
      if (value) {
        url.searchParams.set(key, value);
      } else {
        url.searchParams.delete(key);
      }
    }

    window.history.replaceState(
      window.history.state,
      "",
      url,
    );

    resetResults();
    setFilters({ ...next });
  }

  async function loadMore() {
    if (
      loading ||
      loadingMore ||
      usingCachedFallback ||
      showOfflineFallback ||
      !loadedResult?.result.has_more ||
      !loadedResult.result.next_cursor
    ) {
      return;
    }

    const currentLoaded = loadedResult.result;
    const currentFilters = loadedResult.filters;
    const controller = new AbortController();

    activeRequest.current?.abort();
    activeRequest.current = controller;

    setLoadingMore(true);
    setMoreError(false);
    try {
      const page = await searchLivePrograms(
        {
          query: currentFilters.query,
          region: currentFilters.region,
          category: currentFilters.category,
          hasCheck: currentFilters.checksOnly,
          limit: pageSize,
          cursor: currentLoaded.next_cursor,
        },
        controller.signal,
      );

      if (controller.signal.aborted) return;

      if (
        page.has_more &&
        page.next_cursor?.id === currentLoaded.next_cursor?.id &&
        page.next_cursor?.published_at ===
          currentLoaded.next_cursor?.published_at
      ) {
        throw new Error("Pagination cursor did not advance.");
      }

      const existingIds = new Set(
        currentLoaded.programs.map((program) => program.id),
      );

      const newPrograms = page.programs.filter(
        (program) => !existingIds.has(program.id),
      );

      if (newPrograms.length > 0) {
        nextFocus.current = currentLoaded.programs.length;
      }

      setLoadedResult({
        result: {
          ...page,
          programs: [
            ...currentLoaded.programs,
            ...newPrograms,
          ],
        },
        filters: currentFilters,
      });

setFacets(page.facets);
    } catch {
      if (!controller.signal.aborted) {
        setMoreError(true);
      }
    } finally {
      if (!controller.signal.aborted) {
        setLoadingMore(false);
      }
    }
  }

  const { query, region, category, checksOnly } = filters;
  const displayedFilters = resolveDisplayedFilters(loadedResult, filters, offlineFilters);

  const bundleParams = {
    query: displayedFilters.query,
    region: displayedFilters.region,
    category: displayedFilters.category,
    hasCheck: displayedFilters.checksOnly,
  };
  const showOfflineFallback = Boolean(cloudError || offlineFilters);
  const displayResult = result
    ? mergeBundlePrograms(result, bundles, bundleParams)
    : showOfflineFallback
      ? searchBundlePrograms(bundles, bundleParams)
      : null;
  const bundleOnly = Boolean(showOfflineFallback && displayResult && displayResult.programs.length > 0);
  const displayFacets = displayResult?.facets ?? facets;

  const results = (displayResult?.programs ?? []).map((program) => ({
    ...program,
    hasCheck: Boolean(toCheckFromLive(program)),
  }));

  const regions = [
    ...new Set(displayFacets.regions.concat(region || [])),
  ].sort();

  const groupedRegions = groupRegions(regions);

  const categories = [
    ...new Set(displayFacets.categories.concat(category || [])),
  ].sort();
  const totalCount = displayResult?.total_count ?? 0;
  const catalogCount = displayResult?.catalog_count ?? 0;
  const resultsView = resolveCatalogResultsView({
    loading,
    cloudError,
    bundleOnly,
    resultCount: results.length,
  });
  const refreshingResults = isRefreshingPreviousResults({
    loading,
    resultCount: results.length,
  });


  return (
    <div className="catalog">
      <div className="filter-panel panel">
        <p className="screener-callout">
          <Link href="/screen/">{t("screener.catalog_link")}</Link>
        </p>
        <label className="search-field">{t("catalog.search_label")}<span className="search-input">
          <Icon name="search" />
          <input type="search" value={query} onChange={(event) => change({ ...filters, query: event.target.value })} placeholder={t("catalog.search_placeholder")} />
        </span></label>
        <div className="filters">
          <label>{t("catalog.region_label")}<select value={region} onChange={(event) => change({ ...filters, region: event.target.value })}>
            <option value="">{t("catalog.all_regions")}</option>
            {groupedRegions.map(({ group, regions: groupNames }) => (
              <optgroup key={group} label={group}>
                {groupNames.map((name) => <option key={name} value={name}>{name}</option>)}
              </optgroup>
            ))}
          </select></label>
          <label>{t("catalog.category_label")}<select value={category} onChange={(event) => change({ ...filters, category: event.target.value })}>
            <option value="">{t("catalog.all_categories")}</option>
            {categories.map((name) => <option key={name}>{name}</option>)}
          </select></label>
        </div>
        <div className="filter-options">
          <label className="checkbox"><input type="checkbox" checked={checksOnly} onChange={(event) => change({ ...filters, checksOnly: event.target.checked })} /> {t("catalog.checks_only")}</label>
          {(query || region || category || checksOnly) && <button className="text-button" type="button" onClick={() => change(defaults)}>{t("catalog.clear_filters")}</button>}
          <button
            className="text-button"
            type="button"
            onClick={async () => {
              const generation = cacheGeneration.current + 1;
              cacheGeneration.current = generation;
              const { removed, cleared } = await clearCatalogCache();
              if (cacheGeneration.current !== generation) return;
              if (!cleared) {
                setCacheNotice(t("catalog.cache_clear_failed"));
              } else if (removed > 0) {
                setCacheNotice(
                  t("catalog.cache_cleared_count").replace("{count}", String(removed)),
                );
              } else {
                setCacheNotice(t("catalog.cache_cleared_empty"));
              }
            }}
          >
            {t("catalog.clear_cache")}
          </button>
        </div>
        {cacheNotice && (
          <p className="form-hint" role="status">
            {cacheNotice}
          </p>
        )}
      </div>
      <div className="catalog-results" aria-busy={loading}>
        {bundleOnly && (
          <div className="checker-message" role="status">
            <span>Offline: showing verified regional bundle programs. The online directory is unreachable.</span>{" "}
            <button
              type="button"
              className="secondary"
              onClick={retrySearch}
            >
              {t("catalog.retry")}
            </button>
          </div>
        )}
        {cloudError && !bundleOnly && (
          <div className="checker-message" role="alert">
            <span>{t("catalog.cloud_error")}</span>{" "}
            <button
              type="button"
              className="secondary"
              onClick={retrySearch}
            >
              {t("catalog.retry")}
            </button>
          </div>
        )}
        {usingCachedFallback && (
          <div className="checker-message" role="status">
            <span>{t("catalog.cached_fallback")}</span>{" "}
            <button
              type="button"
              className="secondary"
              onClick={retrySearch}
            >
              {t("catalog.retry")}
            </button>
          </div>
        )}
        <div className="popular" role="group" aria-label={t("catalog.popular_label")}>
          {popular.map(({ value, labelKey }) => (
            <button
              key={value}
              type="button"
              aria-pressed={category === value}
              onClick={() => change({ ...filters, category: category === value ? "" : value })}
            >
              {t(labelKey)}
            </button>
          ))}
        </div>
        <p className="result-count" role="status">
          {loading
  ? t("catalog.loading")
  : cloudError && !bundleOnly
    ? t("catalog.unavailable")
    : `${totalCount} ${totalCount === 1 ? t("catalog.program_singular") : t("catalog.program_plural")}`}
        </p>
        {resultsView === "skeleton" && (
          <ul className="program-grid" aria-hidden="true">
            {Array.from({ length: SKELETON_CARD_COUNT }, (_, index) => (
              <li className="panel program-card skeleton-card" key={index}>
                <div className="card-top">
                  <span className="skeleton-block skeleton-icon" />
                  <span className="skeleton-block skeleton-tag" />
                </div>
                <span className="skeleton-block skeleton-meta" />
                <span className="skeleton-block skeleton-title" />
                <span className="skeleton-block skeleton-title short" />
                <span className="skeleton-block skeleton-line" />
                <span className="skeleton-block skeleton-line medium" />
                <span className="skeleton-block skeleton-line short" />
                <span className="skeleton-block skeleton-meta wide" />
                <div className="card-actions">
                  <span className="skeleton-block skeleton-arrow" />
                </div>
              </li>
            ))}
          </ul>
        )}
        {resultsView === "empty" && (
          <div className="panel empty">
            <CategoryIcon category="" />
            <h3>{catalogCount === 0 ? t("catalog.empty_title") : t("catalog.empty_filtered_title")}</h3>
            <p>{catalogCount === 0 ? t("catalog.empty_body") : t("catalog.empty_filtered_body")}</p>
            {catalogCount === 0
              ? <Link className="button secondary" href={workspaceKey ? "/workspace/" : "/#checks"}>{t(workspaceKey ? "catalog.open_workspace" : "nav.private_checks")}</Link>
              : <button className="secondary" type="button" onClick={() => change(defaults)}>{t("catalog.reset_search")}</button>}
          </div>
        )}
        {resultsView === "results" && (
          <>
            <ul
              className="program-grid"
              ref={grid}
              data-refreshing={refreshingResults ? "true" : undefined}
              inert={refreshingResults || undefined}
            >
              {results.map((program) => {
                const questionCount = countSupportedInputs(
                  program.rulepack_spec,
                  program.questions_spec,
                );
                const freshness = classifyFreshness(resolveReviewDate(program));
                return (
                  <li className="panel program-card" key={program.id}>
                    <div className="card-top">
                      <CategoryIcon category={displayedFilters.category || program.category} />
                      <span className={program.hasCheck ? "tag check-tag" : "tag"}>
                        {program.hasCheck ? `${t("catalog.private_check_tag")} · ${questionCount}q` : t("catalog.guidance_badge")}
                      </span>
                      <span className="tag" data-freshness={freshness.status}>
                        {t(`freshness.${freshness.status}`)}
                      </span>
                    </div>
                    <p className="card-meta">{program.region} <span aria-hidden="true">·</span> {program.category}</p>
                    <h3>
                      <Link
                        href={programDetailHref(program.id, catalogReturnHref(displayedFilters))}
                        prefetch={false}
                      >
                        {program.title}
                      </Link>
                    </h3>
                    <p className="card-description">{program.description}</p>
                    <p className="card-meta">
                      {program.authority} <span aria-hidden="true">·</span> {program.published_at.slice(0, 10)}
                    </p>
                    <div className="card-actions">
                      {workspaceKey && <Link className="card-save" href={saveProgramHref(`published-${program.id}`)}
                        aria-label={t("catalog.save_aria").replace("{title}", () => program.title)} prefetch={false}>{t("catalog.save_for_later")}</Link>}
                      <span className="card-arrow"><Icon name="arrow" /></span>
                    </div>
                  </li>
                );
              })}
            </ul>
            {!loading && !cloudError && shouldShowPaginationSummary({
              shown: results.length,
              total: totalCount,
              hasMore: !bundleOnly && !usingCachedFallback && Boolean(displayResult?.has_more),
            }) && (
  <div className="more-results">
    <p>
      {t("catalog.showing_summary")
        .replace("{shown}", String(results.length))
        .replace("{total}", String(totalCount))
        .replace("{label}", totalCount === 1 ? t("catalog.program_singular") : t("catalog.program_plural"))}
    </p>

    {moreError && (
      <p className="checker-message" role="alert">
        {t("catalog.more_error")}
      </p>
    )}

    {!bundleOnly && !usingCachedFallback && displayResult?.has_more && (
      <button
        className="secondary"
        type="button"
        disabled={loadingMore}
        onClick={() => void loadMore()}
      >
        {t(loadMoreLabelKey({ loadingMore, moreError }))}

        <Icon name="down" />
      </button>
    )}
  </div>
)}
          </>
        )}
      </div>
    </div>
  );
}
