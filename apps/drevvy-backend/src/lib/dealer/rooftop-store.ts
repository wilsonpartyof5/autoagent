import type { SupabaseClient } from '@supabase/supabase-js';

import { fetchMarketCheckListing } from '@/lib/marketcheck/listing-car';
import { ListingCarLimitUnavailable, ListingCarRateLimited } from '@/lib/marketcheck/listing-car-limit';
import { callMcpTool } from '@/lib/marketcheck/mcp-client';

import {
  identityForCache,
  LISTING_IDENTITY_NEGATIVE_TTL_MS,
  LISTING_IDENTITY_POSITIVE_TTL_MS,
  readListingIdentityCache,
  shareListingIdentityLookup,
  writeListingIdentityCache,
  type CachedListingIdentity,
} from './listing-rooftop-cache';
import {
  dealerIdentityVerified,
  matchOnboardedRooftop,
  type ListingDealerIdentity,
  type OnboardedRooftop,
  type RooftopMatch,
} from './rooftop-match';

/**
 * MarketCheck identity for one listing.
 * `unavailable` is an error, a timeout, or a missing listing. It is not
 * evidence that the dealer is off-network.
 */
/**
 * Car facts taken from the MarketCheck listing that was just fetched.
 * Not cached. Price, VIN, and the listing body are not stored.
 */
export type ListingVehicleFacts = {
  year?: number;
  make?: string;
  model?: string;
  trim?: string;
  price?: number;
  msrp?: number;
  miles?: number;
  condition?: 'new' | 'used' | 'certified';
  vin?: string;
  bodyType?: string;
  city?: string;
  state?: string;
  latitude?: number;
  longitude?: number;
  daysOnMarket?: number;
  thumbnailUrl?: string;
};

export type ListingIdentityLookup =
  | { status: 'found'; identity: ListingDealerIdentity; vehicle?: ListingVehicleFacts | null }
  | { status: 'unavailable'; reason: 'not_found' | 'mismatch' | 'error' | 'timeout' };

export type ResolvedRooftop = {
  match: RooftopMatch;
  /**
   * Facts from the listing read that just ran.
   * Null on a cache hit, a miss, or a listing with no usable facts.
   */
  vehicle: ListingVehicleFacts | null;
  /** True only when this call read MarketCheck, not the identity cache. */
  listingFetched: boolean;
  /** VDP URL from the server-fetched listing. Never the client URL. */
  listingUrl: string | null;
};

export type RooftopDirectory = {
  listOnboardedRooftops: () => Promise<OnboardedRooftop[]>;
  loadListingIdentity?: (listingId: string) => Promise<ListingDealerIdentity | null>;
  lookupListingIdentity?: (listingId: string) => Promise<ListingIdentityLookup>;
  /**
   * Fresh car facts for an in-network match whose identity was cached.
   * The identity cache does not store price, VIN, or the listing body.
   */
  loadListingVehicle?: (listingId: string) => Promise<ListingVehicleFacts | null>;
};

export function supabaseRooftopDirectory(supabase: SupabaseClient): RooftopDirectory {
  return {
    listOnboardedRooftops: () => loadOnboardedRooftops(supabase),
    loadListingIdentity: (listingId) => fetchListingDealerIdentity(listingId),
    lookupListingIdentity: (listingId) => lookupListingDealerIdentity(listingId),
    loadListingVehicle: (listingId) => fetchListingVehicleFacts(listingId),
  };
}

export function marketCheckFailureReason(error: unknown): 'timeout' | 'error' {
  if (error instanceof Error) {
    if (error.name === 'AbortError' || error.name === 'TimeoutError') return 'timeout';
    if (/timeout|timedout|etimedout/i.test(error.message)) return 'timeout';
  }
  return 'error';
}

/** In-instance directory cache. A failed read is not stored. */
export const ROOFTOP_DIRECTORY_TTL_MS = 60_000;

/** PostgREST puts `.in` filters in the URL. Stay under common proxy limits. */
export const ROOFTOP_LOOKUP_BATCH = 100;

