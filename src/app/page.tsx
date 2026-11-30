"use client";

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { SearchBar } from "@/components/SearchBar";
import { SearxngToggle } from "@/components/SearxngToggle";
import { ModelGrid } from "@/components/ModelGrid";
import { SearchHistory, addToHistory } from "@/components/SearchHistory";
import { SortDropdown } from "@/components/SortDropdown";
import { ColumnSlider } from "@/components/ColumnSlider";
import { ExternalSearchLinks } from "@/components/ExternalSearchLinks";
import { FilterBar } from "@/components/FilterBar";
import { LogoLoader } from "@/components/LogoLoader";
import { LogoMark } from "@/components/LogoMark";
import { sortResults } from "@/lib/sorting";
import { applyFilters, DEFAULT_FILTERS, mergeDuplicates, parseQuery, ResultFilters } from "@/lib/filters";
import { isEmbeddedOrca } from "@/lib/sendToOrca";
import { streamSearch } from "@/lib/searchStream";
import { readUrlState, writeUrlState } from "@/lib/urlState";
import { onSourcesChanged, useSourceFilter } from "@/lib/useSourceFilter";
import { setSearchProgress, SourceState } from "@/lib/useResultCounts";
import { ModelResult, Platform, SearchStreamEvent, SortOption } from "@/lib/types";

const SUGGESTIONS = ["benchy", "articulated dragon", "gridfinity", "phone stand", "cable clip"];
const EMBEDDED_BATCH = 24;
const noSubscription = () => () => {};
const notEmbedded = () => false;

type States = Partial<Record<Platform, SourceState>>;

