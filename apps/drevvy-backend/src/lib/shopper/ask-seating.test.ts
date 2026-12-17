import assert from 'node:assert/strict';
import test from 'node:test';

import { resetMarketCheckCacheForTests } from '@/lib/marketcheck/cache-policy';
import {
  marketCheckFilterArgs,
  searchActiveCarsMcp,
  type LiveSearchFilters,
  type LiveVehicle,
} from '@/lib/marketcheck/mcp-adapter';
import { parseDiscoverSearchBody } from '@/lib/public-discover/schema';
import { deterministicParse } from '@/lib/query/deterministic-parse';
import { matchListingsToFilters } from '@/lib/query/listing-filter';
import { validateAndNormalize } from '@/lib/query/parse-inventory-query';
import { interpretSeating } from '@/lib/query/seating';

import { publicAskFilters } from './ask';
import { discoverSearchPlan, filtersForAskSearch } from './ask-market-filters';

const PROD_FILTERS = {
  bodyType: 'SUV',
  minPrice: 0,
  maxPrice: 45000,
  exteriorColor: 'White',
  seatingCapacity: '7,8',
} as unknown as LiveSearchFilters;

function wire(filters: LiveSearchFilters | undefined) {
  return marketCheckFilterArgs({
    latitude: 35.22,
    longitude: -80.84,
    radiusMiles: 25,
    filters,
  });
}

function vehicle(id: string, seatingCapacity?: number): LiveVehicle {
  return {
    id,
    year: 2022,
    make: 'Ford',
    model: 'Explorer',
    condition: 'used',
    price: 32000,
    bodyType: 'SUV',
    exteriorColor: 'White',
    baseExteriorColor: 'White',
    seatingCapacity,
    location: { latitude: 35.22, longitude: -80.84, dealerName: 'Example Motors' },
  };
}

test('prod Ask filters send an integer seat count and still pass Discover', () => {
  const safe = filtersForAskSearch(PROD_FILTERS);
  assert.equal(safe.thirdRow, true);
  assert.equal(safe.seatingCapacity, undefined);
  const args = wire(safe);
  assert.equal(args.body_type, 'SUV');
  assert.equal(args.price_range, '0-45000');
  assert.equal(args.base_ext_color, 'White');
  assert.equal(args.seating_capacity, 7);
  assert.equal(typeof args.seating_capacity, 'number');
  assert.equal(JSON.stringify(args).includes('7,8'), false);

  const emitted = publicAskFilters({
    bodyType: 'SUV',
    minPrice: 0,
    maxPrice: 45000,
    exteriorColor: 'White',
    thirdRow: true,
  });
  const seen = parseDiscoverSearchBody({
    latitude: 35.22,
    longitude: -80.84,
    filters: emitted,
  });
  assert.equal(seen.filters.thirdRow, 1);
  assert.equal(seen.filters.bodyType, 'SUV');
  assert.equal(seen.filters.maxPrice, 45000);
  assert.equal(seen.filters.exteriorColor, 'White');
  assert.equal(seen.filters.seatingCapacity, undefined);
  assert.equal(JSON.stringify(emitted).includes('7,8'), false);

  const planned = discoverSearchPlan({ filters: emitted, radiusMiles: 25 });
  assert.equal(wire(planned.filters).seating_capacity, 7);
});