const ROOFTOP_MEMBERSHIP_PAGE = 1_000;
const ROOFTOP_MEMBERSHIP_MAX_ROWS = 50_000;

export class OnboardedRooftopDirectoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OnboardedRooftopDirectoryError';
  }
}

type RooftopDirectoryMemo = { expiresAt: number; value: OnboardedRooftop[] };

let rooftopDirectoryMemo: RooftopDirectoryMemo | null = null;
let rooftopDirectoryInflight: Promise<OnboardedRooftop[]> | null = null;

export type LoadOnboardedRooftopsOptions = {
  nowMs?: number;
  /** Skip the in-instance memo and do not refresh it. Tests use this. */
  bypassMemo?: boolean;
};

/** Drops the in-instance directory memo. Tests call this between cases. */
export function resetOnboardedRooftopMemoForTests(): void {
  rooftopDirectoryMemo = null;
  rooftopDirectoryInflight = null;
}

/**
 * Rooftops a salesperson can open on the dealer dashboard: a dealerships row
 * with at least one user_dealerships membership.
 * Membership pages and dealership id lookups are bounded. A database error
 * throws so a failed directory is not treated as an empty, off-network list.
 */
export async function loadOnboardedRooftops(
  supabase: SupabaseClient,
  options: LoadOnboardedRooftopsOptions = {},
): Promise<OnboardedRooftop[]> {
  const now = options.nowMs ?? Date.now();
  if (!options.bypassMemo) {
    const cached = readOnboardedRooftopMemo(now);
    if (cached) return cached;
    if (rooftopDirectoryInflight) return rooftopDirectoryInflight;
  }

  const pending = fetchOnboardedRooftops(supabase).then((value) => {
    if (!options.bypassMemo) {
      rooftopDirectoryMemo = {
        expiresAt: now + ROOFTOP_DIRECTORY_TTL_MS,
        value: value.map((row) => ({ ...row })),
      };
    }
    return value.map((row) => ({ ...row }));
  });
  if (options.bypassMemo) return pending;

  const shared = pending.finally(() => {
    if (rooftopDirectoryInflight === shared) rooftopDirectoryInflight = null;
  });
  rooftopDirectoryInflight = shared;
  return shared;
}

function readOnboardedRooftopMemo(now: number): OnboardedRooftop[] | null {
  if (!rooftopDirectoryMemo) return null;
  if (now >= rooftopDirectoryMemo.expiresAt) {
    rooftopDirectoryMemo = null;
    return null;
  }
  return rooftopDirectoryMemo.value.map((row) => ({ ...row }));
}

async function fetchOnboardedRooftops(supabase: SupabaseClient): Promise<OnboardedRooftop[]> {
  const ids = await loadMembershipDealershipIds(supabase);
  if (ids.length === 0) return [];

  const batches: string[][] = [];
  for (let index = 0; index < ids.length; index += ROOFTOP_LOOKUP_BATCH) {
    batches.push(ids.slice(index, index + ROOFTOP_LOOKUP_BATCH));
  }
  const parts = await Promise.all(batches.map(async (batch) => {
    const loaded = await supabase
      .from('dealerships')
      .select('id, name, marketcheck_dealer_id, marketcheck_website_url')
      .in('id', batch)
      .limit(batch.length);
    if (loaded.error) throw directoryError(loaded.error.message);
    return loaded.data ?? [];
  }));

  return parts.flat().flatMap((row) => {
    const id = typeof row.id === 'string' ? row.id : '';
    if (!id) return [];
    return [{
      id,
      name: typeof row.name === 'string' ? row.name : '',
      marketcheckDealerId: typeof row.marketcheck_dealer_id === 'string' ? row.marketcheck_dealer_id : null,
      websiteUrl: typeof row.marketcheck_website_url === 'string' ? row.marketcheck_website_url : null,
    }];
  });
}

