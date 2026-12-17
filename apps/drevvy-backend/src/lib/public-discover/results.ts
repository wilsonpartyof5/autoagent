import { DISCOVER_SEARCH_MAX_PAGE } from './constants';

export type DiscoverResultWindow = {
  /** True match count from the search. This is not the page cap. */
  total: number;
  totalPages: number;
  hasNextPage: boolean;
  /** Cars this paging window can actually load. */
  reachable: number;
  /** Screen title. Uses the true total, or names the cap when paging cannot reach it. */
  title: string;
};

/**
 * Page size stays at most 20 and page at most 10, one MarketCheck call per request.
 * The title must not pretend the cap is the search total.
 */
export function discoverResultWindow(input: {
  found: number;
  returned: number;
  page: number;
  pageSize: number;
}): DiscoverResultWindow {
  const foundCount = input.found > 0 ? input.found : input.returned;
  const reachable = Math.min(foundCount, DISCOVER_SEARCH_MAX_PAGE * input.pageSize);
  const totalPages = Math.max(1, Math.ceil(reachable / input.pageSize) || 1);
  const hasNextPage = foundCount > 0
    && input.page < totalPages
    && input.returned >= input.pageSize
    && input.page * input.pageSize < foundCount;
  return {
    total: foundCount,
    totalPages,
    hasNextPage,
    reachable,
    title: discoverResultsTitle(foundCount, reachable),
  };
}

export function discoverResultsTitle(found: number, reachable: number): string {
  if (found <= 0) return '0 cars';
  if (reachable < found) return `Showing ${reachable} of ${found}`;
  return found === 1 ? '1 car' : `${found} cars`;
}
