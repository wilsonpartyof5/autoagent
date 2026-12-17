import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import type { LiveSearchFilters, LiveVehicle } from '@/lib/marketcheck/mcp-adapter';
import { MemoryRateLimitStore } from '@/lib/public-discover/rate-limit';
import { deterministicParse, mergeAskParses, parseAskQuery } from '@/lib/query/deterministic-parse';
import { parseQueryWithOpenAI, VEHICLE_FILTER_SCHEMA } from '@/lib/query/parse-inventory-query';
import { resetMarketCheckCacheForTests } from '@/lib/marketcheck/cache-policy';
import { resolveCanonicalFilters, type CanonicalFilters } from '@/lib/query/resolve-canonical-filters';

import { handleConsumerAsk, type AskHandlerDeps } from './ask';

const HERE = dirname(fileURLToPath(import.meta.url));
const USER = '11111111-2222-4333-8444-555555555555';
const GENERATED = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

function vehicle(): LiveVehicle {
  return {
    id: 'listing-1',
    vin: '1FTEW1EP5MFA00001',
    year: 2022,
    make: 'Honda',
    model: 'CR-V',
    trim: 'EX',
    condition: 'used',
    price: 32000,
    miles: 21000,
    bodyType: 'SUV',
    primaryPhotoUrl: 'https://cdn.example.com/explorer.jpg',
    photoUrls: ['https://cdn.example.com/explorer.jpg'],
    location: { latitude: 35.01, longitude: -80.95, dealerName: 'Secret Motors' },
  };
}

function request(message: string, previousFilters?: Record<string, string | number>): Request {
  return new Request('https://api.drevvy.com/api/consumer/ask', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer shopper-jwt',
      'x-vercel-forwarded-for': '203.0.113.10',
      'x-forwarded-for': '203.0.113.10',
    },
    body: JSON.stringify({
      message,
      lat: 35.0075,
      lng: -80.9453,
      ...(previousFilters ? { previousFilters } : {}),
    }),
  });
}

async function searchPhrase(
  message: string,
  mode: 'unavailable' | 'partial',
  numFound = 3,
  previousFilters?: Record<string, string | number>,
  liveResolve = false,
): Promise<{ filters: LiveSearchFilters; location?: string; reply: string; total: number; searches: number }> {
  const calls: LiveSearchFilters[] = [];
  const deps: AskHandlerDeps = {
    requireAuth: async () => ({ userId: USER }),
    dealerLookup: async () => false,
    store: new MemoryRateLimitStore(),
    env: { NODE_ENV: 'test', SUPABASE_JWT_SECRET: 'test-signing-secret-value', DREVVY_IP_HASH_PEPPER: 'pepper' },
    nowMs: 1_700_000_000_000,
    uuid: () => GENERATED,
    geocode: async (text: string) => ({ raw: text, lat: 35.0076, lng: -80.945, source: 'geocode' }),
    ...(liveResolve ? {} : {
      resolveCanonical: async (filters: CanonicalFilters) => ({ canonicalFilters: filters }),
    }),
    search: async (params) => {
      calls.push(params.filters ?? {});
      return { vehicles: [vehicle()], numFound };
    },
    log: () => undefined,
    origin: 'https://api.drevvy.com',
    ...(mode === 'partial'
      ? {
        parse: (text: string) => parseAskQuery(text, {
          env: {},
          parseWithModel: async () => {
            const locationText = deterministicParse(text).filters.locationText;
            if (!locationText) return { filters: {}, explicitFields: [], confidence: 0.2 };
            return { filters: { locationText }, explicitFields: ['locationText'], confidence: 0.4 };
          },
        }),
      }
      : {}),
  };
  const response = await handleConsumerAsk(request(message, previousFilters), deps);
  assert.equal(response.status, 200, message);
  const body = await response.json() as {
    filters: { location?: string };
    reply: string;
    total: number;
  };
  return {
    filters: calls[0] ?? {},
    location: body.filters.location,
    reply: body.reply,
    total: body.total,
    searches: calls.length,
  };
}

