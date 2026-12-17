import assert from 'node:assert/strict';
import test from 'node:test';

import { currentSubjectHash } from '../marketcheck/context';
import { marketCheckFilterArgs, MarketCheckQuotaError } from '../marketcheck/mcp-adapter';
import type { DetailResponse, LiveSearchFilters, LiveSearchResult, LiveVehicle } from '../marketcheck/mcp-adapter';
import { discoverSearchPlan, filtersForAskSearch } from '../shopper/ask-market-filters';

import { optionalVerifiedShopper } from '@/lib/consumer/auth';
import { VerifiedTokenCache } from '@/lib/auth/verified-token-cache';

import { DISCOVER_LIMITS } from './constants';
import { discoverOptionsResponse, handleDiscoverListing, handleDiscoverSearch } from './handlers';
import { MemoryRateLimitStore, type RateLimitStore } from './rate-limit';

const PRODUCTION_ENV: NodeJS.ProcessEnv = { NODE_ENV: 'production', VERCEL_ENV: 'production' };

const VIN = '4T1B11HK5JU123456';

function crv(index: number, patch: Partial<LiveVehicle>): LiveVehicle {
  const base = vehicle();
  return {
    ...base,
    id: `crv-${index}`,
    vin: `5J6RM4H30FL0516${String(index).padStart(2, '0')}`,
    make: 'Honda',
    model: 'CR-V',
    condition: 'used',
    price: 24000,
    ...patch,
  };
}

function vehicle(): LiveVehicle {
  return {
    id: 'listing-live-1',
    vin: VIN,
    year: 2021,
    make: 'Toyota',
    model: 'RAV4',
    trim: 'XLE',
    condition: 'used',
    price: 28990,
    miles: 41200,
    bodyType: 'SUV',
    primaryPhotoUrl: 'https://cdn.dealer.example/rav4.jpg',
    photoUrls: ['https://cdn.dealer.example/rav4.jpg'],
    location: {
      latitude: 35.21,
      longitude: -80.85,
      dealerName: 'Hidden Motors',
      dealerCity: 'Charlotte',
      dealerState: 'NC',
    },
  };
}

function searchResult(): LiveSearchResult {
  return {
    vehicles: [vehicle()],
    numFound: 42,
    returned: 1,
    start: 0,
    rows: 10,
    fromCache: false,
    latencyMs: 12,
  };
}

function detail(): DetailResponse {
  return {
    id: 'listing-live-1',
    vin: VIN,
    year: 2021,
    make: 'Toyota',
    model: 'RAV4',
    condition: 'used',
    price: 28990,
    miles: 41200,
    photoUrls: ['https://cdn.dealer.example/rav4.jpg'],
    location: {
      latitude: 35.21,
      longitude: -80.85,
      dealerName: 'Hidden Motors',
      dealerCity: 'Charlotte',
      dealerState: 'NC',
      dealerPhone: '803-555-0100',
    },
    enrichedAt: new Date().toISOString(),
    partial: false,
  };
}

function searchRequest(body: unknown, ip = '203.0.113.50'): Request {
  return new Request('https://api.drevvy.com/api/public/discover/search', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
    body: JSON.stringify(body),
  });
}

function detailRequest(id: string, ip = '203.0.113.50'): Request {
  return new Request(`https://api.drevvy.com/api/public/discover/listings/${id}`, {
    method: 'GET',
    headers: { 'x-forwarded-for': ip },
  });
}