test('seat phrasings become the minimum MarketCheck integer', () => {
  const orSeats = deterministicParse('white SUVs under $45k with 7 or 8 seats');
  assert.equal(orSeats.filters.thirdRow, true);
  assert.equal(orSeats.filters.seatingCapacity, undefined);
  assert.equal(orSeats.filters.bodyType, 'SUV');
  assert.equal(orSeats.filters.maxPrice, 45000);
  assert.equal(orSeats.filters.exteriorColor, 'White');
  const orApi = validateAndNormalize(orSeats.filters, orSeats.explicitFields).apiCompatibleFilters;
  assert.equal(wire(filtersForAskSearch({
    bodyType: orApi.bodyType,
    maxPrice: orApi.maxPrice,
    exteriorColor: orApi.exteriorColor,
    thirdRow: orApi.thirdRow,
  })).seating_capacity, 7);

  const plus = deterministicParse('7+ seats');
  assert.equal(plus.filters.seatingCapacity, 7);
  assert.equal(plus.filters.seatingAtLeast, true);
  assert.equal(plus.filters.thirdRow, undefined);
  const plusEmitted = publicAskFilters({
    bodyType: 'SUV',
    maxPrice: 45000,
    exteriorColor: 'White',
    seatingCapacity: 7,
    seatingAtLeast: true,
  });
  const plusSeen = parseDiscoverSearchBody({
    latitude: 35.22,
    longitude: -80.84,
    filters: plusEmitted,
  });
  assert.equal(plusSeen.filters.seatingCapacity, 7);
  assert.equal(plusSeen.filters.seatingAtLeast, 1);
  assert.equal(wire(filtersForAskSearch({
    bodyType: 'SUV',
    maxPrice: 45000,
    exteriorColor: 'White',
    seatingCapacity: 7,
    seatingAtLeast: true,
  })).seating_capacity, 7);

  assert.equal(deterministicParse('Ford Explorer with a third row').filters.thirdRow, true);
  assert.equal(deterministicParse('7,8 seats').filters.thirdRow, true);
  assert.equal(deterministicParse('8-passenger').filters.seatingCapacity, 8);
  assert.equal(deterministicParse('8-passenger').filters.thirdRow, undefined);

  assert.equal(interpretSeating({ seatingCapacity: [7, 8] })?.thirdRow, true);
  assert.equal(interpretSeating({ seatingCapacity: [7, 8] })?.minimum, 7);
  assert.equal(interpretSeating({ seatingCapacity: '7,8' })?.minimum, 7);
  assert.equal(interpretSeating({ seatingCapacity: '7+' })?.atLeast, true);
  assert.equal(interpretSeating({ seatingCapacity: '7+' })?.minimum, 7);
  assert.equal(interpretSeating({ thirdRow: true })?.minimum, 7);
  assert.equal(interpretSeating({ seatingCapacity: 'lots' }), undefined);

  const dropped = filtersForAskSearch({
    bodyType: 'SUV',
    maxPrice: 45000,
    exteriorColor: 'White',
    seatingCapacity: 'lots' as unknown as number,
  });
  const droppedArgs = wire(dropped);
  assert.equal(droppedArgs.seating_capacity, undefined);
  assert.equal(droppedArgs.body_type, 'SUV');
  assert.equal(droppedArgs.price_range, '0-45000');
  assert.equal(droppedArgs.base_ext_color, 'White');
  assert.equal(wire(filtersForAskSearch({
    ...PROD_FILTERS,
    seatingCapacity: [7, 8] as unknown as number,
  })).seating_capacity, 7);
});

test('multi-seat results keep 7, 8, and rows with no seat count', () => {
  const center = { latitude: 35.22, longitude: -80.84 };
  const vehicles = [
    vehicle('seven', 7),
    vehicle('eight', 8),
    vehicle('five', 5),
    vehicle('nine', 9),
    vehicle('blank'),
  ];
  const third = matchListingsToFilters({
    vehicles,
    filters: { thirdRow: true },
    center,
    radiusMiles: 25,
  });
  assert.deepEqual(third.vehicles.map((row) => row.id), ['seven', 'eight', 'blank']);
  assert.equal(third.unverified.includes('thirdRow'), false);
  assert.equal(third.dropped, true);

  const none = matchListingsToFilters({
    vehicles: [vehicle('blank')],
    filters: { thirdRow: true },
    center,
    radiusMiles: 25,
  });
  assert.equal(none.vehicles.length, 1);
  assert.deepEqual(none.unverified, ['thirdRow']);
  assert.equal(none.dropped, false);

  const atLeast = matchListingsToFilters({
    vehicles,
    filters: { seatingCapacity: 7, seatingAtLeast: true },
    center,
    radiusMiles: 25,
  });
  assert.deepEqual(atLeast.vehicles.map((row) => row.id), ['seven', 'eight', 'nine', 'blank']);

  const exact = matchListingsToFilters({
    vehicles,
    filters: { seatingCapacity: 7 },
    center,
    radiusMiles: 25,
  });
  assert.deepEqual(exact.vehicles.map((row) => row.id), ['seven']);
});

test('the prod seat filter is one MarketCheck search', async () => {
  process.env.MARKETCHECK_API_KEY = 'test-marketcheck-key';
  resetMarketCheckCacheForTests();
  const calls: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(String(init?.body ?? ''));
    return new Response(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: JSON.stringify({ data: { listings: [], num_found: 0 } }) }],
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  try {
    const result = await searchActiveCarsMcp({
      latitude: 35.22,
      longitude: -80.84,
      radiusMiles: 25,
      filters: filtersForAskSearch(PROD_FILTERS),
    });
    assert.equal(calls.length, 1);
    assert.equal(result.upstreamFailed, undefined);
    const body = JSON.parse(calls[0] ?? '{}') as { params: { name: string; arguments: Record<string, unknown> } };
    assert.equal(body.params.name, 'search_active_cars');
    assert.equal(body.params.arguments.seating_capacity, 7);
    assert.equal(typeof body.params.arguments.seating_capacity, 'number');
    assert.equal(body.params.arguments.body_type, 'SUV');
    assert.equal(body.params.arguments.price_range, '0-45000');
    assert.equal(body.params.arguments.base_ext_color, 'White');
    assert.equal(calls[0]?.includes('7,8'), false);
  } finally {
    globalThis.fetch = original;
    resetMarketCheckCacheForTests();
  }
});
