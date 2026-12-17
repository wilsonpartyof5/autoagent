import { withMarketCheckContext } from '../marketcheck/context';
import {
  getVehicleDetailMcp,
  MarketCheckQuotaError,
  MarketCheckRateLimitError,
  searchActiveCarsMcp,
  type LiveSearchFilters,
  type LiveSearchResult,
  type DetailResponse,
} from '../marketcheck/mcp-adapter';
import { ListingCarRateLimited } from '../marketcheck/listing-car-limit';
import { payloadContainsSecret, redactSecrets } from '../marketcheck/secrets';

import { optionalVerifiedShopper } from '@/lib/consumer/auth';
import { appliedFilterChips, discoverSearchPlan } from '@/lib/shopper/ask-market-filters';
import { matchListingsToFilters, priceInsideBudget } from '@/lib/query/listing-filter';

import { publicListingFromDetail, publicListingFromSearchVehicle, publicListingsContainForbiddenKey, assertPublicListing, rankPhotoLessListingsLast } from './allowlist';
import { discoverClientIp, hashIpForLogs } from './client-ip';
import { CORS_HEADERS } from './constants';
import { DiscoverApiError, discoverErrorBody, type DiscoverErrorCode } from './errors';
import { enforceDiscoverRateLimit, type RateLimitStore } from './rate-limit';
import { discoverResultWindow } from './results';
import { parseDiscoverSearchBody, parseJsonBody, parseListingId } from './schema';

export type DiscoverSearchPort = (params: {
  latitude: number;
  longitude: number;
  radiusMiles: number;
  filters?: LiveSearchFilters;
  rows?: number;
  start?: number;
}) => Promise<LiveSearchResult>;

export type DiscoverDetailPort = (listingId: string) => Promise<DetailResponse | null>;

export type DiscoverHandlerDeps = {
  nowMs?: number;
  rateLimitStore?: RateLimitStore;
  rateLimitEnv?: NodeJS.ProcessEnv;
  search?: DiscoverSearchPort;
  detail?: DiscoverDetailPort;
  origin?: string;
  /**
   * Test seam. Production calls optionalVerifiedShopper, which uses
   * verifyBearerToken and Supabase auth.getUser. A null result keeps
   * anonymous per-IP limits and never 401s this route.
   */
  shopperAuth?: (request: Request) => Promise<{ userId: string } | null>;
};

/** Valid shopper JWT skips per-IP buckets. Missing or bad tokens stay anonymous. */
async function discoverSkipsIpLimits(request: Request, deps: DiscoverHandlerDeps): Promise<boolean> {
  try {
    const verified = deps.shopperAuth
      ? await deps.shopperAuth(request)
      : await optionalVerifiedShopper(request);
    return typeof verified?.userId === 'string' && verified.userId.length > 0;
  } catch {
    return false;
  }
}

function mergeHeaders(...groups: Array<Record<string, string> | undefined>): Headers {
  const headers = new Headers();
  headers.set('Content-Type', 'application/json');
  headers.set('Cache-Control', 'no-store');
  for (const [key, value] of Object.entries(CORS_HEADERS)) headers.set(key, value);
  for (const group of groups) {
    if (!group) continue;
    for (const [key, value] of Object.entries(group)) headers.set(key, value);
  }
  return headers;
}

export function discoverOptionsResponse(): Response {
  return new Response(null, { status: 204, headers: mergeHeaders() });
}

function jsonResponse(status: number, body: unknown, extra?: Record<string, string>): Response {
  if (payloadContainsSecret(body) || publicListingsContainForbiddenKey(body)) {
    return new Response(
      JSON.stringify(discoverErrorBody('UPSTREAM_ERROR', 'An error occurred while loading listings.')),
      { status: 502, headers: mergeHeaders(extra) },
    );
  }
  return new Response(JSON.stringify(body), { status, headers: mergeHeaders(extra) });
}

async function readJson(request: Request): Promise<unknown> {
  try {
    return parseJsonBody(await request.json());
  } catch (error) {
    if (error instanceof DiscoverApiError) throw error;
    throw new DiscoverApiError('INVALID_REQUEST', 'Invalid JSON in request body');
  }
}

function mapUpstream(error: unknown): DiscoverApiError {
  if (error instanceof DiscoverApiError) return error;
  if (error instanceof ListingCarRateLimited) {
    return new DiscoverApiError('RATE_LIMITED', 'Inventory is busy. Please wait and try again.');
  }
  if (error instanceof MarketCheckRateLimitError) {
    const retry: Record<string, string> = {};
    if (error.retryAfter) retry['Retry-After'] = String(error.retryAfter);
    return new DiscoverApiError('RATE_LIMITED', 'Inventory is busy. Please wait and try again.', retry);
  }
  if (error instanceof MarketCheckQuotaError) {
    const retry: Record<string, string> = {};
    if (error.retryAfter) retry['Retry-After'] = String(error.retryAfter);
    return new DiscoverApiError(
      'UPSTREAM_QUOTA',
      'Live vehicle inventory is temporarily unavailable. Please try again later.',
      retry,
    );
  }
  console.error(JSON.stringify({
    event: 'discover_upstream_error',
    error: redactSecrets(error instanceof Error ? error.message : String(error)),
  }));
  return new DiscoverApiError('UPSTREAM_ERROR', 'Inventory is temporarily unavailable. Please try again later.');
}

