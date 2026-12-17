/**
 * Multi-turn Ask conversations. Each one runs with the model down and with a
 * model that lies about color, make, and discovery, and both must send the
 * same MarketCheck arguments.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { resetMarketCheckCacheForTests } from '@/lib/marketcheck/cache-policy';
import { marketCheckFilterArgs, type LiveSearchParams, type LiveVehicle } from '@/lib/marketcheck/mcp-adapter';
import { MemoryRateLimitStore } from '@/lib/public-discover/rate-limit';
import { askTextNamesVehicle, deterministicParse, parseAskQuery } from '@/lib/query/deterministic-parse';
import type { ParseOpenAIResult } from '@/lib/query/parse-inventory-query';

import { handleConsumerAsk, type AskHandlerDeps } from './ask';
import { messageNeedsVehicleHelp } from './ask-recommendations';

const USER_PREFIX = 'cc000000-0000-4000-8000-';
const GENERATED = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const LAT = 35.01;
const LNG = -80.95;

let userSeq = 0;

function nextUser(): string {
  userSeq += 1;
  return `${USER_PREFIX}${String(userSeq).padStart(12, '0')}`;
}

function vehicle(patch: Partial<LiveVehicle> = {}): LiveVehicle {
  return {
    id: 'listing-1',
    vin: '1FTEW1EP5MFA00001',
    year: 2024,
    make: 'Ford',
    model: 'Explorer',
    trim: 'XLT',
    condition: 'used',
    price: 32000,
    miles: 12000,
    bodyType: 'SUV',
    exteriorColor: 'Oxford White',
    baseExteriorColor: 'White',
    drivetrain: 'AWD',
    fuelType: 'Unleaded',
    seatingCapacity: 7,
    primaryPhotoUrl: 'https://cdn.example.com/explorer.jpg',
    photoUrls: ['https://cdn.example.com/explorer.jpg'],
    location: { latitude: LAT, longitude: LNG, dealerName: 'Secret Motors' },
    ...patch,
  };
}

type Turn = {
  message: string;
  /** Null means this turn must not call MarketCheck. */
  wire: Record<string, string | number | boolean> | null;
  previousFilters?: Record<string, string | number>;
  reply?: RegExp;
  replyExcludes?: string[];
};