type Expectation = {
  phrase: string;
  filters: LiveSearchFilters;
  location?: string;
};

const PHRASES: Expectation[] = [
  { phrase: 'ford explorers near fort mill sc', filters: { make: 'Ford', model: 'Explorer' }, location: 'Fort Mill, SC' },
  { phrase: 'cheap honda civic under 15k', filters: { make: 'Honda', model: 'Civic', maxPrice: 15000 } },
  { phrase: '2021+ tacoma under 60k miles', filters: { make: 'Toyota', model: 'Tacoma', minYear: 2021, maxMiles: 60000, bodyType: 'Pickup' } },
  { phrase: 'electric suv near 28202', filters: { bodyType: 'SUV', powertrainType: 'BEV' }, location: '28202' },
  { phrase: 'family minivan', filters: { bodyType: 'Minivan' } },
  { phrase: 'chevy silverado 1500 under 40k', filters: { make: 'Chevrolet', model: 'Silverado 1500', maxPrice: 40000, bodyType: 'Pickup' } },
  { phrase: 'used rav4 hybrid', filters: { make: 'Toyota', model: 'RAV4', condition: 'used', powertrainType: 'HEV' } },
  { phrase: 'bmw x5 2020 or newer', filters: { make: 'BMW', model: 'X5', minYear: 2020 } },
  { phrase: '150s under $45k in Fort Mill SC', filters: { make: 'Ford', model: 'F-150', maxPrice: 45000, bodyType: 'Pickup' }, location: 'Fort Mill, SC' },
  { phrase: 'jeep wrangler 4 door', filters: { make: 'Jeep', model: 'Wrangler' } },
  { phrase: 'tesla model 3', filters: { make: 'Tesla', model: 'Model 3' } },
  { phrase: 'f150 lariat', filters: { make: 'Ford', model: 'F-150', trim: 'Lariat', bodyType: 'Pickup' } },
  { phrase: 'mercedes c class', filters: { make: 'Mercedes-Benz', model: 'C-Class' } },
  { phrase: 'vw jetta under 20000', filters: { make: 'Volkswagen', model: 'Jetta', maxPrice: 20000 } },
  { phrase: 'kia telluride', filters: { make: 'KIA', model: 'Telluride' } },
  { phrase: 'subaru outback under 30k', filters: { make: 'Subaru', model: 'Outback', maxPrice: 30000 } },
  { phrase: 'toyota 4runner trd', filters: { make: 'Toyota', model: '4Runner', trim: 'TRD' } },
  { phrase: 'hyundai tucson near charlotte nc', filters: { make: 'Hyundai', model: 'Tucson' }, location: 'Charlotte, NC' },
  { phrase: 'nissan rogue 2022', filters: { make: 'Nissan', model: 'Rogue', minYear: 2022, maxYear: 2022 } },
  { phrase: 'dodge ram 2500 diesel', filters: { make: 'RAM', model: '2500', fuelType: 'Diesel', bodyType: 'Pickup' } },
  { phrase: 'gmc sierra', filters: { make: 'GMC', model: 'Sierra', bodyType: 'Pickup' } },
  { phrase: 'lexus rx 350', filters: { make: 'Lexus', model: 'RX 350' } },
  { phrase: 'mazda cx-5 under 25k', filters: { make: 'Mazda', model: 'CX-5', maxPrice: 25000 } },
  { phrase: 'honda odyssey', filters: { make: 'Honda', model: 'Odyssey' } },
  { phrase: 'audi q5', filters: { make: 'Audi', model: 'Q5' } },
  { phrase: 'ford mustang convertible', filters: { make: 'Ford', model: 'Mustang', bodyType: 'Convertible' } },
  { phrase: 'chevy tahoe under 50k miles', filters: { make: 'Chevrolet', model: 'Tahoe', maxMiles: 50000 } },
  { phrase: 'acura mdx', filters: { make: 'Acura', model: 'MDX' } },
  { phrase: 'toyota camry hybrid under 28k', filters: { make: 'Toyota', model: 'Camry', powertrainType: 'HEV', maxPrice: 28000 } },
  { phrase: 'cr-v near 29708', filters: { make: 'Honda', model: 'CR-V' }, location: '29708' },
];