export default function Home() {
  // Results per loaded page, so "best of each site" ranks within a page and
  // models loaded by scrolling are added below instead of reshuffling above.
  const [pages, setPages] = useState<ModelResult[][]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [searched, setSearched] = useState(false);
  const [searchTime, setSearchTime] = useState<number>(0);
  const [sortBy, setSortBy] = useState<SortOption>("fair");
  const [filters, setFilters] = useState<ResultFilters>(DEFAULT_FILTERS);
  const [columns, setColumns] = useState(4);
  const embedded = useSyncExternalStore(noSubscription, isEmbeddedOrca, notEmbedded);
  const [visibleLimit, setVisibleLimit] = useState(EMBEDDED_BATCH);
  // The query as typed, including "-word" exclusions.
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);
  const [activeSources, setActiveSources] = useState<Platform[]>([]);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);
  const [autoLoadPaused, setAutoLoadPaused] = useState(false);
  const [states, setStates] = useState<States>({});
  const [errors, setErrors] = useState<Partial<Record<Platform, string>>>({});
  // Cancels the stream of a search that's been replaced by a newer one.
  const abortRef = useRef<AbortController | null>(null);
  // Read by the sidebar-filter subscription below, which outlives renders.
  const queryRef = useRef("");
  const searchedSourcesRef = useRef<Platform[]>([]);
  const seenUrlsRef = useRef(new Set<string>());
  const searchStartRef = useRef<number>(0);

  const { available, enabled } = useSourceFilter();
  const { search: parsedSearch, excludes } = useMemo(() => parseQuery(query), [query]);
  const enabledSet = useMemo(() => new Set(enabled), [enabled]);

  const allResults = useMemo(() => pages.flat(), [pages]);
  const shownResults = useMemo(() => {
    const visible = (list: ModelResult[]) =>
      applyFilters(list.filter((r) => enabledSet.has(r.platform)), filters, excludes);
    const sorted =
      sortBy === "fair"
        ? pages.flatMap((p) => sortResults(visible(p), "fair"))
        : sortResults(visible(allResults), sortBy);
    return filters.mergeDuplicates ? mergeDuplicates(sorted) : sorted;
  }, [pages, allResults, enabledSet, filters, excludes, sortBy]);
  const visibleModels = useMemo(
    () => (embedded ? shownResults.slice(0, visibleLimit) : shownResults),
    [embedded, shownResults, visibleLimit],
  );

  const platformCounts = useMemo(
    () =>
      allResults.reduce<Partial<Record<Platform, number>>>((acc, r) => {
        acc[r.platform] = (acc[r.platform] || 0) + 1;
        return acc;
      }, {}),
    [allResults],
  );
  const failedSources = useMemo(
    () => enabled.filter((p) => states[p] === "failed"),
    [states, enabled],
  );
  // TraceParts only covers the configured catalog. Offer its wider search if
  // there were no catalog matches, but not just because the next page is empty.
  const searchedPlatforms = useMemo(
    () =>
      enabled.filter((p) => (p === "traceparts" ? !!platformCounts[p] : states[p] === "ok" || states[p] === "empty")),
    [enabled, platformCounts, states],
  );
  const { totalSources, answeredCount, progressPct } = useMemo(() => {
    const vals = Object.values(states);
    const total = vals.length;
    const pending = vals.filter((s) => s === "pending").length;
    const answered = total - pending;
    return {
      totalSources: total,
      answeredCount: answered,
      progressPct: total > 0 ? Math.round((answered / total) * 100) : 0,
    };
  }, [states]);

  // Let the server get past sites' bot checks while the user is still typing.
  useEffect(() => {
    fetch("/api/warmup", { method: "POST" }).catch(() => {});
  }, []);

  // Show per-site progress next to each site in the sidebar filter.
  useEffect(() => {
    setSearchProgress(searched ? { counts: platformCounts, states, errors } : null);
  }, [searched, platformCounts, states, errors]);
  useEffect(() => () => setSearchProgress(null), []);

  // Sort and filter changes rewrite the address bar without a new history entry.
  useEffect(() => {
    if (queryRef.current) writeUrlState({ query: queryRef.current, sort: sortBy, filters }, false);
  }, [sortBy, filters]);

  /** Streams one page of results, adding each site's models as they come. */
  const runPage = async (
    search: string,
    pageNo: number,
    sources: Platform[],
    controller: AbortController,
    onSource: (e: Extract<SearchStreamEvent, { type: "source" }>, fresh: ModelResult[]) => void,
  ) => {
    setStates((prev) => ({ ...prev, ...Object.fromEntries(sources.map((p) => [p, "pending"])) }));
    const all = sources.length === available.length;
    const inWebView = isEmbeddedOrca();
    const deadline = inWebView ? AbortSignal.timeout(45_000) : undefined;
    try {
      await streamSearch(
        search,
        pageNo,
        all ? undefined : sources,
        (event) => {
          if (controller.signal.aborted) return;
          if (event.type === "error") throw new Error(event.error);
          if (event.type !== "source") return;
          const fresh = event.results.filter((r) => !seenUrlsRef.current.has(r.url));
          fresh.forEach((r) => seenUrlsRef.current.add(r.url));
          if (fresh.length) {
            setPages((prev) => {
              const next = [...prev];
              next[pageNo - 1] = [...(next[pageNo - 1] || []), ...fresh];
              return next;
            });
          }
          setStates((prev) => ({ ...prev, [event.platform]: event.status }));
          if (event.error) setErrors((prev) => ({ ...prev, [event.platform]: event.error }));
          onSource(event, fresh);
        },
        deadline ? AbortSignal.any([controller.signal, deadline]) : controller.signal,
        inWebView,
      );
    } catch (err) {
      if (deadline?.aborted) throw new Error("Search took too long. Try again or select fewer sites.");
      throw err;
    } finally {
      // Anything the stream never reported counts as failed, but don't touch a newer search.
      if (!controller.signal.aborted) {
        setStates((prev) =>
          Object.fromEntries(Object.entries(prev).map(([p, s]) => [p, s === "pending" ? "failed" : s])) as States,
        );
      }
    }
  };

  const handleCancelSearch = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    if (searchStartRef.current > 0) {
      setSearchTime((performance.now() - searchStartRef.current) / 1000);
    }
    setIsLoading(false);
    setLoadingMore(false);
    setStates((prev) =>
      Object.fromEntries(Object.entries(prev).filter(([, s]) => s !== "pending")) as States,
    );
  };

  const handleResetHome = () => {
    abortRef.current?.abort();
    queryRef.current = "";
    searchedSourcesRef.current = [];
    seenUrlsRef.current = new Set();
    setQuery("");
    setSearched(false);
    setPages([]);
    setStates({});
    setErrors({});
    setActiveSources([]);
    setError(null);
    setMoreError(null);
    setIsLoading(false);
    setLoadingMore(false);
    if (window.location.search) {
      window.history.pushState(null, "", "/");
    }
  };

  const handleSearch = async (raw: string, sources: Platform[] = enabled, push = true) => {
    const { search } = parseQuery(raw);
    if (!search) {
      setError("Add at least one word to search for; “-word” only removes results.");
      setSearched(true);
      return;
    }
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setIsLoading(true);
    setLoadingMore(false);
    setAutoLoadPaused(false);
    setVisibleLimit(EMBEDDED_BATCH);
    setError(null);
    setMoreError(null);
    setSearched(true);
    setQuery(raw);
    queryRef.current = raw;
    searchedSourcesRef.current = sources;
    seenUrlsRef.current = new Set();
    setPages([]);
    setPage(1);
    setStates({});
    setErrors({});
    setActiveSources([]);
    writeUrlState({ query: raw, sort: sortBy, filters }, push);
    addToHistory(raw);
    const start = performance.now();
    searchStartRef.current = start;

    const exhausted = new Set<Platform>();
    try {
      await runPage(search, 1, sources, controller, (event) => {
        if (event.status === "empty") exhausted.add(event.platform);
      });
      if (controller.signal.aborted) return;
      setActiveSources(sources.filter((p) => !exhausted.has(p)));
      setSearchTime((performance.now() - start) / 1000);
    } catch (err) {
      if (controller.signal.aborted) return;
      setError(err instanceof Error ? err.message : "Something went wrong");
    } finally {
      if (abortRef.current === controller) setIsLoading(false);
    }
  };

  const handleSearxngToggled = (nextEnabled: boolean) => {
    const q = queryRef.current;
    if (!q) return;
    const allSelected = enabled.length === available.length;
    if (allSelected) {
      handleSearch(q, undefined, false);
    } else {
      const nextSources = nextEnabled
        ? Array.from(new Set<Platform>([...enabled, "cults3d"]))
        : enabled.filter((p) => p !== "cults3d");
      handleSearch(q, nextSources.length ? nextSources : undefined, false);
    }
  };

  // The sidebar filter lives outside this page: when it switches on a site
  // the current results didn't include, search again with it.
  const handleSearchRef = useRef(handleSearch);
  useEffect(() => {
    handleSearchRef.current = handleSearch;
  });
  useEffect(
    () =>
      onSourcesChanged(available, (next) => {
        const q = queryRef.current;
        if (q && next.some((p) => !searchedSourcesRef.current.includes(p))) handleSearchRef.current(q, next, false);
      }),
    [available],
  );

  // Open the search in the address bar on load, and follow back / forward.
  useEffect(() => {
    const restore = () => {
      const state = readUrlState();
      setSortBy(state.sort);
      setFilters(state.filters);
      if (state.query && state.query !== queryRef.current) {
        handleSearchRef.current(state.query, undefined, false);
      } else if (!state.query && queryRef.current) {
        abortRef.current?.abort();
        queryRef.current = "";
        setQuery("");
        setSearched(false);
        setPages([]);
        setStates({});
        setError(null);
        setIsLoading(false);
      }
    };
    const onReset = () => handleResetHome();
    // After hydration settles, so the saved site selection is already read.
    const first = setTimeout(restore, 0);
    window.addEventListener("popstate", restore);
    window.addEventListener("anystl:home", onReset);
    return () => {
      clearTimeout(first);
      window.removeEventListener("popstate", restore);
      window.removeEventListener("anystl:home", onReset);
    };
  }, []);

  const handleLoadMore = async () => {
    const controller = abortRef.current;
    if (!controller || loadingMore) return;
    const sources = activeSources.filter((p) => enabledSet.has(p));
    const nextPage = page + 1;
    setLoadingMore(true);
    setMoreError(null);
    // A source is done when it reports no results, or only repeats ones we
    // have (some sites keep returning their last page past the end).
    // Sources that merely errored stay, so the next try asks them again.
    const done = new Set<Platform>();
    let added = 0;
    try {
      await runPage(parsedSearch, nextPage, sources, controller, (event, fresh) => {
        added += fresh.length;
        if (event.status === "empty" || (event.status === "ok" && fresh.length === 0)) done.add(event.platform);
      });
      if (controller.signal.aborted) return;
      setPage(nextPage);
      setActiveSources((prev) => prev.filter((p) => !done.has(p)));
      setAutoLoadPaused(added === 0);
      if (embedded) setVisibleLimit((limit) => limit + EMBEDDED_BATCH);
    } catch (err) {
      if (!controller.signal.aborted) setMoreError(err instanceof Error ? err.message : "Couldn't load more");
    } finally {
      if (abortRef.current === controller) setLoadingMore(false);
    }
  };

  const canLoadMore = !isLoading && activeSources.some((p) => enabledSet.has(p));

  // Infinite scroll: load the next page when the end of the grid comes into view.
  const sentinelRef = useRef<HTMLDivElement>(null);
  const loadMoreRef = useRef(handleLoadMore);
  useEffect(() => {
    loadMoreRef.current = handleLoadMore;
  });
  // A selective metadata filter can hide every card on a page. Don't burn
  // through pages automatically while the sentinel is the only thing visible.
  const metadataFilterActive = !!(filters.format || filters.license);
  const manualLoadMore = autoLoadPaused || (metadataFilterActive && shownResults.length === 0);
  const autoLoad = !embedded && canLoadMore && !loadingMore && !moreError && !manualLoadMore;
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || !autoLoad) return;
    const observer = new IntersectionObserver((entries) => entries[0]?.isIntersecting && loadMoreRef.current(), {
      rootMargin: "1200px 0px",
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [autoLoad, shownResults.length]);

  const hasResults = shownResults.length > 0;
  const hiddenByFilters = allResults.length > 0 && !hasResults;
  const isHomeView = !searched && !isLoading;

  return (
    <main className="flex flex-1 flex-col px-4 pb-6 pt-4 sm:px-6 lg:px-10 lg:pb-7 lg:pt-5">
      {isHomeView ? (
        /* Centered search-engine landing screen */
        <section className="mx-auto my-auto flex w-full max-w-[780px] flex-col items-center gap-6 py-10 text-center sm:py-16">
          <div className="flex flex-col items-center gap-2.5">
            <div className="flex items-center gap-3.5">
              <LogoMark size={48} hole="#171412" />
              <h1 className="text-4xl font-bold tracking-tight text-spool-text sm:text-5xl">AnyStl</h1>
            </div>
            <p className="text-sm text-spool-muted">
              Search across <span className="font-medium text-spool-text">{enabled.length}</span> of{" "}
              {available.length} 3D model libraries
            </p>
          </div>

          <div className="flex w-full max-w-[680px] flex-col items-center gap-3">
            <SearchBar
              variant="hero"
              onSearch={(q) => handleSearch(q)}
              onCancel={handleCancelSearch}
              isLoading={isLoading}
              activeQuery={query}
              initialQuery={query}
            />
            <div className="flex flex-wrap items-center justify-center gap-2">
              <SearxngToggle />
              <span className="text-[11px] text-spool-dim">
                Unlocks Cults3D &amp; fast search for bot-checked sites
              </span>
            </div>
          </div>

          <div className="flex flex-col items-center gap-3">
            <div className="flex flex-wrap items-center justify-center gap-2">
              {SUGGESTIONS.map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => handleSearch(s)}
                  className="rounded-full border border-spool-line-soft bg-spool-card/65 px-3.5 py-1.5 text-xs font-medium text-spool-muted transition-colors hover:border-spool-accent/70 hover:text-spool-text"
                >
                  {s}
                </button>
              ))}
            </div>

            <SearchHistory onSelect={(q) => handleSearch(q)} centered />
          </div>

          <div className="flex w-full flex-col items-center gap-3 border-t border-spool-line-soft/50 pt-5">
            <FilterBar value={filters} onChange={setFilters} excludes={excludes} centered />
            <p className="text-[11px] text-spool-dim">
              Tip: add <code className="rounded bg-spool-card px-1.5 py-0.5 font-mono text-[11px] text-spool-muted">-word</code> to exclude terms from results
            </p>
          </div>
        </section>
      ) : (
        /* Search results mode */
        <div className="flex flex-1 flex-col gap-5">
          <div className="sticky top-0 z-30 -mx-4 flex flex-col gap-2.5 border-b border-spool-line-soft/70 bg-spool-bg/95 px-4 pb-3 pt-2 backdrop-blur-md sm:-mx-6 sm:px-6 lg:-mx-10 lg:px-10">
            <div className="flex flex-wrap items-center gap-3">
              <div className="min-w-0 flex-1 max-w-2xl">
                <SearchBar
                  variant="compact"
                  onSearch={(q) => handleSearch(q)}
                  onCancel={handleCancelSearch}
                  isLoading={isLoading}
                  activeQuery={query}
                  initialQuery={query}
                />
              </div>
              <SearxngToggle compact onToggled={handleSearxngToggled} />
              {allResults.length > 0 && (
                <div className="flex flex-wrap items-center gap-x-4 gap-y-2 lg:ml-auto">
                  <p className="text-xs text-spool-muted">
                    <span className="font-semibold text-spool-text">{shownResults.length}</span> models
                    {isLoading ? (
                      <span className="ml-2 inline-flex items-center gap-1.5 font-mono text-[11px]">
                        <LogoLoader size={13} />
                        {answeredCount}/{totalSources}
                      </span>
                    ) : (
                      <span className="text-spool-dim"> · {searchTime.toFixed(1)}s</span>
                    )}
                  </p>
                  <SortDropdown value={sortBy} onChange={setSortBy} />
                  <div className="hidden lg:flex">
                    <ColumnSlider value={columns} onChange={setColumns} />
                  </div>
                </div>
              )}
            </div>

            {allResults.length > 0 && (
              <FilterBar value={filters} onChange={setFilters} excludes={excludes} />
            )}

            {isLoading && totalSources > 0 && (
              <div className="absolute inset-x-0 bottom-0 h-[2px] overflow-hidden bg-spool-line-soft/45" aria-hidden="true">
                <div
                  className="h-full bg-spool-accent transition-[width] duration-300"
                  style={{ width: `${Math.max(8, progressPct)}%` }}
                />
              </div>
            )}
          </div>

          {/* Nothing has arrived yet */}
          {isLoading && allResults.length === 0 && (
            <div role="status" className="my-auto flex flex-col items-center justify-center gap-5 py-24 text-spool-muted">
              <LogoLoader size={80} />
              <p className="text-sm">
                Searching {enabled.length === available.length ? "all" : enabled.length} sites…
                {answeredCount > 0 && <span className="font-mono text-xs text-spool-dim"> {answeredCount}/{totalSources} answered</span>}
              </p>
            </div>
          )}

          {error && !isLoading && allResults.length > 0 && <p className="py-4 text-center text-sm text-[#FCA5A5]">{error}</p>}

          {!isLoading && searched && allResults.length === 0 && (
            <div className="my-auto flex flex-col items-center gap-4 py-20 text-center">
              <FilterBar value={filters} onChange={setFilters} excludes={excludes} centered />
              {error ? <p className="text-sm text-[#FCA5A5]">{error}</p>
                : <p className="text-sm text-spool-muted">No results found. Try a different search term.</p>}
              <ExternalSearchLinks query={parsedSearch} failed={failedSources} searched={searchedPlatforms} />
            </div>
          )}

          {allResults.length > 0 && (
            <>
              {!isLoading && <ExternalSearchLinks query={parsedSearch} failed={failedSources} searched={searchedPlatforms} />}

              {hiddenByFilters && (
                <p className="py-12 text-center text-sm text-spool-muted">
                  All {allResults.length} results are hidden by the filters above.
                </p>
              )}

              {hasResults && <ModelGrid models={visibleModels} columns={columns} />}

              <div ref={sentinelRef} className="flex flex-col items-center gap-2 pt-4">
                {loadingMore ? (
                  <span className="inline-flex items-center gap-2 text-sm text-spool-muted">
                    <LogoLoader size={20} /> Loading more…
                  </span>
                ) : moreError ? (
                  <>
                    <p className="text-xs text-[#FCA5A5]">{moreError}</p>
                    <button
                      onClick={handleLoadMore}
                      className="inline-flex h-10 items-center rounded-full border border-spool-line bg-spool-field px-5 text-sm font-semibold text-spool-text hover:border-spool-accent"
                    >
                      Try again
                    </button>
                  </>
                ) : embedded && !isLoading && (shownResults.length > visibleLimit || canLoadMore) ? (
                  <button
                    type="button"
                    onClick={() => shownResults.length > visibleLimit
                      ? setVisibleLimit((limit) => limit + EMBEDDED_BATCH)
                      : handleLoadMore()}
                    className="inline-flex h-10 items-center rounded-full border border-spool-line bg-spool-field px-5 text-sm font-semibold text-spool-text hover:border-spool-accent"
                  >
                    {shownResults.length > visibleLimit ? "Show more models" : "Load more"}
                  </button>
                ) : !embedded && canLoadMore && manualLoadMore ? (
                  <button
                    onClick={handleLoadMore}
                    className="inline-flex h-10 items-center rounded-full border border-spool-line bg-spool-field px-5 text-sm font-semibold text-spool-text hover:border-spool-accent"
                  >
                    Search more results
                  </button>
                ) : (
                  !isLoading && !canLoadMore && <p className="font-mono text-xs text-spool-dim">No more results from any site.</p>
                )}
              </div>
            </>
          )}
        </div>
      )}

      <footer className="mt-auto pt-8 text-center font-mono text-[11px] text-spool-dim/80">
        AnyStl · 3D model meta-search · not affiliated with any of the searched sites
        {available.includes("traceparts") && (
          <>
            {" · CAD catalog "}
            <a href="https://www.traceparts.com/" target="_blank" rel="noopener noreferrer" className="underline hover:text-spool-muted">
              powered by TraceParts
            </a>
          </>
        )}
      </footer>
    </main>
  );
}