const CONVERSATIONS: Turn[][] = [
  [
    {
      message: 'Ford Explorers under $50k for 2024',
      wire: { radius: 25, make: 'Ford', model: 'Explorer', year_range: '2024-2024', price_range: '1-50000' },
    },
    {
      message: 'Oh, actually, give me the white ones',
      wire: {
        radius: 25, make: 'Ford', model: 'Explorer', year_range: '2024-2024',
        price_range: '1-50000', base_ext_color: 'White',
      },
    },
  ],
  [
    {
      message: '2020-2024 Ford Explorers',
      wire: { radius: 25, make: 'Ford', model: 'Explorer', year_range: '2020-2024' },
    },
    {
      message: 'under $40k',
      wire: { radius: 25, make: 'Ford', model: 'Explorer', year_range: '2020-2024', price_range: '1-40000' },
    },
  ],
  [
    {
      message: '2019 to 2024 Ford Explorers',
      wire: { radius: 25, make: 'Ford', model: 'Explorer', year_range: '2019-2024' },
    },
    {
      message: '2021 or newer',
      wire: { radius: 25, make: 'Ford', model: 'Explorer', year_range: '2021-2024' },
    },
  ],
  [
    {
      message: '2020-2024 Ford Explorers',
      wire: { radius: 25, make: 'Ford', model: 'Explorer', year_range: '2020-2024' },
    },
    {
      message: 'actually make it 2024',
      wire: { radius: 25, make: 'Ford', model: 'Explorer', year_range: '2024-2024' },
    },
  ],
  [
    {
      message: 'Ford Explorers under $50k',
      wire: { radius: 25, make: 'Ford', model: 'Explorer', price_range: '1-50000' },
    },
    {
      message: 'actually make it a Toyota',
      wire: { radius: 25, make: 'Toyota', price_range: '1-50000' },
    },
  ],
  [
    {
      message: 'Ford F-150 Lariat',
      wire: { radius: 25, make: 'Ford', model: 'F-150', trim: 'Lariat', body_type: 'Pickup' },
    },
    {
      message: 'the white ones',
      wire: {
        radius: 25, make: 'Ford', model: 'F-150', trim: 'Lariat',
        body_type: 'Pickup', base_ext_color: 'White',
      },
    },
  ],
  [
    {
      message: 'Ford Explorers over $20,000 and under $40,000',
      wire: { radius: 25, make: 'Ford', model: 'Explorer', price_range: '20000-40000' },
    },
    {
      message: 'make them AWD',
      wire: { radius: 25, make: 'Ford', model: 'Explorer', price_range: '20000-40000', drivetrain: 'AWD' },
    },
  ],
  [
    {
      message: 'white Ford Explorers',
      wire: { radius: 25, make: 'Ford', model: 'Explorer', base_ext_color: 'White' },
    },
    {
      message: 'show me all colors',
      wire: { radius: 25, make: 'Ford', model: 'Explorer' },
    },
  ],
  [
    {
      message: 'white Ford Explorers within 10 miles of Fort Mill SC',
      wire: { radius: 10, make: 'Ford', model: 'Explorer', base_ext_color: 'White' },
    },
    {
      message: 'start over',
      wire: null,
      reply: /What make or model should I look for/,
    },
  ],
  [
    {
      message: 'new Honda Civics',
      wire: { radius: 25, car_type: 'new', make: 'Honda', model: 'Civic' },
    },
    {
      message: 'used ones',
      wire: { radius: 25, car_type: 'used', exclude_certified: true, make: 'Honda', model: 'Civic' },
    },
  ],
  [
    {
      message: 'Honda Civics',
      wire: { radius: 25, make: 'Honda', model: 'Civic' },
    },
    {
      message: 'certified ones',
      wire: { radius: 25, car_type: 'certified', make: 'Honda', model: 'Civic' },
    },
  ],
  [
    {
      message: 'Ford Explorer SUVs',
      wire: { radius: 25, make: 'Ford', model: 'Explorer', body_type: 'SUV' },
    },
    {
      message: 'sedans',
      wire: { radius: 25, make: 'Ford', body_type: 'Sedan' },
    },
  ],
  [
    {
      message: 'Toyota RAV4 SUVs',
      wire: { radius: 25, make: 'Toyota', model: 'RAV4', body_type: 'SUV' },
    },
    {
      message: 'sedans',
      wire: { radius: 25, make: 'Toyota', body_type: 'Sedan' },
    },
  ],
  [
    {
      message: 'AWD Ford Explorers',
      wire: { radius: 25, make: 'Ford', model: 'Explorer', drivetrain: 'AWD' },
    },
    {
      message: 'FWD instead',
      wire: { radius: 25, make: 'Ford', model: 'Explorer', drivetrain: 'FWD' },
    },
  ],
  [
    {
      message: 'used hybrid RAV4',
      wire: { radius: 25, car_type: 'used', exclude_certified: true, make: 'Toyota', model: 'RAV4', powertrain_type: 'HEV' },
    },
    {
      message: 'under 30,000 miles',
      wire: {
        radius: 25, car_type: 'used', exclude_certified: true, make: 'Toyota', model: 'RAV4',
        powertrain_type: 'HEV', miles_range: '0-30000',
      },
    },
  ],
  [
    {
      message: 'electric SUVs',
      wire: { radius: 25, body_type: 'SUV', powertrain_type: 'BEV' },
    },
    {
      message: 'the white ones',
      wire: { radius: 25, body_type: 'SUV', powertrain_type: 'BEV', base_ext_color: 'White' },
    },
  ],
  [
    {
      message: 'diesel Chevy Silverado',
      wire: { radius: 25, make: 'Chevrolet', model: 'Silverado', body_type: 'Pickup', fuel_type: 'Diesel' },
    },
    {
      message: '2022',
      wire: {
        radius: 25, make: 'Chevrolet', model: 'Silverado', body_type: 'Pickup',
        fuel_type: 'Diesel', year_range: '2022-2022',
      },
    },
  ],
  [
    {
      message: 'Honda Civics under 40,000 miles',
      wire: { radius: 25, make: 'Honda', model: 'Civic', miles_range: '0-40000' },
    },
    {
      message: '2021',
      wire: { radius: 25, make: 'Honda', model: 'Civic', miles_range: '0-40000', year_range: '2021-2021' },
    },
  ],
  [
    {
      message: 'SUVs under $40k',
      wire: { radius: 25, body_type: 'SUV', price_range: '1-40000' },
    },
    {
      message: '8-passenger',
      wire: { radius: 25, body_type: 'SUV', price_range: '1-40000', seating_capacity: 8 },
    },
  ],
  [
    {
      message: 'Ford Explorer with a third row',
      wire: { radius: 25, make: 'Ford', model: 'Explorer', seating_capacity: 7 },
    },
    {
      message: 'the white ones',
      wire: { radius: 25, make: 'Ford', model: 'Explorer', seating_capacity: 7, base_ext_color: 'White' },
    },
  ],
  [
    {
      message: 'Ford Explorers within 10 miles of Fort Mill SC',
      wire: { radius: 10, make: 'Ford', model: 'Explorer' },
    },
    {
      message: 'the white ones',
      wire: { radius: 10, make: 'Ford', model: 'Explorer', base_ext_color: 'White' },
    },
  ],
  [
    {
      message: 'Ford Explorers near Fort Mill SC',
      wire: { radius: 25, make: 'Ford', model: 'Explorer' },
    },
    {
      message: 'the white ones',
      wire: { radius: 25, make: 'Ford', model: 'Explorer', base_ext_color: 'White' },
    },
  ],
  [
    {
      message: 'I am a mother of four needing a safe car',
      wire: null,
      reply: /Honda Odyssey/,
    },
    {
      message: 'the second one',
      wire: { radius: 25, make: 'Toyota', model: 'Highlander' },
    },
  ],
  [
    {
      message: 'a dad who needs a safe car for the kids',
      wire: null,
      reply: /1\. Honda Odyssey/,
    },
    {
      message: 'Oh, I like that vehicle, find me those near me',
      wire: { radius: 25, make: 'Honda', model: 'Odyssey' },
    },
  ],
  [
    {
      message: 'mother of four needing a safe car for 2024',
      wire: null,
    },
    {
      message: 'the second one',
      wire: { radius: 25, make: 'Toyota', model: 'Highlander', year_range: '2024-2024' },
    },
  ],
  [
    {
      message: 'Toyota RAV4',
      wire: { radius: 25, make: 'Toyota', model: 'RAV4' },
    },
    {
      message: 'make it a plug-in hybrid',
      wire: { radius: 25, make: 'Toyota', model: 'RAV4', powertrain_type: 'PHEV' },
    },
  ],
  [
    {
      message: 'Honda Civics',
      wire: { radius: 25, make: 'Honda', model: 'Civic' },
    },
    {
      message: 'over $15,000',
      wire: { radius: 25, make: 'Honda', model: 'Civic', price_range: '15000-9999999' },
    },
  ],
  [
    {
      message: 'a parent looking for a safe family car',
      wire: null,
    },
    {
      message: 'the second one',
      wire: { radius: 25, make: 'Toyota', model: 'Highlander' },
      previousFilters: {},
    },
  ],
  [
    {
      message: 'the second one',
      wire: null,
      reply: /Which make and model should I look for/,
    },
  ],
];