function respondError(error: unknown, rateHeaders?: Record<string, string>): Response {
  const mapped = error instanceof DiscoverApiError ? error : mapUpstream(error);
  return jsonResponse(mapped.status, discoverErrorBody(mapped.code as DiscoverErrorCode, mapped.message), {
    ...rateHeaders,
    ...mapped.extraHeaders,
  });
}

const defaultSearch: DiscoverSearchPort = (params) => searchActiveCarsMcp(params);
const defaultDetail: DiscoverDetailPort = (listingId) => getVehicleDetailMcp(listingId, undefined, ['listing']);

export async function handleDiscoverSearch(request: Request, deps: DiscoverHandlerDeps = {}): Promise<Response> {
  const ip = discoverClientIp(request.headers);
  let rateHeaders: Record<string, string> | undefined;
  try {
    const limited = await enforceDiscoverRateLimit({
      ip,
      route: 'search',
      nowMs: deps.nowMs,
      store: deps.rateLimitStore,
      env: deps.rateLimitEnv,
      skipIpBuckets: await discoverSkipsIpLimits(request, deps),
    });
    rateHeaders = limited.headers;

    const body = parseDiscoverSearchBody(await readJson(request));
    const planned = discoverSearchPlan({ filters: body.filters, radiusMiles: body.radius_miles });
    const filters = planned.filters;
    const start = (body.page - 1) * body.page_size;
    const origin = deps.origin ?? new URL(request.url).origin;

    console.log(JSON.stringify({
      event: 'discover_search_start',
      ipHash: hashIpForLogs(ip),
      page: body.page,
      pageSize: body.page_size,
      radiusMiles: planned.radiusMiles,
      hasFilters: Object.keys(filters).length > 0,
    }));

    const result = await withMarketCheckContext({ origin }, async () => {
      const found = await (deps.search ?? defaultSearch)({
        latitude: body.latitude,
        longitude: body.longitude,
        radiusMiles: planned.radiusMiles,
        filters,
        rows: body.page_size,
        start,
      });
      return found;
    });

    if (result.upstreamFailed) {
      throw new DiscoverApiError('UPSTREAM_ERROR', 'Inventory is temporarily unavailable. Please try again later.');
    }

    const checked = matchListingsToFilters({
      vehicles: result.vehicles,
      filters,
      center: { latitude: body.latitude, longitude: body.longitude },
      radiusMiles: planned.radiusMiles,
    });
    const listings = await withMarketCheckContext({ origin }, async () => rankPhotoLessListingsLast(
      checked.vehicles
        .filter((vehicle) => (
          filters.minPrice == null && filters.maxPrice == null
            ? true
            : priceInsideBudget(vehicle.price, filters)
        ))
        .map((vehicle) => publicListingFromSearchVehicle(vehicle, body, {
          searchedPowertrain: filters.powertrainType,
        }))
        .filter((listing): listing is NonNullable<typeof listing> => listing != null)
        .map(assertPublicListing),
    ));

    const window = discoverResultWindow({
      found: result.numFound > 0 ? result.numFound : listings.length,
      returned: listings.length,
      page: body.page,
      pageSize: body.page_size,
    });

    return jsonResponse(200, {
      success: true,
      data: {
        listings,
        appliedFilters: appliedFilterChips(filters as Record<string, string | number | boolean | undefined>),
        pagination: {
          page: body.page,
          page_size: body.page_size,
          total: window.total,
          total_pages: window.totalPages,
          has_next_page: window.hasNextPage,
          has_previous_page: body.page > 1,
          title: window.title,
        },
      },
    }, rateHeaders);
  } catch (error) {
    return respondError(error, rateHeaders);
  }
}

export async function handleDiscoverListing(
  request: Request,
  listingIdRaw: string | undefined,
  deps: DiscoverHandlerDeps = {},
): Promise<Response> {
  const ip = discoverClientIp(request.headers);
  let rateHeaders: Record<string, string> | undefined;
  try {
    const limited = await enforceDiscoverRateLimit({
      ip,
      route: 'detail',
      nowMs: deps.nowMs,
      store: deps.rateLimitStore,
      env: deps.rateLimitEnv,
      skipIpBuckets: await discoverSkipsIpLimits(request, deps),
    });
    rateHeaders = limited.headers;

    const listingId = parseListingId(listingIdRaw);
    const origin = deps.origin ?? new URL(request.url).origin;

    // Ignore client x-drevvy-subject. Optional Authorization is verified with
    // Supabase auth.getUser and only skips per-IP buckets. This header is not
    // a session and cannot attribute usage.
    const listing = await withMarketCheckContext({ origin }, async () => {
      const detail = await (deps.detail ?? defaultDetail)(listingId);
      if (!detail) return null;
      return publicListingFromDetail(detail);
    });
    if (!listing) {
      throw new DiscoverApiError('LISTING_NOT_FOUND', 'This listing is no longer available.');
    }

    return jsonResponse(200, { success: true, data: assertPublicListing(listing) }, rateHeaders);
  } catch (error) {
    return respondError(error, rateHeaders);
  }
}
