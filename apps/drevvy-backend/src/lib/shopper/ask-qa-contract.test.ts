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
  previousFilters?: Record<string, string | number>;
};

async function conversation(userId: string, turns: Turn[], extra: Partial<AskHandlerDeps> = {}) {
  const calls: LiveSearchFilters[] = [];
  const logs: string[] = [];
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
    log: (line) => { logs.push(line); },
    origin: 'https://api.drevvy.com',
    ...extra,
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
        ...(turn.previousFilters ? { previousFilters: turn.previousFilters } : {}),
      }),
    }), deps);
    assert.equal(response.status, 200, turn.message);
    const body = await response.json() as (typeof bodies)[number];
    conversationId = body.conversationId;
    bodies.push(body);
  }
  return { calls, bodies, logs };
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

test('a reply that names a year, model, or price off the cards is rebuilt from those cards', async () => {
  const cards = [
    car({ id: 'c1', make: 'Toyota', model: 'Corolla', year: 2027, trim: 'LE', price: 23990, bodyType: 'Sedan' }),
    car({ id: 'c2', make: 'Toyota', model: 'Corolla', year: 2027, trim: 'LE', price: 24410, bodyType: 'Sedan' }),
    car({ id: 'e1', make: 'Hyundai', model: 'Elantra', year: 2026, trim: 'SEL', price: 22880, bodyType: 'Sedan' }),
  ];
  const invented = [
    'A 2021 Toyota Prius XLE at $20,999 and a 2017 Prius Two at $22,999.',
    'The $28,999 high is a Mitsubishi Outlander PHEV, and a Kia Sorento is in the list.',
  ].join(' ');
  const { bodies } = await conversation('ground-cards', [
    {
      message: 'cars under $30,000',
      vehicles: cards,
      numFound: 3,
      reply: invented,
    },
  ]);
  const reply = bodies[0]?.reply ?? '';
  assert.equal(/prius/i.test(reply), false);
  assert.equal(reply.includes('20,999'), false);
  assert.equal(reply.includes('22,999'), false);
  assert.equal(reply.includes('28,999'), false);
  assert.equal(reply.includes('2017'), false);
  assert.equal(reply.includes('2021'), false);
  assert.equal(/outlander/i.test(reply), false);
  assert.equal(/sorento/i.test(reply), false);
  assert.match(reply, /Corolla/);
  assert.match(reply, /Elantra/);
  assert.match(reply, /\$23,990/);
  assert.match(reply, /\$24,410/);
  assert.match(reply, /\$22,880/);
});

test('I like a named model replaces the carried car, including a bare model and a hybrid word', async () => {
  assert.match(namedVehicleFromMessage('I like the Soul')?.make ?? '', /kia/i);
  assert.equal(namedVehicleFromMessage('I like the Odyssey')?.model, 'Odyssey');
  assert.equal(namedVehicleFromMessage('I like the Accord Hybrid')?.model, 'Accord');
  assert.equal(namedVehicleFromMessage('I like the Accord Hybrid')?.make, 'Honda');
  assert.equal(namedVehicleFromMessage('the second one'), null);
  assert.equal(namedVehicleFromMessage('make it a hybrid'), null);

  const carriedPrius = deterministicParse('Toyota Prius');
  const hostile = async (message: string) => (
    /i like the/i.test(message) ? carriedPrius : deterministicParse(message)
  );
  const soul = await conversation('like-soul', [
    { message: 'Toyota Prius', vehicles: [car({ id: 'p', make: 'Toyota', model: 'Prius', price: 21000 })], numFound: 2 },
    { message: 'I like the Soul', vehicles: [car({ id: 's', make: 'Kia', model: 'Soul', price: 18000 })], numFound: 1 },
  ], { parse: hostile });
  assert.match(soul.calls[1]?.make ?? '', /kia/i);
  assert.equal(soul.calls[1]?.model, 'Soul');

  const odyssey = await conversation('like-odyssey', [
    { message: 'Honda CR-V', vehicles: [car({ id: 'crv', make: 'Honda', model: 'CR-V', price: 28000 })], numFound: 2 },
    { message: 'I like the Odyssey', vehicles: [car({ id: 'ody', make: 'Honda', model: 'Odyssey', price: 32000 })], numFound: 1 },
  ], { parse: async (message) => (/i like the/i.test(message) ? deterministicParse('Honda CR-V') : deterministicParse(message)) });
  assert.equal(odyssey.calls[1]?.make, 'Honda');
  assert.equal(odyssey.calls[1]?.model, 'Odyssey');

  const accord = await conversation('like-accord', [
    { message: 'Honda Civic', vehicles: [car({ id: 'civic', make: 'Honda', model: 'Civic', price: 24000 })], numFound: 2 },
    { message: 'I like the Accord Hybrid', vehicles: [car({ id: 'acc', make: 'Honda', model: 'Accord', price: 31000 })], numFound: 1 },
  ], { parse: async (message) => (/i like the/i.test(message) ? deterministicParse('Honda Civic') : deterministicParse(message)) });
  assert.equal(accord.calls[1]?.make, 'Honda');
  assert.equal(accord.calls[1]?.model, 'Accord');

  const held = await conversation('like-ordinal', [
    {
      message: 'used trucks',
      numFound: 4,
      vehicles: [
        car({ id: 'f', make: 'Ford', model: 'F-150', price: 39000, bodyType: 'Pickup' }),
        car({ id: 's', make: 'Chevrolet', model: 'Silverado', price: 41000, bodyType: 'Pickup' }),
      ],
    },
    { message: 'the second one', vehicles: [car({ id: 's2', make: 'Chevrolet', model: 'Silverado', price: 41000, bodyType: 'Pickup' })], numFound: 1 },
    { message: 'make it a hybrid', vehicles: [car({ id: 's3', make: 'Chevrolet', model: 'Silverado', price: 43000, bodyType: 'Pickup', fuelType: 'Unleaded' })], numFound: 1 },
  ]);
  assert.equal(held.calls[1]?.model, 'Silverado');
  assert.equal(held.calls[2]?.model, 'Silverado');
  assert.equal(held.calls[2]?.powertrainType, 'HEV');

  const union = await conversation('or-union', [
    { message: 'Toyota Prius', vehicles: [car({ id: 'p', make: 'Toyota', model: 'Prius', price: 21000 })], numFound: 1 },
    { message: 'or RAV4', vehicles: [car({ id: 'r', make: 'Toyota', model: 'RAV4', price: 28000 })], numFound: 2 },
  ]);
  assert.match(union.calls[1]?.model ?? '', /Prius/);
  assert.match(union.calls[1]?.model ?? '', /RAV4/);
});