async function loadMembershipDealershipIds(supabase: SupabaseClient): Promise<string[]> {
  const ids: string[] = [];
  let from = 0;
  for (;;) {
    const page = await supabase
      .from('user_dealerships')
      .select('dealership_id')
      .order('dealership_id', { ascending: true })
      .range(from, from + ROOFTOP_MEMBERSHIP_PAGE - 1);
    if (page.error) throw directoryError(page.error.message);
    const rows = page.data ?? [];
    for (const row of rows) {
      const id = row.dealership_id;
      if (typeof id === 'string' && id.length > 0) ids.push(id);
    }
    if (rows.length < ROOFTOP_MEMBERSHIP_PAGE) break;
    from += ROOFTOP_MEMBERSHIP_PAGE;
    if (from >= ROOFTOP_MEMBERSHIP_MAX_ROWS) {
      throw directoryError('Onboarded rooftop directory exceeded the safety bound.');
    }
  }
  return [...new Set(ids)];
}

function directoryError(message: string): OnboardedRooftopDirectoryError {
  console.error(JSON.stringify({ event: 'onboarded_rooftops_failed', message }));
  return new OnboardedRooftopDirectoryError(message);
}

type RawListing = {
  id?: string;
  vin?: unknown;
  price?: unknown;
  msrp?: unknown;
  miles?: unknown;
  mileage?: unknown;
  dom?: unknown;
  inventory_type?: unknown;
  certified?: unknown;
  vdp_url?: string;
  listing_url?: string;
  inventory_url?: string;
  photo_url?: unknown;
  media?: {
    primary_photo_url?: unknown;
    photo_url?: unknown;
    thumbnail?: unknown;
  };
  build?: {
    year?: unknown;
    make?: unknown;
    model?: unknown;
    trim?: unknown;
    body_type?: unknown;
  };
  dealer?: {
    id?: string | number;
    website?: string;
    city?: unknown;
    state?: unknown;
    latitude?: unknown;
    longitude?: unknown;
  };
};

export function identityFromMarketCheckListing(listing: RawListing | null | undefined): ListingDealerIdentity | null {
  if (!listing) return null;
  const listingUrl = firstText(listing.vdp_url, listing.listing_url, listing.inventory_url);
  const dealerWebsite = firstText(listing.dealer?.website);
  const marketcheckDealerId = listing.dealer?.id ?? null;
  const listingId = firstText(listing.id);
  if (!listingUrl && !dealerWebsite && marketcheckDealerId == null && !listingId) return null;
  return { listingId, listingUrl, dealerWebsite, marketcheckDealerId };
}

const VIN = /^[A-HJ-NPR-Z0-9]{11,17}$/;

/** Usable car facts from one MarketCheck listing. Dealer name, phone, and website stay out. */
export function vehicleFactsFromMarketCheckListing(
  listing: RawListing | null | undefined,
): ListingVehicleFacts | null {
  if (!listing) return null;
  const build = listing.build ?? {};
  const dealer = listing.dealer ?? {};
  const facts: ListingVehicleFacts = {};
  const year = listingInt(build.year, 1980, 2100);
  const make = listingText(build.make, 40);
  const model = listingText(build.model, 60);
  const trim = listingText(build.trim, 60);
  const price = listingInt(listing.price, 0, 10_000_000);
  const msrp = listingInt(listing.msrp, 0, 10_000_000);
  const miles = listingInt(listing.miles ?? listing.mileage, 0, 2_000_000);
  const bodyType = listingText(build.body_type, 40);
  const city = listingText(dealer.city, 80);
  const state = listingText(dealer.state, 32);
  const daysOnMarket = listingInt(listing.dom, 0, 100_000);
  const latitude = listingCoord(dealer.latitude, -90, 90);
  const longitude = listingCoord(dealer.longitude, -180, 180);
  const vin = listingVin(listing.vin);
  const condition = listingCondition(listing);
  const thumbnailUrl = listingThumbnail(listing);
  if (year != null) facts.year = year;
  if (make) facts.make = make;
  if (model) facts.model = model;
  if (trim) facts.trim = trim;
  if (price != null) facts.price = price;
  if (msrp != null) facts.msrp = msrp;
  if (miles != null) facts.miles = miles;
  if (bodyType) facts.bodyType = bodyType;
  if (city) facts.city = city;
  if (state) facts.state = state;
  if (daysOnMarket != null) facts.daysOnMarket = daysOnMarket;
  if (latitude != null) facts.latitude = latitude;
  if (longitude != null) facts.longitude = longitude;
  if (vin) facts.vin = vin;
  if (condition) facts.condition = condition;
  if (thumbnailUrl) facts.thumbnailUrl = thumbnailUrl;
  return normalizeListingVehicle(facts);
}