for (const mode of ['unavailable', 'partial'] as const) {
  test(`shopper phrases reach MarketCheck when the model is ${mode}`, async () => {
    assert.ok(PHRASES.length >= 30);
    for (const item of PHRASES) {
      const result = await searchPhrase(item.phrase, mode);
      assert.deepEqual(result.filters, item.filters, `${mode}: ${item.phrase}`);
      assert.equal(result.location, item.location, `${mode}: ${item.phrase}`);
    }
  });
}

test('several makes and models are one MarketCheck search', async () => {
  const cases: Array<{ phrase: string; filters: LiveSearchFilters; previousFilters?: Record<string, string | number> }> = [
    { phrase: 'Honda and Toyota SUVs', filters: { make: 'Honda,Toyota', bodyType: 'SUV' } },
    { phrase: 'Honda or Toyota', filters: { make: 'Honda,Toyota' } },
    { phrase: 'CR-V or RAV4', filters: { make: 'Honda,Toyota', model: 'CR-V,RAV4' } },
    { phrase: 'Hondas, Toyotas', filters: { make: 'Honda,Toyota' } },
    {
      phrase: 'Honda and Toyota SUVs',
      filters: { make: 'Honda,Toyota', bodyType: 'SUV' },
      previousFilters: { make: 'Ford', bodyType: 'Sedan' },
    },
    {
      phrase: 'and Toyota',
      filters: { make: 'Honda,Toyota', bodyType: 'SUV' },
      previousFilters: { make: 'Honda', bodyType: 'SUV' },
    },
    {
      phrase: 'Toyotas too',
      filters: { make: 'Honda,Toyota', bodyType: 'SUV' },
      previousFilters: { make: 'Honda', model: 'CR-V', bodyType: 'SUV' },
    },
    {
      phrase: 'or RAV4',
      filters: { make: 'Honda,Toyota', model: 'CR-V,RAV4' },
      previousFilters: { make: 'Honda', model: 'CR-V' },
    },
  ];
  for (const mode of ['unavailable', 'partial'] as const) {
    for (const item of cases) {
      const result = await searchPhrase(item.phrase, mode, 1683, item.previousFilters);
      assert.deepEqual(result.filters, item.filters, `${mode}: ${item.phrase}`);
      assert.equal(result.searches, 1, `${mode}: ${item.phrase}`);
      assert.equal(result.total, 1683, `${mode}: ${item.phrase}`);
      assert.match(result.reply, /Honda/i, `${mode}: ${item.phrase}`);
      assert.match(result.reply, /CR-V/i, `${mode}: ${item.phrase}`);
      assert.equal(/Toyota/i.test(result.reply), false, `${mode}: ${item.phrase}`);
      assert.match(result.reply, /1,683|1683/, `${mode}: ${item.phrase}`);
    }
  }
});

