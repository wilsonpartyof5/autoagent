/**
 * Ask QA contract: the reply cites the cards, a hybrid follow-up keeps the
 * earlier SUV search, and See-all can render the same filters as chips.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import type { LiveSearchFilters, LiveVehicle } from '@/lib/marketcheck/mcp-adapter';
import { MemoryRateLimitStore } from '@/lib/public-discover/rate-limit';
import { deterministicParse } from '@/lib/query/deterministic-parse';
import { namedVehicleFromMessage } from '@/lib/query/vehicle-lexicon';

import { publicListingFromSearchVehicle } from '@/lib/public-discover/allowlist';

import { handleConsumerAsk, type AskHandlerDeps } from './ask';

const LAT = 35.22;
const LNG = -80.84;

function car(patch: Partial<LiveVehicle> & Pick<LiveVehicle, 'id' | 'make' | 'model' | 'price'>): LiveVehicle {
  return {
    vin: `5XYZU3LB5HG${patch.id.replace(/\W/g, '').slice(0, 6).padEnd(6, '0')}`,
    year: 2024,
    trim: 'SE',
    condition: 'used',
    miles: 12000,
    bodyType: 'SUV',
    fuelType: 'Unleaded',
    powertrainType: 'HEV',
    exteriorColor: 'White',
    baseExteriorColor: 'White',
    seatingCapacity: 7,
    primaryPhotoUrl: 'https://cdn.example.com/suv.jpg',
    photoUrls: ['https://cdn.example.com/suv.jpg'],
    location: { latitude: LAT, longitude: LNG, dealerName: 'Example Motors' },
    ...patch,
  };
}

type Turn = {
  message: string;
  vehicles?: LiveVehicle[];
  numFound?: number;
  reply?: string;
};

async function conversation(userId: string, turns: Turn[]) {
  const calls: LiveSearchFilters[] = [];
  let replyQueue = turns.map((turn) => turn.reply);
  const deps: AskHandlerDeps = {
    requireAuth: async () => ({ userId }),
    dealerLookup: async () => false,
    store: new MemoryRateLimitStore(),
    env: { NODE_ENV: 'test', SUPABASE_JWT_SECRET: 'test-signing-secret-value', DREVVY_IP_HASH_PEPPER: 'pepper' },
    nowMs: 1_700_000_000_000,
    uuid: () => 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    geocode: async () => null,
    resolveCanonical: async (filters) => ({ canonicalFilters: filters }),
    search: async (params) => {
      calls.push(params.filters ?? {});
      const turn = turns[calls.length - 1];
      return { vehicles: turn?.vehicles ?? [], numFound: turn?.numFound ?? 0 };
    },
    reply: async () => {
      const next = replyQueue[calls.length - 1];
      return next ?? 'Found a car that is not on the cards at $1.';
    },
    log: () => undefined,
    origin: 'https://api.drevvy.com',
  };
  const bodies: Array<{
    reply: string;
    filters: Record<string, string | number>;
    appliedFilters?: Array<{ key: string; label: string }>;
    listings: Array<{ price: number; inventory_type: string; build: { make: string; model: string; powertrain_type?: string; seating_capacity?: number } }>;
    total: number;
    conversationId: string;
  }> = [];
  let conversationId: string | undefined;
  for (const turn of turns) {
    const response = await handleConsumerAsk(new Request('https://api.drevvy.com/api/consumer/ask', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer shopper-jwt',
        'x-forwarded-for': '203.0.113.17',
      },
      body: JSON.stringify({
        message: turn.message,
        lat: LAT,
        lng: LNG,
        ...(conversationId ? { conversationId } : {}),
      }),
    }), deps);
    assert.equal(response.status, 200, turn.message);
    const body = await response.json() as (typeof bodies)[number];
    conversationId = body.conversationId;
    bodies.push(body);
  }
  return { calls, bodies };
}

test('price words set a floor', () => {
  assert.equal(deterministicParse('at least $37,610').filters.minPrice, 37610);
  assert.equal(deterministicParse('minimum $37,610').filters.minPrice, 37610);
  assert.equal(deterministicParse('no less than 37610').filters.minPrice, 37610);
  assert.equal(deterministicParse('starting at $37,610').filters.minPrice, 37610);
  assert.equal(deterministicParse('between $20,000 and $45,000').filters.minPrice, 20000);
  assert.equal(deterministicParse('between $20,000 and $45,000').filters.maxPrice, 45000);
  assert.equal(deterministicParse('tow a 7,000 lb trailer').filters.maxPrice, undefined);
  assert.equal(namedVehicleFromMessage('Soul')?.model, 'Soul');
  assert.equal(namedVehicleFromMessage('the second one'), null);
  assert.equal(namedVehicleFromMessage('make it a hybrid'), null);
});

test('an HEV search labels a plain Unleaded row as Hybrid', () => {
  const listing = publicListingFromSearchVehicle(
    car({ id: 'unleaded', make: 'Hyundai', model: 'Santa Fe', price: 42032, fuelType: 'Unleaded', powertrainType: undefined }),
    { latitude: LAT, longitude: LNG },
    { searchedPowertrain: 'HEV' },
  );
  assert.equal(listing?.build.powertrain_type, 'Hybrid');
  assert.equal(listing?.build.seating_capacity, 7);
});

test('make it a hybrid keeps the white 3-row SUV under $45k and only cites the cards', async () => {
  const cards = [
    car({
      id: 'highlander',
      year: 2024,
      make: 'Toyota',
      model: 'Grand Highlander',
      trim: 'XLE',
      price: 44537,
      fuelType: 'Unleaded',
      seatingCapacity: 8,
    }),
    car({
      id: 'santafe',
      year: 2026,
      make: 'Hyundai',
      model: 'Santa Fe',
      trim: 'SE',
      price: 42032,
      fuelType: 'Unleaded',
      seatingCapacity: 7,
    }),
  ];
  const { calls, bodies } = await conversation('hybrid-follow-up', [
    {
      message: 'white 3-row SUV with third row seating under $45k',
      vehicles: cards,
      numFound: 325,
    },
    {
      message: 'make it a hybrid',
      vehicles: cards,
      numFound: 31,
      reply: 'Found 31 matches. A Santa Fe SE at $32,788 is a good one.',
    },
  ]);
  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.bodyType, 'SUV');
  assert.equal(calls[0]?.exteriorColor, 'White');
  assert.equal(calls[0]?.maxPrice, 45000);
  assert.equal(calls[0]?.thirdRow, true);
  assert.equal(calls[1]?.bodyType, 'SUV');
  assert.equal(calls[1]?.exteriorColor, 'White');
  assert.equal(calls[1]?.maxPrice, 45000);
  assert.equal(calls[1]?.thirdRow, true);
  assert.equal(calls[1]?.powertrainType, 'HEV');
  assert.equal(calls[1]?.fuelType, undefined);

  const follow = bodies[1]!;
  assert.equal(follow.total, 31);
  assert.match(follow.reply, /Grand Highlander/);
  assert.match(follow.reply, /Santa Fe/);
  assert.match(follow.reply, /\$44,537/);
  assert.match(follow.reply, /\$42,032/);
  assert.equal(follow.reply.includes('32,788'), false);
  assert.equal(follow.listings.length, 2);
  assert.deepEqual(follow.listings.map((listing) => listing.build.powertrain_type), ['Hybrid', 'Hybrid']);
  assert.deepEqual(follow.listings.map((listing) => listing.build.seating_capacity), [8, 7]);
  const labels = (follow.appliedFilters ?? []).map((chip) => chip.label);
  assert.ok(labels.includes('SUV'), labels.join(', '));
  assert.ok(labels.includes('White'), labels.join(', '));
  assert.ok(labels.includes('Third row'), labels.join(', '));
  assert.ok(labels.includes('Under $45,000'), labels.join(', '));
  assert.ok(labels.includes('Hybrid'), labels.join(', '));
  assert.equal(follow.filters.powertrainType, 'HEV');
});

test('make it a plug-in hybrid keeps the same SUV filters', async () => {
  const { calls } = await conversation('phev-follow-up', [
    {
      message: 'white 3-row SUV with third row seating under $45k',
      vehicles: [car({ id: 'a', make: 'Toyota', model: 'Highlander', price: 40000 })],
      numFound: 10,
    },
    {
      message: 'make it a plug-in hybrid',
      vehicles: [car({ id: 'b', make: 'Toyota', model: 'Highlander', price: 41000, fuelType: 'Plug-in Hybrid' })],
      numFound: 4,
    },
  ]);
  assert.equal(calls[1]?.powertrainType, 'PHEV');
  assert.equal(calls[1]?.bodyType, 'SUV');
  assert.equal(calls[1]?.exteriorColor, 'White');
  assert.equal(calls[1]?.maxPrice, 45000);
  assert.equal(calls[1]?.thirdRow, true);
});

test('a named model replaces the carried car, including a bare Soul', async () => {
  const prius = [car({ id: 'prius', make: 'Toyota', model: 'Prius', year: 2021, price: 8900, trim: 'XLE' })];
  const soul = await conversation('soul-override', [
    { message: 'Toyota Prius', vehicles: prius, numFound: 3 },
    { message: 'Soul', vehicles: [car({ id: 'soul', make: 'Kia', model: 'Soul', price: 18000 })], numFound: 2 },
  ]);
  assert.equal(soul.calls[1]?.model, 'Soul');
  assert.match(soul.calls[1]?.make ?? '', /kia/i);
  assert.equal(soul.calls[1]?.year, undefined);
  assert.equal(soul.calls[1]?.minYear, undefined);

  const liked = await conversation('soul-year', [
    { message: 'Toyota Prius', vehicles: prius, numFound: 3 },
    {
      message: 'I like the 2025 Kia Soul',
      vehicles: [car({ id: 'soul25', make: 'Kia', model: 'Soul', year: 2025, price: 22000 })],
      numFound: 1,
    },
  ]);
  assert.equal(liked.calls[1]?.model, 'Soul');
  assert.equal(liked.calls[1]?.minYear, 2025);
  assert.equal(liked.calls[1]?.maxYear, 2025);

  const odyssey = await conversation('odyssey-override', [
    {
      message: '2025 Honda Civic',
      vehicles: [car({ id: 'civic', make: 'Honda', model: 'Civic', year: 2025, price: 25000, trim: 'Sport' })],
      numFound: 6,
    },
    {
      message: 'I like the Honda Odyssey',
      vehicles: [car({ id: 'ody', make: 'Honda', model: 'Odyssey', price: 32000 })],
      numFound: 2,
    },
  ]);
  assert.equal(odyssey.calls[1]?.make, 'Honda');
  assert.equal(odyssey.calls[1]?.model, 'Odyssey');
  assert.equal(odyssey.calls[1]?.minYear, undefined);
  assert.equal(odyssey.calls[1]?.trim, undefined);
});

test('the second one is the second model the reply showed, not the second duplicate card', async () => {
  const { calls } = await conversation('ordinal-models', [
    {
      message: 'used trucks',
      numFound: 40,
      vehicles: [
        car({ id: 'f1', make: 'Ford', model: 'F-150', trim: 'XLT', price: 39000, bodyType: 'Pickup' }),
        car({ id: 'f2', make: 'Ford', model: 'F-150', trim: 'Lariat', price: 42000, bodyType: 'Pickup' }),
        car({ id: 'silverado', make: 'Chevrolet', model: 'Silverado', trim: 'LT', price: 41000, bodyType: 'Pickup' }),
      ],
    },
    {
      message: 'the second one',
      numFound: 5,
      vehicles: [car({ id: 's2', make: 'Chevrolet', model: 'Silverado', price: 41000, bodyType: 'Pickup' })],
    },
  ]);
  assert.equal(calls[1]?.make, 'Chevrolet');
  assert.equal(calls[1]?.model, 'Silverado');
  assert.equal(calls.length, 2);
});

test('a price floor is searched and cars under it are not returned', async () => {
  const { calls, bodies } = await conversation('price-floor', [
    {
      message: 'Ford F-150 at least $37,610',
      numFound: 14,
      vehicles: [
        car({ id: 'low', make: 'Ford', model: 'F-150', price: 29171, bodyType: 'Pickup' }),
        car({ id: 'ok', make: 'Ford', model: 'F-150', price: 39000, bodyType: 'Pickup' }),
      ],
    },
  ]);
  assert.equal(calls[0]?.minPrice, 37610);
  assert.equal(calls[0]?.model, 'F-150');
  assert.deepEqual(bodies[0]?.listings.map((listing) => listing.price), [39000]);
  assert.equal(bodies[0]?.reply.includes('29,171'), false);
  assert.match(bodies[0]?.reply ?? '', /F-150/);
});

test('used does not return certified cars and still quotes numFound', async () => {
  const { calls, bodies } = await conversation('used-not-cpo', [
    {
      message: 'Used Honda CR-V',
      numFound: 48,
      vehicles: [
        car({ id: 'used', make: 'Honda', model: 'CR-V', condition: 'used', price: 24000 }),
        car({ id: 'cpo', make: 'Honda', model: 'CR-V', condition: 'certified', price: 25000 }),
      ],
    },
  ]);
  assert.equal(calls[0]?.condition, 'used');
  assert.equal(bodies[0]?.listings.length, 1);
  assert.equal(bodies[0]?.listings[0]?.inventory_type, 'used');
  assert.equal(bodies[0]?.total, 48);
  assert.match(bodies[0]?.reply ?? '', /Found 48\b/);
  assert.match(bodies[0]?.reply ?? '', /CR-V/);
});