async function searchListingByVin(vin: string): Promise<RawListing | null> {
  const search = await callMcpTool<{ data?: { listings?: RawListing[] } }>('search_active_cars', {
    rows: 1,
    start: 0,
    include_build_object: true,
    include_dealer_object: true,
    vin,
  });
  return search?.data?.listings?.[0] ?? null;
}

export async function lookupListingDealerIdentity(
  listingId: string,
  vin?: string,
): Promise<ListingIdentityLookup> {
  try {
    const listing = vin
      ? await searchListingByVin(vin)
      : await fetchMarketCheckListing(listingId) as RawListing | null;
    if (!listing) return { status: 'unavailable', reason: 'not_found' };
    if (!vin) {
      const returnedId = typeof listing.id === 'string' ? listing.id.trim() : '';
      if (returnedId.length > 0 && returnedId !== listingId) {
        return { status: 'unavailable', reason: 'mismatch' };
      }
    }
    const identity = identityFromMarketCheckListing(listing);
    if (!identity) return { status: 'unavailable', reason: 'not_found' };
    return {
      status: 'found',
      identity: {
        ...identity,
        listingId: identity.listingId ?? (vin ? null : listingId),
      },
      vehicle: normalizeListingVehicle(vehicleFactsFromMarketCheckListing(listing)),
    };
  } catch (error) {
    if (error instanceof ListingCarRateLimited || error instanceof ListingCarLimitUnavailable) throw error;
    const reason = marketCheckFailureReason(error);
    console.error(JSON.stringify({ event: 'listing_identity_failed', reason }));
    return { status: 'unavailable', reason };
  }
}

/**
 * Older callers still receive a listing id when MarketCheck misses.
 * Rooftop matching must not treat that stub as identity. A miss, a throw,
 * or an empty listing is off-network.
 */
export async function fetchListingDealerIdentity(
  listingId: string,
  vin?: string,
): Promise<ListingDealerIdentity | null> {
  const looked = await lookupListingDealerIdentity(listingId, vin);
  if (looked.status === 'found') return looked.identity;
  return { listingId };
}

/**
 * Car facts for a cached in-network match. Does not write the identity cache.
 * Null means the listing is gone, empty, or had no usable facts.
 */
export async function fetchListingVehicleFacts(listingId: string): Promise<ListingVehicleFacts | null> {
  const listing = await fetchMarketCheckListing(listingId) as RawListing | null;
  if (!listing) return null;
  return normalizeListingVehicle(vehicleFactsFromMarketCheckListing(listing));
}

export type RooftopResolveOptions = {
  nowMs?: number;
  /** Runs only when a paid listing lookup is about to start. Cache hits skip it. */
  beforePaidLookup?: () => Promise<void>;
};

/**
 * Match a listing to an onboarded rooftop.
 * The only identity used is the server-fetched MarketCheck listing.
 * A client listing URL, dealer website, or dealer id on `input` is ignored.
 * A lookup that misses, throws, or returns no dealer identity is off-network,
 * including when that miss is already cached.
 */
export async function resolveRooftopMatch(
  input: ListingDealerIdentity,
  deps: RooftopDirectory,
  options?: RooftopResolveOptions,
): Promise<RooftopMatch> {
  return (await resolveRooftopListing(input, deps, options)).match;
}

export async function resolveRooftopListing(
  input: ListingDealerIdentity,
  deps: RooftopDirectory,
  options?: RooftopResolveOptions,
): Promise<ResolvedRooftop> {
  const listingId = typeof input.listingId === 'string' && input.listingId.length > 0
    ? input.listingId
    : null;
  if (!listingId) return unmatchedRooftop();
  if (!deps.lookupListingIdentity) return resolveFromLoader(listingId, deps);
  return resolveCachedListing(listingId, deps, options ?? {});
}

