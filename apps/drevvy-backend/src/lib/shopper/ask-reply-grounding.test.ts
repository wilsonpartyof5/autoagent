/**
 * Ask reply text may only state prices, mileages, and counts that are on the
 * listings returned in the same response. numFound is allowed only when the
 * listing filter trusted it.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import type { LiveVehicle } from '@/lib/marketcheck/mcp-adapter';
import { MemoryRateLimitStore } from '@/lib/public-discover/rate-limit';

import { handleConsumerAsk, type AskHandlerDeps } from './ask';

const LAT = 35.01;
const LNG = -80.95;

function outback(patch: Partial<LiveVehicle> & Pick<LiveVehicle, 'id' | 'price'>): LiveVehicle {
  return {
    vin: '4S4BSANC5L3000001',
    year: 2018,
    make: 'Subaru',
    model: 'Outback',
    trim: 'Premium',
    condition: 'used',
    miles: 41200,
    drivetrain: 'AWD',
    bodyType: 'SUV',
    primaryPhotoUrl: 'https://cdn.example.com/outback.jpg',
    photoUrls: ['https://cdn.example.com/outback.jpg'],
    location: {
      latitude: LAT,
      longitude: LNG,
      dealerName: 'Secret Motors',
      dealerCity: 'Fort Mill',
      dealerState: 'SC',
    },
    ...patch,
  };
}

const RAW_OUTBACKS: LiveVehicle[] = [
  outback({ id: 'keep-low', price: 22450, year: 2018, trim: 'Premium', miles: 41200, vin: '4S4BSANC5L3000001' }),
  outback({ id: 'fwd', price: 19995, year: 2019, trim: 'Base', miles: 55000, drivetrain: 'FWD', vin: '4S4BSANC5L3000002' }),
  outback({ id: 'keep-mid', price: 24100, year: 2021, trim: 'Limited', miles: 30000, vin: '4S4BSANC5L3000003' }),
  outback({ id: 'raise', price: 27500, year: 2020, trim: 'Touring', miles: 22000, vin: '4S4BSANC5L3000004' }),
  outback({ id: 'over', price: 36900, year: 2022, trim: 'Wilderness', miles: 8000, vin: '4S4BSANC5L3000005' }),
  outback({ id: 'no-vin', price: 23111, year: 2017, trim: 'Premium', miles: 10000, vin: undefined }),
  outback({
    id: 'far',
    price: 21000,
    year: 2016,
    trim: 'Onyx',
    miles: 60000,
    vin: '4S4BSANC5L3000007',
    location: { latitude: 41.2, longitude: -80.95, dealerName: 'Secret Motors' },
  }),
];

const HALLUCINATED = [
  'Found 90,000 Outbacks.',
  'A 2019 one at $19,995 with 55,000 miles,',
  'a 2020 Touring at $27,500 with 22,000 miles,',
  'plus $36,900, $23,111, and $21,000,',
  'and one with 99,999 miles.',
].join(' ');

function dollarAmounts(text: string): number[] {
  const amounts: number[] = [];
  for (const match of text.matchAll(/\$\s*(\d[\d,]*(?:\.\d+)?)\s*([kK])?/g)) {
    const value = Number((match[1] ?? '').replace(/,/g, ''));
    amounts.push(Math.round(match[2] ? value * 1000 : value));
  }
  return amounts;
}

function odometerAmounts(text: string): number[] {
  const withoutRadius = text.replace(/\bwithin\s+\d[\d,]*(?:\.\d+)?\s*[kK]?\s*miles?\b/gi, ' ');
  const amounts: number[] = [];
  for (const match of withoutRadius.matchAll(/(\d[\d,]*(?:\.\d+)?)\s*([kK])?\s*(?:miles|mile|mi)\b/gi)) {
    const value = Number((match[1] ?? '').replace(/,/g, ''));
    amounts.push(Math.round(match[2] ? value * 1000 : value));
  }
  return amounts;
}

function assertGroundedFacts(
  reply: string,
  listings: Array<{ price: number; miles?: number }>,
) {
  const prices = new Set(listings.map((listing) => listing.price).filter((price) => price > 0));
  const miles = new Set(
    listings
      .map((listing) => listing.miles)
      .filter((value): value is number => typeof value === 'number'),
  );
  const withoutBudget = reply.replace(/\bwithin your\b(?:(?![.?!]).){0,80}\bbudget\b(?:\s+of\b(?:(?![.?!]).){0,40})?/gi, ' ');
  for (const amount of dollarAmounts(withoutBudget)) {
    assert.equal(prices.has(amount), true, `$${amount} is not a returned listing price in: ${reply}`);
  }
  for (const amount of odometerAmounts(reply)) {
    assert.equal(miles.has(amount), true, `${amount} miles is not a returned listing in: ${reply}`);
  }
}

function depsFor(
  userId: string,
  vehicles: LiveVehicle[],
  reply?: (context: string) => Promise<string>,
  numFound = 90000,
): { deps: AskHandlerDeps; searches: number; contexts: string[] } {
  const state = { searches: 0, contexts: [] as string[] };
  const deps: AskHandlerDeps = {
    requireAuth: async () => ({ userId }),
    dealerLookup: async () => false,
    store: new MemoryRateLimitStore(),
    env: {
      NODE_ENV: 'test',
      SUPABASE_JWT_SECRET: 'test-signing-secret-value',
      DREVVY_IP_HASH_PEPPER: 'pepper',
    },
    nowMs: 1_700_000_000_000,
    uuid: () => 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    geocode: async (text: string) => ({ raw: text, lat: LAT, lng: LNG, source: 'geocode' }),
    resolveCanonical: async (filters) => ({ canonicalFilters: filters }),
    search: async () => {
      state.searches += 1;
      return { vehicles, numFound };
    },
    reply: reply
      ? async (context: string) => {
        state.contexts.push(context);
        return reply(context);
      }
      : undefined,
    log: () => undefined,
    origin: 'https://api.drevvy.com',
  };
  return {
    deps,
    get searches() { return state.searches; },
    contexts: state.contexts,
  };
}

function ask(message: string, conversationId?: string): Request {
  return new Request('https://api.drevvy.com/api/consumer/ask', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer shopper-jwt',
      'x-vercel-forwarded-for': '203.0.113.40',
      'x-forwarded-for': '203.0.113.40',
    },
    body: JSON.stringify({
      message,
      lat: LAT,
      lng: LNG,
      ...(conversationId ? { conversationId } : {}),
    }),
  });
}

type AskBody = {
  reply: string;
  total: number;
  filters: Record<string, string | number>;
  listings: Array<{ price: number; miles?: number; build: { year: number; trim?: string; model: string } }>;
  conversationId: string;
};

test('an Outback budget raise does not quote prices the filter removed', async () => {
  const box = depsFor('aa000000-0000-4000-8000-000000000001', RAW_OUTBACKS, async () => HALLUCINATED);
  const first = await handleConsumerAsk(ask('Subaru Outback AWD under $25,000'), box.deps);
  assert.equal(first.status, 200);
  const under25 = await first.json() as AskBody;
  assert.equal(under25.filters.make, 'Subaru');
  assert.equal(under25.filters.model, 'Outback');
  assert.equal(under25.filters.drivetrain, 'AWD');
  assert.equal(under25.filters.maxPrice, 25000);
  assert.deepEqual(under25.listings.map((listing) => listing.price), [22450, 24100]);
  assertGroundedFacts(under25.reply, under25.listings);
  assert.match(under25.reply, /\$22,450/);
  assert.match(under25.reply, /\$24,100/);
  assert.equal(under25.reply.includes('19,995'), false);
  assert.equal(under25.reply.includes('27,500'), false);
  assert.equal(under25.reply.includes('36,900'), false);
  assert.equal(under25.reply.includes('23,111'), false);
  assert.equal(under25.reply.includes('21,000'), false);
  assert.equal(under25.reply.includes('90,000'), false);
  assert.equal(under25.reply.includes('90000'), false);
  assert.equal(under25.reply.includes('99,999'), false);
  assert.equal(under25.reply.includes('Touring'), false);
  assert.equal(under25.reply.includes('Wilderness'), false);
  assert.equal(under25.reply.includes('Secret Motors'), false);
  assert.match(under25.reply, /Found 2\b/);
  const context25 = box.contexts[0] ?? '';
  assert.equal(context25.includes('Filters'), false);
  assert.equal(context25.includes('maxPrice'), false);
  assert.equal(context25.includes('25000'), false);
  assert.equal(context25.includes('27,500'), false);
  assert.equal(context25.includes('19,995'), false);
  assert.equal(context25.includes('23,111'), false);
  assert.equal(context25.includes('90,000'), false);
  assert.match(context25, /\$22,450/);
  assert.match(context25, /\$24,100/);
  assert.match(context25, /Matches: 2/);

  const second = await handleConsumerAsk(ask('under $35,000', under25.conversationId), box.deps);
  assert.equal(second.status, 200);
  const under35 = await second.json() as AskBody;
  assert.equal(under35.filters.make, 'Subaru');
  assert.equal(under35.filters.model, 'Outback');
  assert.equal(under35.filters.drivetrain, 'AWD');
  assert.equal(under35.filters.maxPrice, 35000);
  assert.deepEqual(under35.listings.map((listing) => listing.price), [22450, 24100, 27500]);
  assertGroundedFacts(under35.reply, under35.listings);
  assert.equal(under35.reply.includes('19,995'), false);
  assert.equal(under35.reply.includes('36,900'), false);
  assert.equal(under35.reply.includes('23,111'), false);
  assert.equal(under35.reply.includes('21,000'), false);
  assert.equal(under35.reply.includes('90,000'), false);
  assert.equal(under35.reply.includes('99,999'), false);
  assert.match(under35.reply, /Found 3\b/);
  const context35 = box.contexts[1] ?? '';
  assert.equal(context35.includes('Filters'), false);
  assert.equal(context35.includes('35000'), false);
  assert.equal(context35.includes('36,900'), false);
  assert.equal(context35.includes('23,111'), false);
  assert.match(context35, /\$27,500/);
  assert.match(context35, /Matches: 3/);
  assert.equal(box.searches, 2);
  assert.equal(box.contexts.length, 2);
});

test('a reply that only cites returned prices and the trusted total is kept', async () => {
  const matching = RAW_OUTBACKS.filter((vehicle) => (
    vehicle.drivetrain === 'AWD'
    && vehicle.price <= 35000
    && vehicle.price >= 22000
    && vehicle.vin
    && vehicle.location.latitude === LAT
  ));
  const grounded = 'Found 40 Subaru Outbacks, including a 2020 Subaru Outback Touring at $27,500 with 22,000 miles.';
  const box = depsFor(
    'aa000000-0000-4000-8000-000000000002',
    matching,
    async () => grounded,
    40,
  );
  const response = await handleConsumerAsk(ask('Subaru Outback AWD under $35,000'), box.deps);
  assert.equal(response.status, 200);
  const body = await response.json() as AskBody;
  assert.deepEqual(body.listings.map((listing) => listing.price).sort((a, b) => a - b), [22450, 24100, 27500]);
  assert.equal(body.reply, grounded);
  assert.equal(body.total, 40);
  assertGroundedFacts(body.reply, body.listings);
  assert.equal(box.contexts.length, 1);
  assert.equal(box.searches, 1);
  assert.match(box.contexts[0] ?? '', /Matches: 40/);
  assert.equal((box.contexts[0] ?? '').includes('19,995'), false);
});

test('a price the model invents is replaced by the returned listings', async () => {
  const kept = RAW_OUTBACKS.filter((vehicle) => vehicle.id === 'keep-low' || vehicle.id === 'keep-mid');
  const box = depsFor(
    'aa000000-0000-4000-8000-000000000003',
    kept,
    async () => 'The standout is a 2018 Subaru Outback Premium at $12,345 with 41,200 miles.',
    2,
  );
  const response = await handleConsumerAsk(ask('Subaru Outback AWD under $25,000'), box.deps);
  const body = await response.json() as AskBody;
  assert.equal(response.status, 200);
  assert.equal(body.reply.includes('12,345'), false);
  assert.match(body.reply, /\$22,450/);
  assert.match(body.reply, /\$24,100/);
  assertGroundedFacts(body.reply, body.listings);
  assert.equal(box.contexts.length, 1);
  assert.equal(box.searches, 1);
});

test('an empty filtered list says there are no matching cars and does not ask the model', async () => {
  const rejected = [
    outback({ id: 'fwd-cheap', price: 19995, drivetrain: 'FWD', trim: 'Base', year: 2019, miles: 55000 }),
    outback({ id: 'awd-over', price: 42000, drivetrain: 'AWD', trim: 'Wilderness', year: 2023, miles: 5000 }),
  ];
  let replies = 0;
  const box = depsFor('aa000000-0000-4000-8000-000000000004', rejected, async () => {
    replies += 1;
    return 'A 2019 Subaru Outback at $19,995 and a 2023 Wilderness at $42,000.';
  });
  const response = await handleConsumerAsk(ask('Subaru Outback AWD under $25,000'), box.deps);
  const body = await response.json() as AskBody;
  assert.equal(response.status, 200);
  assert.equal(body.listings.length, 0);
  assert.equal(body.total, 0);
  assert.match(body.reply, /No matching cars/);
  assert.equal(/\$\s*\d/.test(body.reply), false);
  assert.equal(body.reply.includes('19,995'), false);
  assert.equal(body.reply.includes('42,000'), false);
  assert.equal(body.reply.includes('Wilderness'), false);
  assert.equal(body.reply.includes('Found'), false);
  assert.equal(replies, 0);
  assert.equal(box.contexts.length, 0);
  assert.equal(box.searches, 1);
  assertGroundedFacts(body.reply, body.listings);
});