async function readJson(response: Response): Promise<{ status: number; body: Record<string, unknown> }> {
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

test('anonymous search returns allow-listed listings without an API key', async () => {
  const store = new MemoryRateLimitStore();
  let calls = 0;
  const response = await handleDiscoverSearch(
    searchRequest({ latitude: 35.2271, longitude: -80.8431, page_size: 10 }),
    {
      rateLimitStore: store,
      search: async () => {
        calls += 1;
        return searchResult();
      },
    },
  );
  const { status, body } = await readJson(response);
  assert.equal(status, 200);
  assert.equal(calls, 1);
  assert.equal(body.success, true);
  const data = body.data as { listings: Array<Record<string, unknown>> };
  assert.equal(data.listings[0]?.id, 'listing-live-1');
  assert.equal(JSON.stringify(body).includes('Hidden Motors'), false);
  assert.equal(JSON.stringify(body).includes('x-api-key'), false);
  assert.equal(response.headers.get('RateLimit-Limit'), '20');
});

test('see all drops a card outside the price floor and ceiling', async () => {
  const under = vehicle();
  under.id = 'under-floor';
  under.price = 23655;
  const over = { ...vehicle(), id: 'over-ceiling', vin: '4T1B11HK5JU123457', price: 24710 };
  const inside = { ...vehicle(), id: 'inside', vin: '4T1B11HK5JU123458', price: 24100 };
  const response = await handleDiscoverSearch(
    searchRequest({
      latitude: 35.2271,
      longitude: -80.8431,
      filters: { make: 'Toyota', model: 'RAV4', price_min: 24000, price_max: 24500 },
    }),
    {
      rateLimitStore: new MemoryRateLimitStore(),
      search: async (params) => {
        assert.equal(params.filters?.minPrice, 24000);
        assert.equal(params.filters?.maxPrice, 24500);
        return { ...searchResult(), vehicles: [under, over, inside], numFound: 3, returned: 3 };
      },
    },
  );
  const { status, body } = await readJson(response);
  assert.equal(status, 200);
  const data = body.data as { listings: Array<{ id: string; price: number }> };
  assert.deepEqual(data.listings.map((listing) => listing.id), ['inside']);
  assert.equal(data.listings[0]?.price, 24100);
  assert.equal(marketCheckFilterArgs({
    latitude: 35.2271,
    longitude: -80.8431,
    radiusMiles: 25,
    filters: { minPrice: 24000, maxPrice: 24500 },
  }).price_range, '24000-24500');
});

test('search ranks a photo-less car behind a photo at the same distance', async () => {
  const store = new MemoryRateLimitStore();
  const near = {
    latitude: 35.006611,
    longitude: -80.946295,
    dealerName: 'Hidden Motors',
    dealerCity: 'Charlotte',
    dealerState: 'NC',
  };
  const blank: LiveVehicle = {
    ...vehicle(),
    id: 'near-blank',
    vin: '3N6CM0KN2GK693924',
    photoUrls: [],
    primaryPhotoUrl: undefined,
    thumbnailUrl: undefined,
    location: near,
  };
  const pictured: LiveVehicle = {
    ...vehicle(),
    id: 'near-photo',
    photoUrls: ['https://images.carsforsale.com/nv200.jpg'],
    primaryPhotoUrl: 'https://images.carsforsale.com/nv200.jpg',
    location: near,
  };
  const far: LiveVehicle = {
    ...vehicle(),
    id: 'far-photo',
    vin: '1HGCM82633A004352',
    photoUrls: ['https://images.inventoryrsc.com/far.jpg'],
    primaryPhotoUrl: 'https://images.inventoryrsc.com/far.jpg',
    location: { ...near, latitude: 35.22, longitude: -80.84 },
  };
  const response = await handleDiscoverSearch(
    searchRequest({ latitude: 35.0071, longitude: -80.9398, radius_miles: 50, page: 1, page_size: 20 }),
    {
      rateLimitStore: store,
      search: async () => ({ ...searchResult(), vehicles: [blank, far, pictured], numFound: 3, returned: 3, rows: 20 }),
    },
  );
  const { status, body } = await readJson(response);
  assert.equal(status, 200);
  const data = body.data as { listings: Array<{ id: string; media: { photo_links: string[] } }> };
  assert.deepEqual(data.listings.map((listing) => listing.id), ['near-photo', 'near-blank', 'far-photo']);
  assert.deepEqual(data.listings[0]?.media.photo_links, ['https://images.carsforsale.com/nv200.jpg']);
  assert.deepEqual(data.listings[1]?.media.photo_links, []);
  assert.equal(JSON.stringify(body).includes('Hidden Motors'), false);
  assert.equal(JSON.stringify(body).includes('http://'), false);
});

test('see-all uses the same MarketCheck args as Ask and one search call', async () => {
  const store = new MemoryRateLimitStore();
  const calls: Array<{ filters?: LiveSearchFilters; radiusMiles: number; rows?: number; start?: number }> = [];
  const payload = {
    latitude: 35.2271,
    longitude: -80.8431,
    radius_miles: 40,
    page: 1,
    page_size: 10,
    filters: {
      make: 'Honda,Toyota',
      model: 'CR-V,RAV4',
      maxPrice: 40000,
      bodyType: 'Minivan',
      condition: 'certified',
      exteriorColor: 'Blue',
      drivetrain: 'AWD',
      seatingCapacity: 7,
      thirdRow: 1,
      radiusMiles: 40,
      powertrainType: 'HEV',
      fuelType: 'Diesel',
      location: 'Fort Mill, SC',
    },
  };
  const response = await handleDiscoverSearch(searchRequest(payload), {
    rateLimitStore: store,
    search: async (params) => {
      calls.push({
        filters: params.filters,
        radiusMiles: params.radiusMiles,
        rows: params.rows,
        start: params.start,
      });
      return { ...searchResult(), numFound: 191, returned: 1, rows: 10 };
    },
  });
  const { status, body } = await readJson(response);
  assert.equal(status, 200);
  assert.equal(calls.length, 1);
  const askFilters: LiveSearchFilters = {
    make: 'Honda,Toyota',
    model: 'CR-V,RAV4',
    maxPrice: 40000,
    bodyType: 'Minivan',
    condition: 'certified',
    exteriorColor: 'Blue',
    drivetrain: 'AWD',
    seatingCapacity: 7,
    thirdRow: true,
    powertrainType: 'HEV',
    fuelType: 'Diesel',
  };
  const expectedFilters = filtersForAskSearch(askFilters);
  assert.deepEqual(calls[0]?.filters, expectedFilters);
  assert.equal(calls[0]?.radiusMiles, 40);
  assert.equal(calls[0]?.rows, 10);
  assert.equal(calls[0]?.start, 0);
  const sent = marketCheckFilterArgs({
    latitude: 35.2271,
    longitude: -80.8431,
    radiusMiles: calls[0]?.radiusMiles ?? 0,
    filters: calls[0]?.filters,
  });
  const askArgs = marketCheckFilterArgs({
    latitude: 35.2271,
    longitude: -80.8431,
    radiusMiles: 40,
    filters: expectedFilters,
  });
  assert.deepEqual(sent, askArgs);
  assert.equal(sent.make, 'Honda,Toyota');
  assert.equal(sent.model, 'CR-V,RAV4');
  assert.equal(sent.body_type, 'Minivan');
  assert.equal(sent.base_ext_color, 'Blue');
  assert.equal(sent.drivetrain, 'AWD');
  assert.equal(sent.powertrain_type, 'HEV');
  assert.equal(sent.fuel_type, 'Diesel');
  assert.equal(sent.seating_capacity, 7);
  assert.equal(typeof sent.seating_capacity, 'number');
  assert.equal(sent.car_type, 'certified');
  assert.equal(sent.exclude_certified, undefined);
  assert.equal(sent.price_range, '1-40000');
  assert.equal(sent.radius, 40);
  const planned = discoverSearchPlan({
    filters: {
      make: 'Honda,Toyota',
      maxPrice: 40000,
      bodyType: 'Minivan',
      radiusMiles: 40,
    },
    radiusMiles: 25,
  });
  assert.equal(planned.radiusMiles, 40);
  const pagination = (body.data as { pagination: { total: number; title: string } }).pagination;
  assert.equal(pagination.total, 191);
  assert.equal(pagination.title, 'Showing 100 of 191');
});

test('a 288-car search titles the capped page honestly', async () => {
  const store = new MemoryRateLimitStore();
  let calls = 0;
  const response = await handleDiscoverSearch(
    searchRequest({ latitude: 35.2271, longitude: -80.8431, page_size: 10, filters: { make: 'Toyota', model: 'RAV4', condition: 'used' } }),
    {
      rateLimitStore: store,
      search: async () => {
        calls += 1;
        const vehicles = Array.from({ length: 10 }, (_, index) => ({
          ...vehicle(),
          id: `listing-live-${index}`,
          vin: `4T1B11HK5JU12340${index}`,
        }));
        return { ...searchResult(), vehicles, numFound: 288, returned: 10, rows: 10 };
      },
    },
  );
  const { status, body } = await readJson(response);
  assert.equal(status, 200);
  assert.equal(calls, 1);
  const pagination = (body.data as {
    pagination: { total: number; total_pages: number; has_next_page: boolean; title: string };
  }).pagination;
  assert.equal(pagination.total, 288);
  assert.equal(pagination.total_pages, 10);
  assert.equal(pagination.has_next_page, true);
  assert.equal(pagination.title, 'Showing 100 of 288');
});

test('used Honda CR-V under 30000 keeps has_next_page when certified rows shrink page 1', async () => {
  const calls: Array<{ filters?: LiveSearchFilters; rows?: number; start?: number }> = [];
  const vehicles = [
    ...Array.from({ length: 7 }, (_, index) => crv(index, { condition: 'certified', price: 25000 })),
    ...Array.from({ length: 3 }, (_, index) => crv(index + 7, { condition: 'used', price: 24000 })),
  ];
  const response = await handleDiscoverSearch(
    searchRequest({
      latitude: 35.2271,
      longitude: -80.8431,
      page: 1,
      page_size: 10,
      filters: { make: 'Honda', model: 'CR-V', condition: 'used', maxPrice: 30000 },
    }),
    {
      rateLimitStore: new MemoryRateLimitStore(),
      search: async (params) => {
        calls.push({ filters: params.filters, rows: params.rows, start: params.start });
        return { ...searchResult(), vehicles, numFound: 426, returned: 10, rows: 10 };
      },
    },
  );
  const { status, body } = await readJson(response);
  assert.equal(status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.rows, 10);
  assert.equal(calls[0]?.start, 0);
  const sent = marketCheckFilterArgs({
    latitude: 35.2271,
    longitude: -80.8431,
    radiusMiles: 25,
    filters: calls[0]?.filters,
  });
  assert.equal(sent.make, 'Honda');
  assert.equal(sent.model, 'CR-V');
  assert.equal(sent.car_type, 'used');
  assert.equal(sent.exclude_certified, true);
  assert.equal(sent.price_range, '1-30000');
  const data = body.data as {
    listings: Array<{ id: string; inventory_type: string; price: number }>;
    pagination: { total: number; total_pages: number; has_next_page: boolean };
  };
  assert.deepEqual(data.listings.map((listing) => listing.id), ['crv-7', 'crv-8', 'crv-9']);
  assert.equal(data.listings.every((listing) => listing.inventory_type === 'used' && listing.price <= 30000), true);
  assert.equal(data.pagination.total, 426);
  assert.equal(data.pagination.total_pages, 10);
  assert.equal(data.pagination.has_next_page, true);
});

test('a full page of in-budget used rows is returned from the one search', async () => {
  let calls = 0;
  const vehicles = Array.from({ length: 10 }, (_, index) => crv(index, { condition: 'used', price: 22000 + index }));
  const response = await handleDiscoverSearch(
    searchRequest({
      latitude: 35.2271,
      longitude: -80.8431,
      page: 1,
      page_size: 10,
      filters: { make: 'Honda', model: 'CR-V', condition: 'used', maxPrice: 30000 },
    }),
    {
      rateLimitStore: new MemoryRateLimitStore(),
      search: async () => {
        calls += 1;
        return { ...searchResult(), vehicles, numFound: 426, returned: 10, rows: 10 };
      },
    },
  );
  const { status, body } = await readJson(response);
  assert.equal(status, 200);
  assert.equal(calls, 1);
  const data = body.data as { listings: Array<{ id: string }>; pagination: { has_next_page: boolean } };
  assert.equal(data.listings.length, 10);
  assert.equal(data.pagination.has_next_page, true);
});

test('invalid see-all filters are 400 and do not call MarketCheck', async () => {
  const store = new MemoryRateLimitStore();
  let calls = 0;
  const response = await handleDiscoverSearch(
    searchRequest({
      latitude: 35.2271,
      longitude: -80.8431,
      filters: { make: 'Honda,Toyota', drivetrain: '2WD', exteriorColor: 'Blue' },
    }),
    {
      rateLimitStore: store,
      search: async () => {
        calls += 1;
        return searchResult();
      },
    },
  );
  const { status, body } = await readJson(response);
  assert.equal(status, 400);
  assert.equal(calls, 0);
  assert.equal((body.error as { code: string }).code, 'INVALID_FILTERS');
});

test('validation errors are 400 before MarketCheck is called', async () => {
  const store = new MemoryRateLimitStore();
  let calls = 0;
  const response = await handleDiscoverSearch(
    searchRequest({ latitude: 35.2271 }),
    {
      rateLimitStore: store,
      search: async () => {
        calls += 1;
        return searchResult();
      },
    },
  );
  const { status, body } = await readJson(response);
  assert.equal(status, 400);
  assert.equal(calls, 0);
  const error = body.error as { code: string };
  assert.equal(error.code, 'INVALID_LOCATION');
  assert.equal(body.success, false);
});

test('over-limit search is 429 RATE_LIMITED and skips MarketCheck', async () => {
  const store = new MemoryRateLimitStore();
  const nowMs = 1_700_000_240_000;
  let calls = 0;
  const deps = {
    nowMs,
    rateLimitStore: store,
    search: async () => {
      calls += 1;
      return searchResult();
    },
  };
  for (let i = 0; i < 20; i += 1) {
    const ok = await handleDiscoverSearch(
      searchRequest({ latitude: 35.2271, longitude: -80.8431 }, '198.51.100.9'),
      deps,
    );
    assert.equal(ok.status, 200);
  }
  const blocked = await handleDiscoverSearch(
    searchRequest({ latitude: 35.2271, longitude: -80.8431 }, '198.51.100.9'),
    deps,
  );
  const { status, body } = await readJson(blocked);
  assert.equal(status, 429);
  assert.equal((body.error as { code: string }).code, 'RATE_LIMITED');
  assert.ok(blocked.headers.get('Retry-After'));
  assert.equal(calls, 20);
});

test('missing listing is 404 LISTING_NOT_FOUND', async () => {
  const store = new MemoryRateLimitStore();
  const response = await handleDiscoverListing(detailRequest('no-such-listing-id'), 'no-such-listing-id', {
    rateLimitStore: store,
    detail: async () => null,
  });
  const { status, body } = await readJson(response);
  assert.equal(status, 404);
  assert.equal((body.error as { code: string }).code, 'LISTING_NOT_FOUND');
});

test('detail does not require a shared inventory key and strips dealer fields', async () => {
  const store = new MemoryRateLimitStore();
  const response = await handleDiscoverListing(detailRequest('listing-live-1'), 'listing-live-1', {
    rateLimitStore: store,
    detail: async () => detail(),
  });
  const { status, body } = await readJson(response);
  assert.equal(status, 200);
  const listing = (body.data as Record<string, unknown>);
  assert.equal(listing.id, 'listing-live-1');
  assert.equal(JSON.stringify(body).includes('Hidden Motors'), false);
  assert.equal(JSON.stringify(body).includes('803-555-0100'), false);
  assert.equal(response.headers.get('x-api-key'), null);
});

test('a missing MarketCheck envelope is 502, not an empty demo page', async () => {
  const store = new MemoryRateLimitStore();
  const response = await handleDiscoverSearch(
    searchRequest({ latitude: 35.2271, longitude: -80.8431 }),
    {
      rateLimitStore: store,
      search: async () => ({
        vehicles: [],
        numFound: 0,
        returned: 0,
        start: 0,
        rows: 10,
        fromCache: false,
        latencyMs: 8,
        upstreamFailed: true,
      }),
    },
  );
  const { status, body } = await readJson(response);
  assert.equal(status, 502);
  assert.equal((body.error as { code: string }).code, 'UPSTREAM_ERROR');
  assert.equal('data' in body, false);
});

test('MarketCheck quota becomes 503 UPSTREAM_QUOTA with no demo rows', async () => {
  const store = new MemoryRateLimitStore();
  const response = await handleDiscoverSearch(
    searchRequest({ latitude: 35.2271, longitude: -80.8431 }),
    {
      rateLimitStore: store,
      search: async () => {
        throw new MarketCheckQuotaError();
      },
    },
  );
  const { status, body } = await readJson(response);
  assert.equal(status, 503);
  assert.equal((body.error as { code: string }).code, 'UPSTREAM_QUOTA');
  assert.equal(
    (body.error as { message: string }).message,
    'Live vehicle inventory is temporarily unavailable. Please try again later.',
  );
  assert.equal('data' in body, false);
});

function unavailableStore(): RateLimitStore {
  return {
    async hit(bucket) {
      if (bucket.includes(':g:d')) throw new Error('connect ECONNREFUSED');
      return {
        allowed: true,
        count: 1,
        limit: 40,
        remaining: 39,
        resetAtMs: 1_700_000_500_000,
      };
    },
  };
}

test('discover search stays 503 when the rate-limit table is missing', async () => {
  let calls = 0;
  const response = await handleDiscoverSearch(
    searchRequest({ latitude: 35.2271, longitude: -80.8431 }, '203.0.113.74'),
    {
      rateLimitEnv: PRODUCTION_ENV,
      rateLimitStore: {
        async hit() {
          const error = new Error('relation "public.public_discover_rate_limits" does not exist');
          (error as Error & { code: string }).code = '42P01';
          throw error;
        },
      },
      search: async () => {
        calls += 1;
        return searchResult();
      },
    },
  );
  const { status, body } = await readJson(response);
  assert.equal(status, 503);
  assert.equal((body.error as { code: string }).code, 'RATE_LIMIT_UNAVAILABLE');
  assert.equal(calls, 0);
  assert.equal(JSON.stringify(body).includes('42P01'), false);
  assert.equal(JSON.stringify(body).includes('public_discover_rate_limits'), false);
});

test('production store errors are 503 and search does not call MarketCheck', async () => {
  let calls = 0;
  const response = await handleDiscoverSearch(
    searchRequest({ latitude: 35.2271, longitude: -80.8431 }, '203.0.113.70'),
    {
      rateLimitEnv: PRODUCTION_ENV,
      rateLimitStore: unavailableStore(),
      search: async () => {
        calls += 1;
        return searchResult();
      },
    },
  );
  const { status, body } = await readJson(response);
  assert.equal(status, 503);
  assert.equal((body.error as { code: string }).code, 'RATE_LIMIT_UNAVAILABLE');
  assert.equal(calls, 0);
  assert.equal(JSON.stringify(body).includes('ECONNREFUSED'), false);
  assert.equal(JSON.stringify(body).includes('public_discover_rate_limits'), false);
});

test('development still reaches search when the durable store errors', async () => {
  let calls = 0;
  const response = await handleDiscoverSearch(
    searchRequest({ latitude: 35.2271, longitude: -80.8431 }, '203.0.113.73'),
    {
      rateLimitEnv: { NODE_ENV: 'development' },
      rateLimitStore: unavailableStore(),
      search: async () => {
        calls += 1;
        return searchResult();
      },
    },
  );
  assert.equal(response.status, 200);
  assert.equal(calls, 1);
});

test('production without a durable store is 503 and detail does not call MarketCheck', async () => {
  let calls = 0;
  const response = await handleDiscoverListing(
    detailRequest('listing-live-1', '203.0.113.71'),
    'listing-live-1',
    {
      rateLimitEnv: { NODE_ENV: 'production' },
      detail: async () => {
        calls += 1;
        return detail();
      },
    },
  );
  const { status, body } = await readJson(response);
  assert.equal(status, 503);
  assert.equal((body.error as { code: string }).code, 'RATE_LIMIT_UNAVAILABLE');
  assert.equal(calls, 0);
});

test('detail ignores a client x-drevvy-subject header', async () => {
  const subject = '11111111-1111-4111-8111-111111111111';
  let seen: string | undefined = 'unset';
  const request = new Request('https://api.drevvy.com/api/public/discover/listings/listing-live-1', {
    method: 'GET',
    headers: {
      'x-forwarded-for': '203.0.113.72',
      'x-drevvy-subject': subject,
    },
  });
  const response = await handleDiscoverListing(request, 'listing-live-1', {
    rateLimitStore: new MemoryRateLimitStore(),
    detail: async () => {
      seen = currentSubjectHash();
      return detail();
    },
  });
  const { status, body } = await readJson(response);
  assert.equal(status, 200);
  assert.equal(seen, undefined);
  assert.equal(JSON.stringify(body).includes(subject), false);
});

test('invalid listing id is 400 and does not call detail', async () => {
  let calls = 0;
  const response = await handleDiscoverListing(detailRequest('no'), 'no', {
    rateLimitStore: new MemoryRateLimitStore(),
    detail: async () => {
      calls += 1;
      return detail();
    },
  });
  assert.equal(response.status, 400);
  assert.equal(calls, 0);
  const body = await response.json() as { error: { code: string } };
  assert.equal(body.error.code, 'INVALID_ID');
});

const SHOPPER_TOKEN = 'signed-in-shopper-token';
const INVENTORY_KEY = 'inventory-search-key';

function shopperAuthProbe() {
  const calls: string[] = [];
  const cache = new VerifiedTokenCache();
  return {
    calls,
    shopperAuth: (request: Request) => optionalVerifiedShopper(request, {
      cache,
      inventoryApiKey: INVENTORY_KEY,
      getUser: async (token) => {
        calls.push(token);
        if (token === SHOPPER_TOKEN) return { user: { id: 'user-signed-in' }, error: null };
        if (token === 'throws') throw new Error('auth down');
        return { user: null, error: { message: 'expired', status: 401 } };
      },
    }),
  };
}

function authedSearch(authorization: string | null, ip = '203.0.113.77'): Request {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-forwarded-for': ip,
  };
  if (authorization) headers.authorization = authorization;
  return new Request('https://api.drevvy.com/api/public/discover/search', {
    method: 'POST',
    headers,
    body: JSON.stringify({ latitude: 35.2271, longitude: -80.8431, page_size: 10 }),
  });
}