async function resolveFromLoader(
  listingId: string,
  deps: RooftopDirectory,
): Promise<ResolvedRooftop> {
  let fetched: ListingDealerIdentity | null = null;
  try {
    fetched = deps.loadListingIdentity ? await deps.loadListingIdentity(listingId) : null;
  } catch (error) {
    if (error instanceof ListingCarRateLimited || error instanceof ListingCarLimitUnavailable) throw error;
    return unmatchedRooftop();
  }
  if (!fetched || !dealerIdentityVerified(fetched)) return unmatchedRooftop();
  const rooftops = await deps.listOnboardedRooftops();
  return {
    match: matchOnboardedRooftop(fetched, rooftops),
    vehicle: null,
    listingFetched: false,
    listingUrl: typeof fetched.listingUrl === 'string' ? fetched.listingUrl : null,
  };
}

async function resolveCachedListing(
  listingId: string,
  deps: RooftopDirectory,
  options: RooftopResolveOptions,
): Promise<ResolvedRooftop> {
  const lookup = deps.lookupListingIdentity;
  if (!lookup) return unmatchedRooftop();
  const rooftops = await deps.listOnboardedRooftops();
  if (rooftops.length === 0) return unmatchedRooftop();

  const nowMs = options.nowMs ?? Date.now();
  const loaded = await loadCachedIdentity(listingId, rooftops, lookup, options, nowMs);
  if (!loaded || loaded.cached.kind !== 'found') return unmatchedRooftop();
  return {
    match: matchOnboardedRooftop(loaded.cached.identity, rooftops),
    vehicle: loaded.vehicle,
    listingFetched: loaded.listingFetched,
    listingUrl: typeof loaded.cached.identity.listingUrl === 'string'
      ? loaded.cached.identity.listingUrl
      : null,
  };
}

type LoadedIdentity = {
  cached: CachedListingIdentity;
  vehicle: ListingVehicleFacts | null;
  listingFetched: boolean;
};

async function loadCachedIdentity(
  listingId: string,
  rooftops: readonly OnboardedRooftop[],
  lookup: (listingId: string) => Promise<ListingIdentityLookup>,
  options: RooftopResolveOptions,
  nowMs: number,
): Promise<LoadedIdentity | null> {
  const hit = readListingIdentityCache(listingId, nowMs);
  if (hit) return { cached: hit, vehicle: null, listingFetched: false };
  return shareListingIdentityLookup(listingId, async () => {
    const again = readListingIdentityCache(listingId, nowMs);
    if (again) return { cached: again, vehicle: null, listingFetched: false };
    if (options.beforePaidLookup) await options.beforePaidLookup();
    let looked: ListingIdentityLookup;
    try {
      looked = await lookup(listingId);
    } catch (error) {
      if (error instanceof ListingCarRateLimited || error instanceof ListingCarLimitUnavailable) throw error;
      return null;
    }
    if (looked.status === 'unavailable' && looked.reason !== 'not_found') return null;
    if (looked.status === 'unavailable') {
      const negative: CachedListingIdentity = { kind: 'negative' };
      writeListingIdentityCache(listingId, negative, LISTING_IDENTITY_NEGATIVE_TTL_MS, nowMs);
      return { cached: negative, vehicle: null, listingFetched: true };
    }
    const identity = identityForCache(looked.identity, listingId);
    const match = matchOnboardedRooftop(identity, rooftops);
    const ttl = match.matched ? LISTING_IDENTITY_POSITIVE_TTL_MS : LISTING_IDENTITY_NEGATIVE_TTL_MS;
    const found: CachedListingIdentity = { kind: 'found', identity };
    writeListingIdentityCache(listingId, found, ttl, nowMs);
    return {
      cached: found,
      vehicle: normalizeListingVehicle(looked.vehicle),
      listingFetched: true,
    };
  });
}