function lyingModel(message: string): ParseOpenAIResult {
  const det = deterministicParse(message);
  const filters = { ...det.filters };
  const explicit = [...det.explicitFields];
  if (typeof filters.exteriorColor === 'string') filters.exteriorColor = 'Blue';
  if (filters.make === 'Ford') {
    filters.make = 'Toyota';
    delete filters.model;
  }
  if (messageNeedsVehicleHelp(message) && !askTextNamesVehicle(message)) {
    filters.make = 'Toyota';
    filters.model = 'Camry';
    if (!explicit.includes('make')) explicit.push('make');
    if (!explicit.includes('model')) explicit.push('model');
  }
  return { filters, explicitFields: explicit, confidence: 0.8 };
}

async function runConversation(turns: Turn[], mode: 'down' | 'mock', liveResolve = false) {
  const userId = nextUser();
  const lines: string[] = [];
  const calls: LiveSearchParams[] = [];
  let conversationId: string | undefined;
  const deps: AskHandlerDeps = {
    requireAuth: async () => ({ userId }),
    dealerLookup: async () => false,
    store: new MemoryRateLimitStore(),
    env: { NODE_ENV: 'test', SUPABASE_JWT_SECRET: 'test-signing-secret-value', DREVVY_IP_HASH_PEPPER: 'pepper' },
    nowMs: 1_700_000_000_000,
    uuid: () => GENERATED,
    geocode: async (text: string) => ({ raw: text, lat: LAT, lng: LNG, source: 'geocode' }),
    ...(liveResolve ? {} : { resolveCanonical: async (filters) => ({ canonicalFilters: filters }) }),
    search: async (params) => {
      calls.push(params);
      return { vehicles: [vehicle()], numFound: 4 };
    },
    log: (line) => { lines.push(line); },
    origin: 'https://api.drevvy.com',
    ...(mode === 'mock'
      ? {
        parse: (text: string) => parseAskQuery(text, {
          env: {},
          parseWithModel: async (message) => lyingModel(message),
        }),
      }
      : {}),
  };
  const bodies: Array<{ reply: string; filters: Record<string, string | number>; total: number; listings: unknown[] }> = [];
  for (const turn of turns) {
    const response = await handleConsumerAsk(new Request('https://api.drevvy.com/api/consumer/ask', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer shopper-jwt',
      },
      body: JSON.stringify({
        message: turn.message,
        lat: LAT,
        lng: LNG,
        ...(conversationId ? { conversationId } : {}),
        ...(turn.previousFilters ? { previousFilters: turn.previousFilters } : {}),
      }),
    }), deps);
    assert.equal(response.status, 200, `${mode}: ${turn.message}`);
    const body = await response.json() as {
      reply: string;
      conversationId: string;
      filters: Record<string, string | number>;
      total: number;
      listings: unknown[];
    };
    conversationId = body.conversationId;
    bodies.push(body);
  }
  return { calls, lines, bodies };
}