test('the model schema returns every named make and the text still wins', async () => {
  const schema = JSON.stringify(VEHICLE_FILTER_SCHEMA);
  assert.match(schema, /Every vehicle make the shopper named/);
  assert.match(schema, /"type":\["array","null"\]/);
  const parsed = await parseQueryWithOpenAI('Honda and Toyota SUVs', {
    client: {
      responses: {
        create: async () => ({
          output_text: JSON.stringify({
            filters: {
              make: ['Honda'],
              model: null,
              minPrice: null,
              maxPrice: null,
              year: null,
              minYear: null,
              maxYear: null,
              condition: null,
              maxMiles: null,
              bodyType: 'SUV',
              exteriorColor: null,
              interiorColor: null,
              trim: null,
              drivetrain: null,
              fuelType: null,
              seatingCapacity: null,
              powertrainType: null,
              locationText: null,
            },
            explicitFields: ['make', 'bodyType'],
          }),
        }),
      },
    } as never,
    model: 'gpt-6-astra',
  });
  assert.equal(parsed.filters.make, 'Honda');
  const merged = mergeAskParses(deterministicParse('Honda and Toyota SUVs'), parsed);
  assert.equal(merged?.filters.make, 'Honda,Toyota');
  assert.equal(merged?.filters.bodyType, 'SUV');
  assert.equal(merged?.filters.model, undefined);

  const listed = await parseQueryWithOpenAI('CR-V or RAV4', {
    client: {
      responses: {
        create: async () => ({
          output_text: JSON.stringify({
            filters: {
              make: ['Honda', 'Toyota'],
              model: ['CR-V', 'RAV4'],
              minPrice: null,
              maxPrice: null,
              year: null,
              minYear: null,
              maxYear: null,
              condition: null,
              maxMiles: null,
              bodyType: null,
              exteriorColor: null,
              interiorColor: null,
              trim: null,
              drivetrain: null,
              fuelType: null,
              seatingCapacity: null,
              powertrainType: null,
              locationText: null,
            },
            explicitFields: ['make', 'model'],
          }),
        }),
      },
    } as never,
    model: 'gpt-6-astra',
  });
  assert.equal(listed.filters.make, 'Honda,Toyota');
  assert.equal(listed.filters.model, 'CR-V,RAV4');
});