test('a carried floor and ceiling stay on the search and out-of-range cards are dropped', async () => {
  const rav4 = await conversation('rav4-floor', [
    {
      message: 'Toyota RAV4 at least $24,796',
      numFound: 8,
      vehicles: [
        car({ id: 'low', make: 'Toyota', model: 'RAV4', price: 23655 }),
        car({ id: 'ok', make: 'Toyota', model: 'RAV4', price: 26000 }),
      ],
    },
  ]);
  assert.equal(rav4.calls[0]?.minPrice, 24796);
  assert.deepEqual(rav4.bodies[0]?.listings.map((listing) => listing.price), [26000]);

  const forester = await conversation('forester-floor', [
    {
      message: 'Subaru Forester at least $27,119',
      numFound: 4,
      vehicles: [
        car({ id: 'low', make: 'Subaru', model: 'Forester', price: 27023 }),
        car({ id: 'ok', make: 'Subaru', model: 'Forester', price: 29000 }),
      ],
    },
  ]);
  assert.equal(forester.calls[0]?.minPrice, 27119);
  assert.deepEqual(forester.bodies[0]?.listings.map((listing) => listing.price), [29000]);

  const ceiling = await conversation('ceiling', [
    {
      message: 'Toyota Camry under $24,171',
      numFound: 6,
      vehicles: [
        car({ id: 'over', make: 'Toyota', model: 'Camry', price: 24710, bodyType: 'Sedan' }),
        car({ id: 'ok', make: 'Toyota', model: 'Camry', price: 23000, bodyType: 'Sedan' }),
      ],
    },
  ]);
  assert.equal(ceiling.calls[0]?.maxPrice, 24171);
  assert.deepEqual(ceiling.bodies[0]?.listings.map((listing) => listing.price), [23000]);
  assert.equal(ceiling.bodies[0]?.reply.includes('24,710'), false);

  const carried = await conversation('carried-budget', [
    {
      message: 'Toyota RAV4 between $24,796 and $30,000',
      numFound: 5,
      vehicles: [car({ id: 'ok', make: 'Toyota', model: 'RAV4', price: 26000, exteriorColor: 'White', baseExteriorColor: 'White' })],
    },
    {
      message: 'in white',
      numFound: 5,
      vehicles: [
        car({ id: 'cheap', make: 'Toyota', model: 'RAV4', price: 23655, exteriorColor: 'White', baseExteriorColor: 'White' }),
        car({ id: 'ok', make: 'Toyota', model: 'RAV4', price: 26000, exteriorColor: 'White', baseExteriorColor: 'White' }),
      ],
    },
  ]);
  assert.equal(carried.calls[1]?.minPrice, 24796);
  assert.equal(carried.calls[1]?.maxPrice, 30000);
  assert.equal(carried.calls[1]?.model, 'RAV4');
  assert.deepEqual(carried.bodies[1]?.listings.map((listing) => listing.price), [26000]);
  assert.equal(carried.calls.length, 2);
});