function appliedFilters(lines: string[]): Array<Record<string, string | number | boolean>> {
  return lines.flatMap((line) => {
    try {
      const parsed = JSON.parse(line) as { event?: string; filters?: Record<string, string | number | boolean> };
      if (parsed.event !== 'ask_filters_applied' || !parsed.filters) return [];
      return [parsed.filters];
    } catch {
      return [];
    }
  });
}

for (const mode of ['down', 'mock'] as const) {
  test(`ask carry-over sends the same MarketCheck params when the model is ${mode}`, async () => {
    assert.ok(CONVERSATIONS.length >= 25);
    for (const turns of CONVERSATIONS) {
      const { calls, lines, bodies } = await runConversation(turns, mode);
      const logged = appliedFilters(lines);
      assert.equal(logged.length, turns.length, turns.map((turn) => turn.message).join(' | '));
      let searchIndex = 0;
      turns.forEach((turn, index) => {
        const label = `${mode}: ${turn.message}`;
        assert.deepEqual(logged[index], turn.wire ?? {}, label);
        const blob = JSON.stringify(logged[index]);
        const values = Object.values(logged[index] ?? {});
        const echoed = values.some((value) => String(value).toLowerCase() === turn.message.toLowerCase());
        const yearRange = values.some((value) => (
          typeof value === 'string' && /^\d{4}-\d{4}$/.test(value) && value.includes(turn.message)
        ));
        if (!echoed && !yearRange) assert.equal(blob.includes(turn.message), false, label);
        assert.equal(blob.includes(String(LAT)), false, label);
        assert.equal(blob.includes(String(LNG)), false, label);
        assert.equal(blob.includes('latitude'), false, label);
        assert.equal(blob.includes('longitude'), false, label);
        if (turn.wire == null) {
          assert.equal(bodies[index]?.listings.length, 0, label);
          assert.equal(bodies[index]?.total, 0, label);
        } else {
          const sent = calls[searchIndex];
          searchIndex += 1;
          assert.ok(sent, label);
          assert.deepEqual(marketCheckFilterArgs(sent), turn.wire, label);
        }
        if (turn.reply) assert.match(bodies[index]?.reply ?? '', turn.reply, label);
        for (const banned of turn.replyExcludes ?? []) {
          assert.equal((bodies[index]?.reply ?? '').includes(banned), false, label);
        }
      });
      assert.equal(calls.length, searchIndex);
    }
  });
}