function ipDayDenyingStore(): { store: RateLimitStore; buckets: string[] } {
  const buckets: string[] = [];
  return {
    buckets,
    store: {
      async hit(bucket, windowStartMs, windowMs, limit) {
        buckets.push(bucket);
        const denied = bucket.includes(':ip:') && bucket.endsWith(':d');
        return {
          allowed: !denied,
          count: denied ? limit + 1 : 1,
          limit,
          remaining: denied ? 0 : Math.max(0, limit - 1),
          resetAtMs: windowStartMs + windowMs,
        };
      },
    },
  };
}

test('a valid shopper bearer token skips the Discover per-IP day bucket', async () => {
  const auth = shopperAuthProbe();
  let calls = 0;
  const { store, buckets } = ipDayDenyingStore();
  const deps = {
    rateLimitStore: store,
    shopperAuth: auth.shopperAuth,
    search: async () => {
      calls += 1;
      return searchResult();
    },
  };

  const anonymous = await handleDiscoverSearch(authedSearch(null), deps);
  const anonymousBody = await anonymous.json() as { error: { code: string } };
  assert.equal(anonymous.status, 429);
  assert.equal(anonymousBody.error.code, 'RATE_LIMITED');
  assert.equal(calls, 0);
  assert.deepEqual(auth.calls, []);
  assert.equal(buckets.some((bucket) => bucket.startsWith('disc:search:ip:') && bucket.endsWith(':d')), true);
  const anonymousCount = buckets.length;

  const invalid = await handleDiscoverSearch(authedSearch('Bearer expired-token'), deps);
  const invalidBody = await invalid.json() as { error: { code: string } };
  assert.equal(invalid.status, 429);
  assert.notEqual(invalid.status, 401);
  assert.equal(invalidBody.error.code, 'RATE_LIMITED');
  assert.equal(calls, 0);
  assert.deepEqual(auth.calls, ['expired-token']);
  assert.equal(buckets.length > anonymousCount, true);

  const shared = await handleDiscoverSearch(authedSearch(`Bearer ${INVENTORY_KEY}`), deps);
  assert.equal(shared.status, 429);
  assert.deepEqual(auth.calls, ['expired-token']);

  buckets.length = 0;
  const signedIn = await handleDiscoverSearch(authedSearch(`Bearer ${SHOPPER_TOKEN}`), deps);
  const signedBody = await readJson(signedIn);
  assert.equal(signedBody.status, 200);
  assert.equal(signedBody.body.success, true);
  assert.equal(calls, 1);
  assert.equal(buckets.some((bucket) => bucket.includes(':ip:')), false);
  assert.deepEqual(buckets, ['disc:search:g:m', 'disc:search:g:d']);
  assert.equal(signedIn.headers.get('RateLimit-Limit'), String(DISCOVER_LIMITS.search.globalPerMinute));
  assert.match(signedIn.headers.get('access-control-allow-headers') ?? '', /Authorization/);

  const memory = new MemoryRateLimitStore();
  let ipDayHits = 0;
  const counting: RateLimitStore = {
    async hit(bucket, windowStartMs, windowMs, limit, nowMs) {
      if (bucket.startsWith('disc:search:ip:') && bucket.endsWith(':d')) ipDayHits += 1;
      return memory.hit(bucket, windowStartMs, windowMs, limit, nowMs);
    },
  };
  const counted = { ...deps, rateLimitStore: counting };
  await handleDiscoverSearch(authedSearch(null, '198.51.100.40'), counted);
  assert.equal(ipDayHits, 1);
  await handleDiscoverSearch(authedSearch(`Bearer ${SHOPPER_TOKEN}`, '198.51.100.40'), counted);
  assert.equal(ipDayHits, 1);
  await handleDiscoverSearch(authedSearch('Bearer not-a-session', '198.51.100.40'), counted);
  assert.equal(ipDayHits, 2);
  assert.equal(calls, 4);
});

