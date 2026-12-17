/**
 * Lifestyle prompts from the Dec 17 Ask QA, including the OpenAI timeout path.
 * One MarketCheck search per turn. Reply counts are the search total.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import type { LiveSearchFilters, LiveSearchParams, LiveVehicle } from '@/lib/marketcheck/mcp-adapter';
import { marketCheckFilterArgs } from '@/lib/marketcheck/mcp-adapter';
import { MemoryRateLimitStore } from '@/lib/public-discover/rate-limit';
import { deterministicParse, parseAskQuery } from '@/lib/query/deterministic-parse';
import { discoverFiltersSchema } from '@/lib/public-discover/schema';

import { handleConsumerAsk, publicAskFilters, type AskHandlerDeps } from './ask';
import { clientDiscoverFilters, discoverSearchPlan } from './ask-market-filters';
import { recommendationReference } from './ask-recommendations';

const LAT = 35.01;
const LNG = -80.95;
const SIGNING = 'test-signing-secret-value';

function car(patch: Partial<LiveVehicle> & Pick<LiveVehicle, 'id' | 'make' | 'model'>): LiveVehicle {
  return {
    vin: `1HGCM82633A${patch.id.replace(/\W/g, '').slice(0, 6).padEnd(6, '0')}`,
    year: 2021,
    trim: 'EX',
    condition: 'used',
    price: 24000,
    miles: 30000,
    bodyType: 'SUV',
    fuelType: 'Unleaded',
    primaryPhotoUrl: 'https://cdn.example.com/car.jpg',
    photoUrls: ['https://cdn.example.com/car.jpg'],
    location: { latitude: LAT, longitude: LNG, dealerName: 'Example Motors', dealerCity: 'Fort Mill', dealerState: 'SC' },
    ...patch,
  };
}

function request(userId: string, body: Record<string, unknown>): Request {
  return new Request('https://api.drevvy.com/api/consumer/ask', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer shopper-jwt',
      'x-vercel-forwarded-for': `203.0.113.${userId.length % 200}`,
    },
    body: JSON.stringify({ lat: LAT, lng: LNG, ...body }),
  });
}

type TurnResult = {
  status: number;
  reply: string;
  filters: Record<string, string | number>;
  total: number;
  listings: Array<{ price: number; build: { make: string; model: string } }>;
  conversationId: string;
  calls: LiveSearchParams[];
};

async function askTurn(input: {
  userId: string;
  message: string;
  conversationId?: string;
  vehicles: LiveVehicle[];
  numFound: number;
  timeout?: boolean;
  liePrice?: boolean;
}): Promise<TurnResult> {
  const calls: LiveSearchParams[] = [];
  const deps: AskHandlerDeps = {
    requireAuth: async () => ({ userId: input.userId }),
    dealerLookup: async () => false,
    store: new MemoryRateLimitStore(),
    env: { NODE_ENV: 'test', SUPABASE_JWT_SECRET: SIGNING, DREVVY_IP_HASH_PEPPER: 'pepper' },
    nowMs: 1_700_000_000_000,
    geocode: async (text: string) => ({ raw: text, lat: LAT, lng: LNG, source: 'geocode' }),
    resolveCanonical: async (filters) => ({ canonicalFilters: filters }),
    search: async (params) => {
      calls.push(params);
      return { vehicles: input.vehicles, numFound: input.numFound };
    },
    reply: async () => 'Found 9,638 cars at $1.',
    origin: 'https://api.drevvy.com',
    ...(input.timeout
      ? {
        parse: (message: string) => parseAskQuery(message, {
          env: {},
          parseWithModel: async () => {
            if (input.liePrice) {
              return {
                filters: { maxPrice: 7000, make: 'MINI', model: 'Cooper' },
                explicitFields: ['maxPrice', 'make', 'model'],
                confidence: 0.9,
              };
            }
            throw new Error('timeout');
          },
        }),
      }
      : {}),
  };
  const response = await handleConsumerAsk(request(input.userId, {
    message: input.message,
    ...(input.conversationId ? { conversationId: input.conversationId } : {}),
  }), deps);
  const body = await response.json() as Omit<TurnResult, 'status' | 'calls'>;
  return { status: response.status, ...body, calls };
}

function shopMatchesAsk(filters: Record<string, string | number>, sent: LiveSearchParams): void {
  const parsed = discoverFiltersSchema.safeParse(filters);
  assert.equal(parsed.success, true, JSON.stringify(filters));
  assert.equal('interiorColor' in filters, false);
  assert.equal('locationText' in filters, false);
  const planned = discoverSearchPlan({ filters, radiusMiles: sent.radiusMiles });
  assert.deepEqual(
    marketCheckFilterArgs({
      latitude: LAT,
      longitude: LNG,
      radiusMiles: planned.radiusMiles,
      filters: planned.filters,
    }),
    marketCheckFilterArgs(sent),
  );
}

test('unit amounts and a timed-out parse never become a price', async () => {
  assert.equal(deterministicParse("I'm a contractor and need something that can tow a 7,000 lb trailer").filters.maxPrice, undefined);
  assert.equal(deterministicParse('commute 60 miles a day and want great gas mileage under $25k').filters.maxPrice, 25000);
  assert.equal(deterministicParse('commute 60 miles a day and want great gas mileage under $25k').filters.maxMiles, undefined);
  const timedOut = await parseAskQuery('tow a 7,000 lb trailer', {
    env: {},
    parseWithModel: async () => {
      throw new Error('timeout');
    },
  });
  assert.equal(timedOut?.filters.maxPrice, undefined);
});

test('ordinal words point at a previous list, not at "first car"', () => {
  assert.equal(recommendationReference('the second one'), 1);
  assert.equal(recommendationReference('the last one'), 'last');
  assert.equal(recommendationReference('that one'), 0);
  assert.equal(recommendationReference('safe first car for my 16 year old'), null);
});

test('Ask filters are valid Discover filters', () => {
  const emitted = clientDiscoverFilters({
    make: 'Toyota',
    interiorColor: 'Black',
    locationText: 'Fort Mill, SC',
    maxPrice: 25000,
  });
  assert.deepEqual(emitted, { make: 'Toyota', maxPrice: 25000, location: 'Fort Mill, SC' });
  assert.equal(discoverFiltersSchema.safeParse(emitted).success, true);
  const dropped = publicAskFilters({ make: 'Honda' }, '123 Main Street');
  assert.equal(dropped.location, undefined);
  assert.equal(discoverFiltersSchema.safeParse(dropped).success, true);
});

test('towing, lifestyle, teen, commute, and no-charger prompts search real inventory', async () => {
  const cases: Array<{
    prompt: string;
    vehicles: LiveVehicle[];
    numFound: number;
    reply: RegExp;
    absent: RegExp;
    filters: (filters: LiveSearchFilters) => void;
  }> = [
    {
      prompt: "I'm a contractor and need something that can tow a 7,000 lb trailer",
      numFound: 40,
      vehicles: [
        car({ id: 'f150', make: 'Ford', model: 'F-150', price: 42000, bodyType: 'Pickup' }),
        car({ id: 'tahoe', make: 'Chevrolet', model: 'Tahoe', price: 39000 }),
      ],
      reply: /Found 40\b/,
      absent: /MINI|Cooper|\$7,000|No matching cars|What make or model/,
      filters: (filters) => {
        assert.equal(filters.maxPrice, undefined);
        assert.match(filters.model ?? '', /F-150/);
        assert.match(filters.make ?? '', /Ford/);
      },
    },
    {
      prompt: "I'm a retiree and want easy entry and reliability",
      numFound: 18,
      vehicles: [
        car({ id: 'camry', make: 'Toyota', model: 'Camry', price: 21000, bodyType: 'Sedan' }),
        car({ id: 'crv', make: 'Honda', model: 'CR-V', price: 26000 }),
      ],
      reply: /Found 18\b/,
      absent: /What make or model|No matching cars|Odyssey/,
      filters: (filters) => {
        assert.match(filters.model ?? '', /Camry/);
        assert.match(filters.model ?? '', /CR-V/);
      },
    },
    {
      prompt: "I'm a snow and mountain winter driver",
      numFound: 22,
      vehicles: [
        car({ id: 'outback', make: 'Subaru', model: 'Outback', price: 27000, drivetrain: 'AWD' }),
        car({ id: 'forester', make: 'Subaru', model: 'Forester', price: 25000, drivetrain: 'AWD' }),
      ],
      reply: /Found 22\b/,
      absent: /What make or model|No matching cars/,
      filters: (filters) => {
        assert.equal(filters.drivetrain, 'AWD');
        assert.match(filters.model ?? '', /Outback/);
      },
    },
    {
      prompt: "I'm 6'5\" and I road-trip",
      numFound: 11,
      vehicles: [
        car({ id: 'atlas', make: 'Volkswagen', model: 'Atlas', price: 31000 }),
        car({ id: 'accord', make: 'Honda', model: 'Accord', price: 23000, bodyType: 'Sedan' }),
      ],
      reply: /Found 11\b/,
      absent: /What make or model|No matching cars|\$6\b|\$65\b/,
      filters: (filters) => {
        assert.equal(filters.maxPrice, undefined);
        assert.match(filters.model ?? '', /Atlas/);
      },
    },
    {
      prompt: "I'm a weekend camper",
      numFound: 9,
      vehicles: [
        car({ id: 'runner', make: 'Toyota', model: '4Runner', price: 36000 }),
        car({ id: 'bronco', make: 'Ford', model: 'Bronco', price: 34000 }),
      ],
      reply: /Found 9\b/,
      absent: /What make or model|No matching cars/,
      filters: (filters) => {
        assert.match(filters.model ?? '', /4Runner/);
        assert.match(filters.model ?? '', /Bronco/);
      },
    },
    {
      prompt: 'safe first car for my 16 year old',
      numFound: 15,
      vehicles: [
        car({ id: 'civic', make: 'Honda', model: 'Civic', price: 17500, bodyType: 'Sedan' }),
        car({ id: 'corolla', make: 'Toyota', model: 'Corolla', price: 16900, bodyType: 'Sedan' }),
      ],
      reply: /Found 15\b[\s\S]*\$16,900[\s\S]*\$17,500|Found 15\b[\s\S]*\$17,500[\s\S]*\$16,900/,
      absent: /Odyssey|Highlander|Telluride|family that wants a safe car|What make or model/,
      filters: (filters) => {
        assert.match(filters.model ?? '', /Civic/);
        assert.match(filters.model ?? '', /Corolla/);
        assert.equal((filters.model ?? '').includes('Odyssey'), false);
      },
    },
    {
      prompt: 'commute 60 miles a day and want great gas mileage under $25k',
      numFound: 284,
      vehicles: [
        car({
          id: 'prius',
          make: 'Toyota',
          model: 'Prius',
          price: 19950,
          miles: 9638,
          fuelType: 'Electric / Unleaded',
          powertrainType: 'HEV',
          bodyType: 'Hatchback',
        }),
        car({
          id: 'insight',
          make: 'Honda',
          model: 'Insight',
          price: 21400,
          miles: 22000,
          fuelType: 'Hybrid',
          powertrainType: 'HEV',
          bodyType: 'Sedan',
        }),
      ],
      reply: /Found 284\b/,
      absent: /Found 9,638|No matching cars/,
      filters: (filters) => {
        assert.equal(filters.maxPrice, 25000);
        assert.equal(filters.powertrainType, 'HEV');
        assert.equal(filters.maxMiles, undefined);
        assert.match(filters.model ?? '', /Prius/);
      },
    },
    {
      prompt: 'I rent an apartment with no charger, should I get an EV or a hybrid?',
      numFound: 30,
      vehicles: [
        car({
          id: 'hybrid',
          make: 'Toyota',
          model: 'RAV4',
          price: 28900,
          fuelType: 'Electric / Unleaded',
          trim: 'XLE',
          powertrainType: 'HEV',
        }),
      ],
      reply: /hybrid[\s\S]*no charger[\s\S]*Found 30\b/i,
      absent: /No matching cars|What make or model/,
      filters: (filters) => {
        assert.equal(filters.powertrainType, 'HEV');
      },
    },
  ];

  for (const item of cases) {
    for (const timeout of [false, true]) {
      const result = await askTurn({
        userId: `archetype-${timeout ? 't' : 'm'}-${cases.indexOf(item)}`,
        message: item.prompt,
        vehicles: item.vehicles,
        numFound: item.numFound,
        timeout,
        liePrice: timeout && item.prompt.includes('7,000'),
      });
      assert.equal(result.status, 200, item.prompt);
      assert.equal(result.calls.length, 1, item.prompt);
      const sent = result.calls[0]?.filters ?? {};
      item.filters(sent);
      assert.match(result.reply, item.reply, `${item.prompt} → ${result.reply}`);
      assert.equal(item.absent.test(result.reply), false, `${item.prompt} → ${result.reply}`);
      assert.equal(result.total, item.numFound, item.prompt);
      assert.match(result.reply, new RegExp(`Found ${item.numFound.toLocaleString('en-US')}\\b`), item.prompt);
      shopMatchesAsk(result.filters, result.calls[0]!);
    }
  }
});

test('a no-filter question does not say there are no matching cars', async () => {
  const result = await askTurn({
    userId: 'no-filter-user',
    message: 'hello there',
    vehicles: [],
    numFound: 45949,
    timeout: true,
  });
  assert.equal(result.status, 200);
  assert.match(result.reply, /What make or model should I look for/);
  assert.equal(result.reply.includes('No matching cars'), false);
  assert.equal(result.reply.includes('45,949'), false);
  assert.equal(result.reply.includes('45949'), false);
});

test('advice with hybrid rows that used to be dropped still answers', async () => {
  const result = await askTurn({
    userId: 'advice-empty-looking',
    message: 'I rent an apartment with no charger, should I get an EV or a hybrid?',
    vehicles: [],
    numFound: 0,
    timeout: true,
  });
  assert.equal(result.calls.length, 1);
  assert.equal(result.calls[0]?.filters?.powertrainType, 'HEV');
  assert.match(result.reply, /hybrid/i);
  assert.match(result.reply, /charger/i);
  assert.equal(result.reply.includes('No matching cars'), false);
});

test('RAV4 mileage total stays on numFound, and hybrid fuel is not wiped', async () => {
  const page = Array.from({ length: 20 }, (_, index) => car({
    id: `rav-${index}`,
    make: 'Toyota',
    model: index === 4 ? 'RAV4 Hybrid' : 'RAV4',
    condition: index < 3 ? 'certified' : 'used',
    miles: 20000 + index * 1000,
    price: 26000 + index * 100,
    fuelType: 'Unleaded',
  }));
  const first = await askTurn({
    userId: 'rav4-hybrid-user',
    message: 'Used Toyota RAV4 under 60,000 miles',
    vehicles: page,
    numFound: 288,
    timeout: true,
  });
  assert.equal(first.calls.length, 1);
  assert.equal(first.calls[0]?.filters?.make, 'Toyota');
  assert.equal(first.calls[0]?.filters?.model, 'RAV4');
  assert.equal(first.calls[0]?.filters?.maxMiles, 60000);
  assert.equal(first.calls[0]?.filters?.condition, 'used');
  assert.equal(first.listings.length, 17);
  assert.equal(first.total, 288);
  assert.match(first.reply, /Found 288\b/);
  assert.equal(first.reply.includes('Found 17'), false);

  const second = await askTurn({
    userId: 'rav4-hybrid-user',
    message: 'make it a hybrid',
    conversationId: first.conversationId,
    numFound: 156,
    timeout: true,
    vehicles: [
      car({
        id: 'hev-blend',
        make: 'Toyota',
        model: 'RAV4',
        trim: 'XLE',
        fuelType: 'Electric / Unleaded',
        miles: 32000,
        price: 31000,
      }),
      car({
        id: 'hev-word',
        make: 'Toyota',
        model: 'RAV4',
        trim: 'LE',
        fuelType: 'Hybrid',
        miles: 28000,
        price: 29500,
      }),
      car({
        id: 'hev-trim',
        make: 'Toyota',
        model: 'RAV4',
        trim: 'Hybrid XLE',
        fuelType: 'Unleaded',
        powertrainType: 'HEV',
        miles: 35000,
        price: 33000,
      }),
    ],
  });
  assert.equal(second.calls.length, 1);
  assert.equal(second.calls[0]?.filters?.powertrainType, 'HEV');
  assert.equal(second.calls[0]?.filters?.make, 'Toyota');
  assert.equal(second.calls[0]?.filters?.model, 'RAV4');
  assert.equal(second.calls[0]?.filters?.maxMiles, 60000);
  assert.equal(second.listings.length, 3);
  assert.equal(second.total, 156);
  assert.match(second.reply, /Found 156\b/);
  assert.equal(second.reply.includes('No matching cars'), false);
  shopMatchesAsk(second.filters, second.calls[0]!);
});

test('the second one and the last one narrow to that returned vehicle', async () => {
  const first = await askTurn({
    userId: 'ordinal-user',
    message: 'used sedans',
    numFound: 8,
    timeout: true,
    vehicles: [
      car({ id: 'civic', make: 'Honda', model: 'Civic', year: 2019, trim: 'LX', price: 16000, bodyType: 'Sedan' }),
      car({ id: 'camry', make: 'Toyota', model: 'Camry', year: 2020, trim: 'LE', price: 19000, bodyType: 'Sedan' }),
      car({ id: 'accord', make: 'Honda', model: 'Accord', year: 2018, trim: 'Sport', price: 18000, bodyType: 'Sedan' }),
    ],
  });
  assert.equal(first.listings.length, 3);
  const second = await askTurn({
    userId: 'ordinal-user',
    message: 'the second one',
    conversationId: first.conversationId,
    numFound: 2,
    timeout: true,
    vehicles: [
      car({ id: 'camry-2', make: 'Toyota', model: 'Camry', year: 2020, trim: 'LE', price: 19000, bodyType: 'Sedan' }),
    ],
  });
  assert.equal(second.calls.length, 1);
  assert.equal(second.calls[0]?.filters?.make, 'Toyota');
  assert.equal(second.calls[0]?.filters?.model, 'Camry');
  assert.equal(second.calls[0]?.filters?.minYear, 2020);
  assert.equal(second.calls[0]?.filters?.maxYear, 2020);
  assert.notEqual(second.reply, first.reply);

  const last = await askTurn({
    userId: 'ordinal-user',
    message: 'the last one',
    conversationId: first.conversationId,
    numFound: 1,
    timeout: true,
    vehicles: [
      car({ id: 'accord-2', make: 'Honda', model: 'Accord', year: 2018, trim: 'Sport', price: 18000, bodyType: 'Sedan' }),
    ],
  });
  // The second turn replaced the stored list with the Camry it returned.
  assert.equal(last.calls[0]?.filters?.model, 'Camry');
});

test('the last one uses the previous list when it is still the latest list', async () => {
  const first = await askTurn({
    userId: 'ordinal-last-user',
    message: 'used sedans',
    numFound: 3,
    timeout: true,
    vehicles: [
      car({ id: 'a', make: 'Honda', model: 'Civic', year: 2019, trim: 'LX', bodyType: 'Sedan' }),
      car({ id: 'b', make: 'Toyota', model: 'Camry', year: 2020, trim: 'LE', bodyType: 'Sedan' }),
      car({ id: 'c', make: 'Honda', model: 'Accord', year: 2018, trim: 'Sport', bodyType: 'Sedan' }),
    ],
  });
  const last = await askTurn({
    userId: 'ordinal-last-user',
    message: 'the last one',
    conversationId: first.conversationId,
    numFound: 1,
    timeout: true,
    vehicles: [
      car({ id: 'c2', make: 'Honda', model: 'Accord', year: 2018, trim: 'Sport', bodyType: 'Sedan' }),
    ],
  });
  assert.equal(last.calls[0]?.filters?.make, 'Honda');
  assert.equal(last.calls[0]?.filters?.model, 'Accord');
  assert.equal(last.calls[0]?.filters?.minYear, 2018);
  assert.equal(last.calls[0]?.filters?.maxYear, 2018);
});