test('a hybrid search says hybrid in the reply and leaves the trim alone', async () => {
  const { bodies } = await conversation('hybrid-speech', [
    {
      message: 'hybrid Toyota Prius',
      numFound: 12,
      vehicles: [car({ id: 'p', make: 'Toyota', model: 'Prius', trim: 'XLE', price: 24990, fuelType: 'Unleaded' })],
    },
  ]);
  assert.match(bodies[0]?.reply ?? '', /hybrid/i);
  const listing = bodies[0]?.listings[0] as { build: { trim?: string; powertrain_type?: string } } | undefined;
  assert.equal(listing?.build.trim, 'XLE');
  assert.equal(listing?.build.trim?.includes('Hybrid'), false);
});

test('an Ask that returns listings logs the same shopper on the MarketCheck search', async () => {
  const invented = 'Found 190 hybrid: Toyota Prius, Hyundai Elantra, Toyota Camry and Toyota Corolla. A 2021 Prius XLE at $20,999.';
  const { calls, bodies, logs } = await conversation('dustin-shopper', [
    {
      message: 'hybrid cars',
      numFound: 190,
      reply: invented,
      vehicles: [
        car({ id: 'c', make: 'Toyota', model: 'Corolla', year: 2027, trim: 'LE', price: 23990, bodyType: 'Sedan', fuelType: 'Unleaded' }),
        car({ id: 'e', make: 'Hyundai', model: 'Elantra', year: 2026, trim: 'SEL', price: 22880, bodyType: 'Sedan', fuelType: 'Unleaded' }),
      ],
    },
  ]);
  assert.equal(calls.length, 1);
  const parsed = logs.map((line) => JSON.parse(line) as { event?: string; user?: string; endpoint?: string; marketcheck?: string; listings?: number });
  const askLog = parsed.find((entry) => entry.event === 'consumer_ask');
  const searchLog = parsed.find((entry) => entry.event === 'ask_marketcheck_search');
  assert.equal(askLog?.marketcheck, 'search_active_cars');
  assert.equal(askLog?.listings, 2);
  assert.equal(searchLog?.endpoint, 'search_active_cars');
  assert.equal(searchLog?.user, askLog?.user);
  assert.match(searchLog?.user ?? '', /^[0-9a-f]{12}$/);
  const reply = bodies[0]?.reply ?? '';
  assert.equal(/prius/i.test(reply), false);
  assert.equal(/camry/i.test(reply), false);
  assert.match(reply, /Corolla/);
  assert.match(reply, /Elantra/);
  assert.match(reply, /hybrid/i);
});

function displayedPriusParse() {
  const parsed = deterministicParse('2021 Toyota Prius XLE');
  parsed.filters.powertrainType = 'HEV';
  parsed.filters.maxPrice = 25000;
  parsed.filters.minPrice = 0;
  for (const field of ['trim', 'year', 'powertrainType', 'maxPrice', 'minPrice'] as const) {
    if (parsed.filters[field] != null && !parsed.explicitFields.includes(field)) parsed.explicitFields.push(field);
  }
  return parsed;
}