test('a thrown shopper check stays anonymous and still loads Discover', async () => {
  const auth = shopperAuthProbe();
  let calls = 0;
  const response = await handleDiscoverSearch(authedSearch('Bearer throws', '198.51.100.41'), {
    rateLimitStore: new MemoryRateLimitStore(),
    shopperAuth: auth.shopperAuth,
    search: async () => {
      calls += 1;
      return searchResult();
    },
  });
  assert.equal(response.status, 200);
  assert.equal(calls, 1);
  assert.deepEqual(auth.calls, ['throws']);
});

test('discover detail skips per-IP buckets for a valid shopper token', async () => {
  const auth = shopperAuthProbe();
  const { store, buckets } = ipDayDenyingStore();
  let calls = 0;
  const denied = await handleDiscoverListing(detailRequest('listing-live-1', '198.51.100.42'), 'listing-live-1', {
    rateLimitStore: store,
    shopperAuth: auth.shopperAuth,
    detail: async () => {
      calls += 1;
      return detail();
    },
  });
  assert.equal(denied.status, 429);
  assert.equal(calls, 0);

  buckets.length = 0;
  const allowed = await handleDiscoverListing(
    new Request('https://api.drevvy.com/api/public/discover/listings/listing-live-1', {
      headers: {
        'x-forwarded-for': '198.51.100.42',
        authorization: `Bearer ${SHOPPER_TOKEN}`,
      },
    }),
    'listing-live-1',
    {
      rateLimitStore: store,
      shopperAuth: auth.shopperAuth,
      detail: async () => {
        calls += 1;
        return detail();
      },
    },
  );
  assert.equal(allowed.status, 200);
  assert.equal(calls, 1);
  assert.equal(buckets.some((bucket) => bucket.includes(':ip:')), false);
  assert.equal(buckets.includes('disc:detail:g:d'), true);
});

test('discover search schema stays strict', async () => {
  let calls = 0;
  const store = new MemoryRateLimitStore();
  const search = async () => {
    calls += 1;
    return searchResult();
  };
  const unknown = await handleDiscoverSearch(
    searchRequest({ latitude: 35.2271, longitude: -80.8431, dealerId: 'secret' }),
    { rateLimitStore: store, search },
  );
  const unknownBody = await unknown.json() as { error: { code: string } };
  assert.equal(unknown.status, 400);
  assert.equal(unknownBody.error.code, 'INVALID_REQUEST');
  const oversize = await handleDiscoverSearch(
    searchRequest({ latitude: 35.2271, longitude: -80.8431, page_size: 21 }),
    { rateLimitStore: store, search },
  );
  const oversizeBody = await oversize.json() as { error: { code: string } };
  assert.equal(oversize.status, 400);
  assert.equal(oversizeBody.error.code, 'INVALID_PAGINATION');
  assert.equal(calls, 0);
});

test('discover CORS allows the Authorization header', () => {
  const options = discoverOptionsResponse();
  assert.equal(options.status, 204);
  assert.match(options.headers.get('access-control-allow-headers') ?? '', /Authorization/);
});