test('a multi-make filter is not split into extra MarketCheck facet calls', async () => {
  const original = globalThis.fetch;
  const calls: Array<Record<string, unknown>> = [];
  const previousOpenAI = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  resetMarketCheckCacheForTests();
  process.env.MARKETCHECK_API_KEY = 'test-marketcheck-key';
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { params?: { arguments?: Record<string, unknown> } };
    calls.push(body.params?.arguments ?? {});
    return new Response(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{
          type: 'text',
          text: JSON.stringify({ data: { facets: { body_type: [{ item: 'SUV', count: 10 }] } } }),
        }],
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  try {
    const both = await resolveCanonicalFilters(
      { make: 'Honda,Toyota', model: 'CR-V,RAV4' },
      { latitude: 35.01, longitude: -80.95, radiusMiles: 25, quiet: true },
    );
    assert.equal(calls.length, 0);
    assert.equal(both.canonicalFilters.make, 'Honda,Toyota');
    assert.equal(both.canonicalFilters.model, 'CR-V,RAV4');

    const withBody = await resolveCanonicalFilters(
      { make: 'Honda,Toyota', bodyType: 'SUV' },
      { latitude: 35.01, longitude: -80.95, radiusMiles: 25, quiet: true },
    );
    assert.equal(calls.length, 0);
    assert.equal(withBody.canonicalFilters.make, 'Honda,Toyota');
    assert.equal(withBody.canonicalFilters.bodyType, 'SUV');

    const oddBody = await resolveCanonicalFilters(
      { make: 'Honda,Toyota', bodyType: 'sport-ute' },
      { latitude: 41.5, longitude: -81.7, radiusMiles: 25, quiet: true },
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.make, undefined);
    assert.equal(calls[0]?.rows, 1);
    assert.equal(oddBody.canonicalFilters.make, 'Honda,Toyota');
    assert.equal(oddBody.canonicalFilters.bodyType, 'sport-ute');
  } finally {
    globalThis.fetch = original;
    delete process.env.MARKETCHECK_API_KEY;
    if (previousOpenAI === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousOpenAI;
    resetMarketCheckCacheForTests();
  }
});

test('a location-only ask does not quote the unfiltered total', async () => {
  for (const mode of ['unavailable', 'partial'] as const) {
    const result = await searchPhrase('cars near fort mill sc', mode, 42182);
    assert.deepEqual(result.filters, {});
    assert.equal(result.location, 'Fort Mill, SC');
    assert.equal(result.total, 42182);
    assert.equal(result.reply.includes('42182'), false);
    assert.match(result.reply, /What make or model should I look for near Fort Mill, SC/);
  }
});

test('common words are not vehicle names', async () => {
  const none = [
    'focus on a good escape plan',
    'pilot the golf outing',
    'sierra nevada trip',
    'the model is a class above',
    'something reliable',
    'under the weather',
    '60 miles from home',
  ];
  for (const phrase of none) {
    for (const mode of ['unavailable', 'partial'] as const) {
      const result = await searchPhrase(phrase, mode);
      assert.equal(result.filters.make, undefined, phrase);
      assert.equal(result.filters.model, undefined, phrase);
      assert.equal(result.filters.maxPrice, undefined, phrase);
      assert.equal(result.filters.maxMiles, undefined, phrase);
    }
  }
  const used = await searchPhrase('I used to live in new york', 'unavailable');
  assert.equal(used.filters.condition, undefined);
  assert.equal(used.filters.make, undefined);
});

test('year ranges stay out of the price fields', () => {
  const newer = deterministicParse('newer than 2020 camry');
  assert.equal(newer.filters.make, 'Toyota');
  assert.equal(newer.filters.model, 'Camry');
  assert.equal(newer.filters.minYear, 2021);
  assert.equal(newer.filters.maxPrice, undefined);

  const range = deterministicParse('2019-2022 civic');
  assert.equal(range.filters.minYear, 2019);
  assert.equal(range.filters.maxYear, 2022);
  assert.equal(range.filters.year, undefined);
});

test('a mocked OpenAI responses body parses to Ford Explorer', async () => {
  type SeenRequest = {
    model?: string;
    max_output_tokens?: number;
    max_tokens?: number;
    temperature?: number;
    text?: { format?: { type?: string; strict?: boolean; schema?: unknown } };
  };
  const seen: { current: SeenRequest | null } = { current: null };
  let signalAborted: boolean | undefined;
  const client = {
    responses: {
      create: async (
        body: SeenRequest,
        opts?: { signal?: AbortSignal },
      ) => {
        seen.current = body;
        signalAborted = opts?.signal?.aborted;
        return {
          output_text: JSON.stringify({
            filters: {
              make: 'Ford',
              model: 'Explorer',
              minPrice: null,
              maxPrice: null,
              year: null,
              minYear: null,
              maxYear: null,
              condition: null,
              maxMiles: null,
              bodyType: null,
              exteriorColor: null,
              interiorColor: null,
              trim: null,
              drivetrain: null,
              fuelType: null,
              seatingCapacity: null,
              powertrainType: null,
              locationText: 'Fort Mill, SC',
            },
            explicitFields: ['make', 'model', 'locationText'],
          }),
        };
      },
    },
  };
  const parsed = await parseQueryWithOpenAI('Find me ford explorers near fort mill sc', {
    client: client as never,
    model: 'gpt-6-astra',
    maxTokens: 800,
    signal: AbortSignal.timeout(8000),
  });
  assert.equal(parsed.filters.make, 'Ford');
  assert.equal(parsed.filters.model, 'Explorer');
  assert.equal(parsed.filters.locationText, 'Fort Mill, SC');
  assert.equal(seen.current?.model, 'gpt-6-astra');
  assert.equal(seen.current?.max_output_tokens, 800);
  assert.equal(seen.current?.max_tokens, undefined);
  assert.equal(seen.current?.temperature, undefined);
  assert.equal(seen.current?.text?.format?.type, 'json_schema');
  assert.equal(seen.current?.text?.format?.strict, true);
  assert.equal(JSON.stringify(seen.current?.text?.format?.schema).includes('nullable'), false);
  assert.equal(signalAborted, false);
});

test('a make conflict keeps every make both parsers named', () => {
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
  try {
    const text = deterministicParse('Honda and Toyota SUVs');
    assert.equal(text.filters.make, 'Honda,Toyota');
    assert.equal(text.filters.bodyType, 'SUV');

    const dropped = mergeAskParses(
      { filters: { make: 'Honda', bodyType: 'SUV' }, explicitFields: ['make', 'bodyType'], confidence: 0.8 },
      { filters: { make: 'Honda,Toyota', bodyType: 'SUV' }, explicitFields: ['make', 'bodyType'], confidence: 0.9 },
    );
    assert.equal(dropped?.filters.make, 'Honda,Toyota');
    assert.equal(dropped?.filters.bodyType, 'SUV');

    const spoken = mergeAskParses(
      { filters: { make: 'Honda', bodyType: 'SUV' }, explicitFields: ['make', 'bodyType'], confidence: 0.8 },
      { filters: { make: 'Honda and Toyota', bodyType: 'SUV' }, explicitFields: ['make', 'bodyType'], confidence: 0.9 },
    );
    assert.equal(spoken?.filters.make, 'Honda,Toyota');
    assert.equal(warnings.some((line) => line.includes('ask_parse_conflict')), false);
  } finally {
    console.warn = original;
  }
});

test('OpenAI keeps its price and only loses a contradicted make or model', async () => {
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
  try {
    const same = await parseAskQuery('chevy silverado 1500 under 40k', {
      env: { OPENAI_API_KEY: 'sk-test' },
      parseWithModel: async () => ({
        filters: { make: 'chevy', model: 'Silverado 1500', maxPrice: 1 },
        explicitFields: ['make', 'model', 'maxPrice'],
        confidence: 0.8,
      }),
    });
    assert.equal(same?.filters.make, 'Chevrolet');
    assert.equal(same?.filters.model, 'Silverado 1500');
    assert.equal(same?.filters.maxPrice, 1);
    assert.equal(warnings.some((line) => line.includes('ask_parse_conflict')), false);

    const conflict = await parseAskQuery('ford explorers near fort mill sc', {
      env: { OPENAI_API_KEY: 'sk-test' },
      parseWithModel: async () => ({
        filters: { make: 'Toyota', model: 'Camry' },
        explicitFields: ['make', 'model'],
        confidence: 0.8,
      }),
    });
    assert.equal(conflict?.filters.make, 'Ford');
    assert.equal(conflict?.filters.model, 'Explorer');
    const logged = warnings.map((line) => JSON.parse(line) as { event?: string; fields?: string[]; provider?: string });
    const row = logged.find((line) => line.event === 'ask_parse_conflict');
    assert.equal(row?.provider, 'openai');
    assert.deepEqual(row?.fields, ['make', 'model']);
    assert.equal(warnings.some((line) => line.includes('ford explorers') || line.includes('Toyota') || line.includes('Camry')), false);
  } finally {
    console.warn = original;
  }
});

test('pickup wording stays Pickup when the model says Truck or nothing', async () => {
  for (const phrase of ['pickup trucks', 'pickup truck', 'pickups', 'pickup', 'pick-up', 'trucks', 'a truck']) {
    assert.equal(deterministicParse(phrase).filters.bodyType, 'Pickup', phrase);
  }
  assert.equal(deterministicParse('Start over, show me pickup trucks under $35,000').filters.bodyType, 'Pickup');
  assert.equal(deterministicParse('New search: show me pickup trucks under $35,000').filters.condition, 'new');

  const omitted = await parseAskQuery('show me pickup trucks under $35,000', {
    env: { OPENAI_API_KEY: 'sk-test' },
    parseWithModel: async () => ({
      filters: { maxPrice: 35000 },
      explicitFields: ['maxPrice'],
      confidence: 0.7,
    }),
  });
  assert.equal(omitted?.filters.bodyType, 'Pickup');
  assert.equal(omitted?.filters.maxPrice, 35000);
  assert.equal(omitted?.explicitFields.includes('bodyType'), true);

  const truck = await parseAskQuery('Start over, show me pickup trucks under $35,000', {
    env: { OPENAI_API_KEY: 'sk-test' },
    parseWithModel: async () => ({
      filters: { bodyType: 'Truck', maxPrice: 35000 },
      explicitFields: ['bodyType', 'maxPrice'],
      confidence: 0.8,
    }),
  });
  assert.equal(truck?.filters.bodyType, 'Pickup');
  assert.equal(truck?.filters.maxPrice, 35000);

  const cars = await parseAskQuery('pickup trucks under $35,000', {
    env: { OPENAI_API_KEY: 'sk-test' },
    parseWithModel: async () => ({
      filters: { bodyType: 'cars', maxPrice: 35000 },
      explicitFields: ['bodyType', 'maxPrice'],
      confidence: 0.8,
    }),
  });
  assert.equal(cars?.filters.bodyType, 'Pickup');
  assert.equal(cars?.explicitFields.includes('bodyType'), true);

  const phrase = mergeAskParses(
    deterministicParse('a sedan'),
    { filters: { bodyType: 'pickup trucks', maxPrice: 1 }, explicitFields: ['bodyType', 'maxPrice'], confidence: 0.4 },
  );
  assert.equal(phrase?.filters.bodyType, 'Sedan');
  assert.equal(phrase?.filters.maxPrice, 1);
});

test('merge keeps an OpenAI price when the text says something else', () => {
  const merged = mergeAskParses(
    deterministicParse('150s under $45k'),
    { filters: { model: '150s', maxPrice: 1 }, explicitFields: ['model', 'maxPrice'], confidence: 0.4 },
  );
  assert.equal(merged?.filters.make, 'Ford');
  assert.equal(merged?.filters.model, 'F-150');
  assert.equal(merged?.filters.maxPrice, 1);
});

test('common ask phrases keep the same MarketCheck args and make one search call', async () => {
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
      result: { content: [{ type: 'text', text: JSON.stringify({ data: { facets: { make: [{ item: 'WRONG', count: 1 }] } } }) }] },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  try {
    for (const mode of ['unavailable', 'partial'] as const) {
      for (const item of PHRASES) {
        const before = facetCalls;
        const result = await searchPhrase(item.phrase, mode, 3, undefined, true);
        assert.deepEqual(result.filters, item.filters, `${mode}: ${item.phrase}`);
        assert.equal(result.location, item.location, `${mode}: ${item.phrase}`);
        assert.equal(result.searches, 1, `${mode}: ${item.phrase}`);
        assert.equal(facetCalls, before, `${mode}: ${item.phrase} made a facet lookup`);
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

test('public Discover has no model call', () => {
  const files = [
    join(HERE, '../public-discover/handlers.ts'),
    join(HERE, '../../app/api/public/discover/search/route.ts'),
    join(HERE, '../../app/api/public/discover/listings/[id]/route.ts'),
  ];
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    assert.equal(/openai|completeShopperText|parseQueryWithOpenAI|SHOPPING_MODEL/i.test(source), false, file);
  }
});

test('shopper LLM steps share the OpenAI responses helper', () => {
  const files = [
    join(HERE, '../query/parse-inventory-query.ts'),
    join(HERE, '../query/resolve-canonical-filters.ts'),
    join(HERE, '../../app/api/query/chat-search/route.ts'),
    join(HERE, 'ask.ts'),
    join(HERE, 'ask-model.ts'),
  ];
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    assert.equal(source.includes('SHOPPING_MODEL'), false, file);
    assert.equal(source.includes('createShoppingModelClient'), false, file);
    assert.match(source, /completeShopperText|shopperOpenAIModel|OPENAI_API_KEY/, file);
  }
});