test('a named car wins over the cached first card on the app request shape', async () => {
  const prius = car({
    id: 'prius',
    make: 'Toyota',
    model: 'Prius',
    year: 2021,
    trim: 'XLE',
    price: 20999,
    bodyType: 'Hatchback',
  });
  const civic = car({
    id: 'civic',
    make: 'Honda',
    model: 'Civic',
    year: 2025,
    trim: 'Sport',
    price: 24500,
    bodyType: 'Sedan',
  });
  const parse = async (message: string) => (
    /soul|odyssey/i.test(message) ? displayedPriusParse() : deterministicParse(message)
  );
  const phrases = [
    'I like the Soul',
    'I like that or the Soul',
    'I like the first one, the Soul',
    "I'd like the Soul",
    'I really like the Soul',
  ];
  for (const message of phrases) {
    const turn = await conversation(`like-${message}`, [
      {
        message: 'commute 60 miles a day and want great gas mileage under $25k',
        numFound: 20,
        vehicles: [prius, car({ id: 'corolla', make: 'Toyota', model: 'Corolla', year: 2022, trim: 'LE', price: 22000, bodyType: 'Sedan' })],
      },
      { message, numFound: 1, vehicles: [car({ id: 'soul', make: 'Kia', model: 'Soul', year: 2020, trim: 'LX', price: 16000, bodyType: 'Hatchback' })] },
    ], { parse });
    const search = turn.calls[1];
    assert.match(search?.make ?? '', /kia/i, message);
    assert.equal(search?.model, 'Soul', message);
    assert.equal(search?.trim, undefined, message);
    assert.equal(search?.year, undefined, message);
    assert.equal(search?.minYear, undefined, message);
    assert.equal(search?.maxYear, undefined, message);
    assert.equal(search?.powertrainType, 'HEV', message);
    assert.equal(search?.maxPrice, 25000, message);
    assert.equal(turn.calls.length, 2, message);
  }

  const odyssey = await conversation('like-odyssey-card', [
    {
      message: 'safe first car for my 16 year old',
      numFound: 20,
      vehicles: [civic],
    },
    {
      message: 'I like the first one, the Odyssey',
      numFound: 1,
      vehicles: [car({ id: 'ody', make: 'Honda', model: 'Odyssey', price: 32000 })],
    },
  ], { parse });
  assert.equal(odyssey.calls[1]?.make, 'Honda');
  assert.equal(odyssey.calls[1]?.model, 'Odyssey');
  assert.equal(odyssey.calls[1]?.trim, undefined);
  assert.equal(odyssey.calls[1]?.minYear, undefined);
  assert.equal(odyssey.calls[1]?.maxYear, undefined);
  assert.equal(odyssey.calls.length, 2);

  const echoed = await conversation('like-echoed-card', [
    {
      message: 'commute 60 miles a day and want great gas mileage under $25k',
      numFound: 20,
      vehicles: [prius],
    },
    {
      message: "I'd like the Odyssey",
      previousFilters: {
        make: 'Toyota',
        model: 'Prius',
        trim: 'XLE',
        minYear: 2021,
        maxYear: 2021,
        maxPrice: 25000,
        powertrainType: 'HEV',
      },
      numFound: 1,
      vehicles: [car({ id: 'ody', make: 'Honda', model: 'Odyssey', price: 32000 })],
    },
  ], { parse });
  assert.equal(echoed.calls[1]?.model, 'Odyssey');
  assert.equal(echoed.calls[1]?.trim, undefined);
  assert.equal(echoed.calls[1]?.minYear, undefined);
  assert.equal(echoed.calls.length, 2);
});

test('budget ends are the shopper budget and card ranges come from the cards', async () => {
  const pair = await conversation('budget-pair', [{
    message: 'Toyota RAV4 between $24,796 and $36,120',
    numFound: 4,
    vehicles: [
      car({ id: 'low', make: 'Toyota', model: 'RAV4', price: 26000 }),
      car({ id: 'high', make: 'Toyota', model: 'RAV4', price: 30000 }),
    ],
    reply: 'Prices range from $24,796 to $36,120.',
  }]);
  const pairReply = pair.bodies[0]?.reply ?? '';
  assert.match(pairReply, /within your \$24,796–\$36,120 budget/i);
  assert.match(pairReply, /Prices on these run from \$26,000 to \$30,000/);
  assert.equal(/range from \$24,796 to \$36,120/i.test(pairReply), false);
  assert.equal(pair.calls.length, 1);

  const kept = await conversation('budget-kept', [{
    message: 'Toyota RAV4 between $22,932 and $41,667',
    numFound: 2,
    vehicles: [
      car({ id: 'a', make: 'Toyota', model: 'RAV4', price: 26000 }),
      car({ id: 'b', make: 'Toyota', model: 'RAV4', price: 30000 }),
    ],
    reply: 'Found 2 Toyota RAV4s within your $22,932–$41,667 budget. A 2024 Toyota RAV4 SE at $26,000.',
  }]);
  const keptReply = kept.bodies[0]?.reply ?? '';
  assert.match(keptReply, /within your \$22,932–\$41,667 budget/);
  assert.match(keptReply, /\$26,000/);
  assert.equal(/from \$22,932/i.test(keptReply), false);

  const floor = await conversation('budget-floor', [{
    message: 'Subaru Forester at least $27,119',
    numFound: 2,
    vehicles: [car({ id: 'f', make: 'Subaru', model: 'Forester', price: 29000 })],
    reply: 'Prices start at $27,119.',
  }]);
  const floorReply = floor.bodies[0]?.reply ?? '';
  assert.match(floorReply, /within your budget of \$27,119 or more/i);
  assert.match(floorReply, /\$29,000/);
  assert.equal(/from \$27,119/i.test(floorReply), false);

  const low = await conversation('budget-19828', [{
    message: 'Honda Civic at least $19,828',
    numFound: 2,
    vehicles: [
      car({ id: 'c1', make: 'Honda', model: 'Civic', price: 21000, bodyType: 'Sedan' }),
      car({ id: 'c2', make: 'Honda', model: 'Civic', price: 23000, bodyType: 'Sedan' }),
    ],
    reply: 'The range is $19,828 to $23,000.',
  }]);
  const lowReply = low.bodies[0]?.reply ?? '';
  assert.match(lowReply, /within your budget of \$19,828 or more/i);
  assert.match(lowReply, /Prices on these run from \$21,000 to \$23,000/);
  assert.equal(/\$19,828 to \$23,000/.test(lowReply), false);
});