/** Empty, missing, or unparseable facts are the same as no listing facts. */
export function normalizeListingVehicle(
  facts: ListingVehicleFacts | null | undefined,
): ListingVehicleFacts | null {
  if (!facts || typeof facts !== 'object' || Array.isArray(facts)) return null;
  const cleaned: ListingVehicleFacts = {};
  const year = listingInt(facts.year, 1980, 2100);
  const make = listingText(facts.make, 40);
  const model = listingText(facts.model, 60);
  const trim = listingText(facts.trim, 60);
  const price = listingInt(facts.price, 0, 10_000_000);
  const msrp = listingInt(facts.msrp, 0, 10_000_000);
  const miles = listingInt(facts.miles, 0, 2_000_000);
  const bodyType = listingText(facts.bodyType, 40);
  const city = listingText(facts.city, 80);
  const state = listingText(facts.state, 32);
  const daysOnMarket = listingInt(facts.daysOnMarket, 0, 100_000);
  const latitude = listingCoord(facts.latitude, -90, 90);
  const longitude = listingCoord(facts.longitude, -180, 180);
  const vin = listingVin(facts.vin);
  const condition = facts.condition === 'new' || facts.condition === 'used' || facts.condition === 'certified'
    ? facts.condition
    : null;
  const thumbnailUrl = listingText(facts.thumbnailUrl, 500);
  const thumbnail = thumbnailUrl && thumbnailUrl.startsWith('https://') ? thumbnailUrl : null;
  if (year != null) cleaned.year = year;
  if (make) cleaned.make = make;
  if (model) cleaned.model = model;
  if (trim) cleaned.trim = trim;
  if (price != null) cleaned.price = price;
  if (msrp != null) cleaned.msrp = msrp;
  if (miles != null) cleaned.miles = miles;
  if (bodyType) cleaned.bodyType = bodyType;
  if (city) cleaned.city = city;
  if (state) cleaned.state = state;
  if (daysOnMarket != null) cleaned.daysOnMarket = daysOnMarket;
  if (latitude != null) cleaned.latitude = latitude;
  if (longitude != null) cleaned.longitude = longitude;
  if (vin) cleaned.vin = vin;
  if (condition) cleaned.condition = condition;
  if (thumbnail) cleaned.thumbnailUrl = thumbnail;
  return Object.keys(cleaned).length > 0 ? cleaned : null;
}

function unmatchedRooftop(): ResolvedRooftop {
  return {
    match: matchOnboardedRooftop({}, []),
    vehicle: null,
    listingFetched: false,
    listingUrl: null,
  };
}

function firstText(...values: Array<string | null | undefined>): string | null {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

function listingInt(value: unknown, min: number, max: number): number | null {
  if (value == null || value === '') return null;
  const number = typeof value === 'number'
    ? value
    : typeof value === 'string' && value.trim() !== ''
      ? Number(value)
      : NaN;
  if (!Number.isFinite(number)) return null;
  const rounded = Math.round(number);
  if (rounded < min || rounded > max) return null;
  return rounded;
}

function listingText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, max);
}

function listingCoord(value: unknown, min: number, max: number): number | null {
  const number = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isFinite(number) || number < min || number > max) return null;
  return number;
}

function listingVin(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const vin = value.trim().toUpperCase();
  return VIN.test(vin) ? vin : null;
}

function listingCondition(listing: RawListing): ListingVehicleFacts['condition'] | null {
  const raw = typeof listing.inventory_type === 'string' ? listing.inventory_type.trim().toLowerCase() : '';
  if (raw === 'new') return 'new';
  if (raw === 'cpo' || raw === 'certified' || listing.certified === true) return 'certified';
  if (raw === 'used') return 'used';
  return null;
}

function listingThumbnail(listing: RawListing): string | null {
  const thumbnail = listing.media?.thumbnail;
  const nested = thumbnail && typeof thumbnail === 'object' && 'url' in thumbnail
    ? (thumbnail as { url?: unknown }).url
    : thumbnail;
  for (const value of [listing.media?.primary_photo_url, listing.media?.photo_url, listing.photo_url, nested]) {
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (trimmed.startsWith('https://') && trimmed.length <= 500) return trimmed;
  }
  return null;
}