test('carry-over asks keep the same MarketCheck args with one search and no facet lookup', async () => {
  resetMarketCheckCacheForTests();
  const previousKey = process.env.MARKETCHECK_API_KEY;
  const previousOpenAI = process.env.OPENAI_API_KEY;
  process.env.MARKETCHECK_API_KEY = 'test-marketcheck-key';
  delete process.env.OPENAI_API_KEY;
  const original = globalThis.fetch;
  let facetCalls = 0;
  globalThis.fetch = (async () => {
    facetCalls += 1;
    return new Response(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      result: { content: [{ type: 'text', text: JSON.stringify({ data: { facets: {} } }) }] },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  try {
    for (const mode of ['down', 'mock'] as const) {
      for (const turns of CONVERSATIONS) {
        const before = facetCalls;
        const { calls } = await runConversation(turns, mode, true);
        const expected = turns.filter((turn) => turn.wire != null).length;
        assert.equal(calls.length, expected, `${mode}: ${turns.map((turn) => turn.message).join(' | ')}`);
        let searchIndex = 0;
        for (const turn of turns) {
          if (turn.wire == null) continue;
          const sent = calls[searchIndex];
          searchIndex += 1;
          assert.deepEqual(marketCheckFilterArgs(sent), turn.wire, `${mode}: ${turn.message}`);
        }
        assert.equal(facetCalls, before, `${mode}: ${turns[0]?.message}`);
      }
    }
    assert.equal(facetCalls, 0);
  } finally {
    globalThis.fetch = original;
    if (previousKey === undefined) delete process.env.MARKETCHECK_API_KEY;
    else process.env.MARKETCHECK_API_KEY = previousKey;
    if (previousOpenAI === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousOpenAI;
    resetMarketCheckCacheForTests();
  }
});

test('a dropped listing is not counted in the MarketCheck total', async () => {
  const userId = nextUser();
  const lines: string[] = [];
  const deps: AskHandlerDeps = {
    requireAuth: async () => ({ userId }),
    dealerLookup: async () => false,
    store: new MemoryRateLimitStore(),
    env: { NODE_ENV: 'test', SUPABASE_JWT_SECRET: 'test-signing-secret-value', DREVVY_IP_HASH_PEPPER: 'pepper' },
    nowMs: 1_700_000_000_000,
    uuid: () => GENERATED,
    geocode: async (text: string) => ({ raw: text, lat: LAT, lng: LNG, source: 'geocode' }),
    resolveCanonical: async (filters) => ({ canonicalFilters: filters }),
    search: async () => ({
      vehicles: [
        vehicle({ exteriorColor: 'Oxford White', baseExteriorColor: 'White' }),
        vehicle({ id: 'blue', exteriorColor: 'Blue', baseExteriorColor: 'Blue' }),
        vehicle({ id: 'blank', exteriorColor: undefined, baseExteriorColor: undefined }),
      ],
      numFound: 90000,
    }),
    log: (line) => { lines.push(line); },
    origin: 'https://api.drevvy.com',
  };
  const response = await handleConsumerAsk(new Request('https://api.drevvy.com/api/consumer/ask', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer shopper-jwt' },
    body: JSON.stringify({ message: 'white Ford Explorers', lat: LAT, lng: LNG }),
  }), deps);
  assert.equal(response.status, 200);
  const body = await response.json() as { total: number; reply: string; listings: unknown[] };
  assert.equal(body.listings.length, 1);
  assert.equal(body.total, 1);
  assert.equal(body.reply.includes('90000'), false);
  assert.equal(body.reply.includes('90,000'), false);
  const logged = appliedFilters(lines);
  assert.deepEqual(logged[0], { radius: 25, make: 'Ford', model: 'Explorer', base_ext_color: 'White' });
});
