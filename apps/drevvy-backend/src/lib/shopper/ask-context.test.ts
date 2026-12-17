import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import type { LiveSearchFilters, LiveVehicle } from '@/lib/marketcheck/mcp-adapter';
import { MemoryRateLimitStore } from '@/lib/public-discover/rate-limit';
import type { ParsedFilters, ParseOpenAIResult } from '@/lib/query/parse-inventory-query';
import type { CanonicalFilters } from '@/lib/query/resolve-canonical-filters';

import {
  applyAskFilterGuards,
  handleConsumerAsk,
  sanitizeCarriedAskFilters,
  type AskHandlerDeps,
} from './ask';
import {
  ASK_FILTER_CACHE_MAX,
  ASK_FILTER_CACHE_TTL_MS,
  askFilterCacheKey,
  askFilterCacheKeysForTests,
  createAskFilterCache,
  mergeAskTurn,
  messageForAskParse,
  messageResetsAskFilters,
  readAskFilterCache,
  resetAskFilterCacheForTests,
  writeAskFilterCache,
  type AskCarriedFilters,
} from './ask-context';

const HERE = dirname(fileURLToPath(import.meta.url));
const SIGNING = 'test-signing-secret-value';
const NOW = 1_700_000_000_000;
const HYBRID = 'Best hybrid SUVs under $40k?';
const NARROW = 'Narrow that to under $30,000 with under 40,000 miles';
const RESET = 'Start over, show me Honda Civics';
const GPS = { lat: 35.01, lng: -80.95 };
const NARROWED = {
  bodyType: 'SUV',
  powertrainType: 'HEV',
  maxPrice: 30000,
  maxMiles: 40000,
};

let userSeq = 0;
let convoSeq = 0;

function nextUser(): string {
  userSeq += 1;
  return `aa000000-0000-4000-8000-${String(userSeq).padStart(12, '0')}`;
}

function nextConvo(): string {
  convoSeq += 1;
  return `bb000000-0000-4000-8000-${String(convoSeq).padStart(12, '0')}`;
}

function vehicle(): LiveVehicle {
  return {
    id: 'listing-suv',
    vin: '1FTEW1EP5MFA00001',
    year: 2022,
    make: 'Toyota',
    model: 'RAV4',
    trim: 'XLE',
    condition: 'used',
    price: 28995,
    miles: 21000,
    bodyType: 'SUV',
    primaryPhotoUrl: 'https://cdn.example.com/rav4.jpg',
    photoUrls: ['https://cdn.example.com/rav4.jpg'],
    location: {
      latitude: 35.01,
      longitude: -80.95,
      dealerName: 'Secret Motors',
      dealerCity: 'Fort Mill',
      dealerState: 'SC',
      dealerPhone: '803-555-0199',
      email: 'sales@secret.test',
    } as LiveVehicle['location'],
  };
}

function requestFor(body: unknown): Request {
  return new Request('https://api.drevvy.com/api/consumer/ask', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer shopper-jwt',
      'x-vercel-forwarded-for': '203.0.113.10',
      'x-forwarded-for': '203.0.113.10',
    },
    body: JSON.stringify(body),
  });
}

type AskJson = {
  reply?: string;
  conversationId?: string;
  filters?: Record<string, string | number>;
  listings?: unknown[];
  total?: number;
  success?: boolean;
  error?: { code?: string; message?: string };
};

async function ask(userId: string, body: Record<string, unknown>, overrides: AskHandlerDeps = {}) {
  const calls: LiveSearchFilters[] = [];
  const places: string[] = [];
  const points: Array<{ latitude: number; longitude: number }> = [];
  const deps: AskHandlerDeps = {
    requireAuth: async () => ({ userId }),
    dealerLookup: async () => false,
    store: new MemoryRateLimitStore(),
    env: {
      NODE_ENV: 'test',
      SUPABASE_JWT_SECRET: SIGNING,
      DREVVY_IP_HASH_PEPPER: 'test-ip-pepper',
    },
    nowMs: NOW,
    uuid: nextConvo,
    geocode: async (text: string) => {
      places.push(text);
      return { raw: text, lat: 35.01, lng: -80.95, source: 'geocode' };
    },
    resolveCanonical: async (filters: CanonicalFilters) => ({ canonicalFilters: filters }),
    search: async (params) => {
      calls.push({ ...(params.filters ?? {}) });
      points.push({ latitude: params.latitude, longitude: params.longitude });
      return { vehicles: [vehicle()], numFound: 3 };
    },
    log: () => undefined,
    origin: 'https://api.drevvy.com',
    ...overrides,
  };
  const response = await handleConsumerAsk(requestFor(body), deps);
  const json = await response.json() as AskJson;
  return { status: response.status, json, calls, places, points };
}

function parsed(filters: ParsedFilters, explicitFields = Object.keys(filters)): ParseOpenAIResult {
  return { filters, explicitFields, confidence: 0.7 };
}

function assertOk(json: AskJson) {
  assert.deepEqual(Object.keys(json).sort(), ['appliedFilters', 'conversationId', 'filters', 'listings', 'reply', 'total']);
  assert.equal(typeof json.reply, 'string');
  assert.equal(typeof json.conversationId, 'string');
  assert.equal(typeof json.total, 'number');
  assert.ok(Array.isArray(json.listings));
}

test('multi-turn Ask filter carry-over', { concurrency: false }, async (t) => {
  await t.test('narrows a hybrid SUV search when the client echoes previousFilters', async () => {
    const echoed = await ask(nextUser(), { message: HYBRID, ...GPS });
    assert.equal(echoed.status, 200);
    assertOk(echoed.json);
    assert.deepEqual(echoed.json.filters, {
      bodyType: 'SUV',
      powertrainType: 'HEV',
      maxPrice: 40000,
    });
    assert.deepEqual(echoed.calls[0], echoed.json.filters);

    const follow = await ask(nextUser(), {
      message: NARROW,
      ...GPS,
      previousFilters: echoed.json.filters,
    });
    assert.equal(follow.status, 200);
    assertOk(follow.json);
    assert.deepEqual(follow.calls[0], NARROWED);
    assert.deepEqual(follow.json.filters, NARROWED);
    assert.equal(follow.calls[0]?.powertrainType, 'HEV');
    assert.equal(follow.calls[0]?.bodyType, 'SUV');
    assert.equal(follow.calls[0]?.maxPrice, 30000);
    assert.equal(follow.calls[0]?.maxMiles, 40000);
  });

  await t.test('a warm conversation id carries the same filters as an echoed previousFilters', async () => {
    const user = nextUser();
    const first = await ask(user, { message: HYBRID, ...GPS });
    assert.equal(first.status, 200);
    const second = await ask(user, {
      message: NARROW,
      ...GPS,
      conversationId: first.json.conversationId,
    });
    assert.equal(second.status, 200);
    assertOk(second.json);
    assert.equal(second.json.conversationId, first.json.conversationId);
    assert.deepEqual(second.calls[0], NARROWED);
    assert.deepEqual(second.json.filters, NARROWED);
    assert.equal(JSON.stringify(second.json.filters).includes('HEV'), true);
    assert.equal(second.calls[0]?.powertrainType, 'HEV');
    assert.equal(second.calls[0]?.bodyType, 'SUV');
    assert.equal(second.calls[0]?.maxPrice, 30000);
    assert.equal(second.calls[0]?.maxMiles, 40000);
  });

  await t.test('start over drops carried hybrid, SUV, price, and miles filters', async () => {
    const prior: AskCarriedFilters = {
      ...NARROWED,
      maxPrice: 40000,
    };
    const echoed = await ask(nextUser(), {
      message: RESET,
      ...GPS,
      previousFilters: prior,
    });
    assert.equal(echoed.status, 200);
    assert.deepEqual(echoed.calls[0], { make: 'Honda', model: 'Civic' });
    assert.deepEqual(echoed.json.filters, { make: 'Honda', model: 'Civic' });

    const user = nextUser();
    const first = await ask(user, { message: HYBRID, ...GPS });
    const second = await ask(user, {
      message: RESET,
      ...GPS,
      conversationId: first.json.conversationId,
    });
    assert.equal(second.status, 200);
    assert.deepEqual(second.calls[0], { make: 'Honda', model: 'Civic' });
  });

  await t.test('a reset or vehicle pivot keeps pickup trucks and drops the previous search', async () => {
    const prior: AskCarriedFilters = { ...NARROWED };
    const pickup: LiveSearchFilters = { bodyType: 'Pickup', maxPrice: 35000 };

    const startOver = await ask(nextUser(), {
      message: 'Start over, show me pickup trucks under $35,000',
      ...GPS,
      previousFilters: prior,
    });
    assert.equal(startOver.status, 200);
    assert.deepEqual(startOver.calls[0], pickup);
    assert.equal(startOver.calls[0]?.powertrainType, undefined);
    assert.equal(startOver.calls[0]?.maxMiles, undefined);
    assert.equal(startOver.json.filters?.bodyType, 'Pickup');
    assert.equal(startOver.json.filters?.maxPrice, 35000);

    let parsedMessage = '';
    const modelSaidTruck = await ask(nextUser(), {
      message: 'Start over, show me pickup trucks under $35,000',
      ...GPS,
      previousFilters: prior,
    }, {
      parse: async (message) => {
        parsedMessage = message;
        return {
          filters: { bodyType: 'Truck', maxPrice: 35000 },
          explicitFields: ['bodyType', 'maxPrice'],
          confidence: 0.8,
        };
      },
    });
    assert.equal(parsedMessage, 'show me pickup trucks under $35,000');
    assert.equal(modelSaidTruck.status, 200);
    assert.deepEqual(modelSaidTruck.calls[0], pickup);
    assert.equal(modelSaidTruck.calls[0]?.powertrainType, undefined);
    assert.equal(modelSaidTruck.calls[0]?.maxMiles, undefined);

    const freshSearch = await ask(nextUser(), {
      message: 'New search: show me pickup trucks under $35,000',
      ...GPS,
      previousFilters: prior,
    });
    assert.equal(freshSearch.status, 200);
    assert.deepEqual(freshSearch.calls[0], pickup);
    assert.equal(freshSearch.calls[0]?.condition, undefined);

    const actually = await ask(nextUser(), {
      message: 'Actually show me pickup trucks under $35,000',
      ...GPS,
      previousFilters: prior,
    });
    assert.equal(actually.status, 200);
    assert.deepEqual(actually.calls[0], pickup);
    assert.equal(actually.calls[0]?.powertrainType, undefined);
    assert.equal(actually.calls[0]?.bodyType, 'Pickup');
    assert.equal(actually.calls[0]?.maxPrice, 35000);
    assert.equal(actually.calls[0]?.maxMiles, undefined);

    const tighten = await ask(nextUser(), {
      message: 'Actually make it under $28,000',
      ...GPS,
      previousFilters: prior,
    });
    assert.equal(tighten.status, 200);
    assert.deepEqual(tighten.calls[0], {
      bodyType: 'SUV',
      powertrainType: 'HEV',
      maxPrice: 28000,
      maxMiles: 40000,
    });

    const showCheaper = await ask(nextUser(), {
      message: 'Actually show me under $28,000',
      ...GPS,
      previousFilters: prior,
    });
    assert.equal(showCheaper.status, 200);
    assert.deepEqual(showCheaper.calls[0], {
      bodyType: 'SUV',
      powertrainType: 'HEV',
      maxPrice: 28000,
      maxMiles: 40000,
    });

    const justPrice = await ask(nextUser(), {
      message: 'actually under $28,000',
      ...GPS,
      previousFilters: prior,
    });
    assert.equal(justPrice.status, 200);
    assert.deepEqual(justPrice.calls[0], {
      bodyType: 'SUV',
      powertrainType: 'HEV',
      maxPrice: 28000,
      maxMiles: 40000,
    });

    assert.equal(messageForAskParse('Start over, show me pickup trucks under $35,000'), 'show me pickup trucks under $35,000');
    assert.equal(messageForAskParse('New search: show me pickup trucks under $35,000'), 'show me pickup trucks under $35,000');
    assert.equal(messageForAskParse('Reset, show me pickup trucks under $35,000'), 'show me pickup trucks under $35,000');
    assert.equal(messageForAskParse('From scratch, show me pickup trucks under $35,000'), 'show me pickup trucks under $35,000');
    assert.equal(messageForAskParse('please start over, show me trucks'), 'show me trucks');
    assert.equal(messageForAskParse('start over'), 'start over');
    assert.equal(messageForAskParse('please reset'), 'please reset');

    for (const message of [
      'Actually show me pickup trucks under $35,000',
      'Instead show me pickup trucks',
      'Switch to trucks',
      'Never mind, show me pickups',
      'never mind show me a Honda Civic',
    ]) {
      assert.equal(messageResetsAskFilters(message), true, message);
    }
    for (const message of [
      'Actually make it under $28,000',
      'actually under $28,000',
      'Actually show me under $28,000',
      'narrow that to under $30,000 with under 40,000 miles',
      NARROW,
    ]) {
      assert.equal(messageResetsAskFilters(message), false, message);
    }
  });

  await t.test('a new make, body, or powertrain clears the conflicting prior fields', async () => {
    const prior: AskCarriedFilters = {
      make: 'Toyota',
      model: 'RAV4',
      trim: 'XLE',
      bodyType: 'SUV',
      powertrainType: 'HEV',
      fuelType: 'Diesel',
      maxPrice: 40000,
    };

    const honda = await ask(nextUser(), {
      message: 'Show me a Honda',
      ...GPS,
      previousFilters: prior,
    });
    assert.equal(honda.status, 200);
    assert.deepEqual(honda.calls[0], {
      make: 'Honda',
      bodyType: 'SUV',
      powertrainType: 'HEV',
      fuelType: 'Diesel',
      maxPrice: 40000,
    });

    const sedans = await ask(nextUser(), {
      message: 'sedans',
      ...GPS,
      previousFilters: prior,
    });
    assert.equal(sedans.status, 200);
    assert.deepEqual(sedans.calls[0], {
      make: 'Toyota',
      bodyType: 'Sedan',
      powertrainType: 'HEV',
      fuelType: 'Diesel',
      maxPrice: 40000,
    });

    const electric = await ask(nextUser(), {
      message: 'electric',
      ...GPS,
      previousFilters: prior,
    });
    assert.equal(electric.status, 200);
    assert.deepEqual(electric.calls[0], {
      make: 'Toyota',
      model: 'RAV4',
      trim: 'XLE',
      bodyType: 'SUV',
      powertrainType: 'BEV',
      maxPrice: 40000,
    });
    const diesel = await ask(nextUser(), {
      message: 'diesel trucks',
      ...GPS,
      previousFilters: {
        make: 'Toyota',
        model: 'RAV4',
        trim: 'XLE',
        bodyType: 'SUV',
        powertrainType: 'HEV',
        maxPrice: 40000,
      },
    });
    assert.equal(diesel.status, 200);
    assert.deepEqual(diesel.calls[0], {
      make: 'Toyota',
      bodyType: 'Pickup',
      fuelType: 'Diesel',
      maxPrice: 40000,
    });

    const inferred = await ask(nextUser(), {
      message: 'Civic',
      ...GPS,
      previousFilters: { make: 'Toyota', model: 'Camry', trim: 'XLE', powertrainType: 'HEV' },
    }, {
      parse: async () => ({
        filters: { model: 'Civic' },
        explicitFields: ['model'],
        confidence: 0.8,
      }),
    });
    assert.equal(inferred.status, 200);
    assert.deepEqual(inferred.calls[0], { make: 'Honda', model: 'Civic', powertrainType: 'HEV' });
  });

  await t.test('malformed previousFilters are rejected or stripped before search', async () => {
    const user = nextUser();
    const shapes: unknown[] = [[], 'HEV', 12, null];
    for (const previousFilters of shapes) {
      const rejected = await ask(user, { message: NARROW, ...GPS, previousFilters: previousFilters as never });
      assert.equal(rejected.status, 400, JSON.stringify(previousFilters));
      assert.equal(rejected.json.success, false);
      assert.equal(rejected.json.error?.code, 'invalid_request');
      assert.equal(rejected.calls.length, 0);
    }

    const unknown = await ask(user, { message: NARROW, ...GPS, note: 'keep this' });
    assert.equal(unknown.status, 400);
    assert.equal(unknown.json.error?.code, 'invalid_request');
    assert.match(unknown.json.error?.message ?? '', /previous filters/i);
    assert.equal(unknown.calls.length, 0);

    const dirty = await ask(user, {
      message: 'under $20,000',
      ...GPS,
      previousFilters: {
        make: 'Ford',
        model: 'F-150',
        trim: 'XLT',
        bodyType: 'Truck',
        powertrainType: 'HYBRID',
        fuelType: 'gasoline',
        condition: 'Used',
        exteriorColor: 'Red',
        year: 1980,
        minYear: 1800,
        maxYear: 9999,
        minPrice: -1,
        maxPrice: 900_000,
        maxMiles: -5,
        seatingCapacity: 40,
        location: '123 Main Street',
        evil: 'drop table',
        __proto__: { admin: true },
      },
    });
    assert.equal(dirty.status, 200);
    assert.deepEqual(dirty.calls[0], {
      make: 'Ford',
      model: 'F-150',
      trim: 'XLT',
      exteriorColor: 'Red',
      maxPrice: 20000,
    });
    const serialized = JSON.stringify(dirty.json);
    assert.equal(serialized.includes('Main Street'), false);
    assert.equal(serialized.includes('drop table'), false);
    assert.equal(serialized.includes('HYBRID'), false);
    assert.equal(serialized.includes('admin'), false);
  });

  await t.test('previousFilters win over a warm cache, and an empty object does not fall through', async () => {
    const user = nextUser();
    const first = await ask(user, { message: HYBRID, ...GPS });
    assert.equal(first.status, 200);
    const echoed = await ask(user, {
      message: 'under $20,000',
      ...GPS,
      conversationId: first.json.conversationId,
      previousFilters: { make: 'Honda', model: 'Civic' },
    });
    assert.equal(echoed.status, 200);
    assert.deepEqual(echoed.calls[0], { make: 'Honda', model: 'Civic', maxPrice: 20000 });

    const emptied = await ask(user, {
      message: 'under $20,000',
      ...GPS,
      conversationId: first.json.conversationId,
      previousFilters: {},
    });
    assert.equal(emptied.status, 200);
    assert.deepEqual(emptied.calls[0], { maxPrice: 20000 });
  });

  await t.test('carried location yields to a ZIP or GPS and otherwise stays', async () => {
    const prior = {
      location: 'Fort Mill, SC',
      powertrainType: 'HEV',
      bodyType: 'SUV',
      maxPrice: 40000,
    };
    const carried = await ask(nextUser(), {
      message: NARROW,
      previousFilters: prior,
    });
    assert.equal(carried.status, 200);
    assert.deepEqual(carried.places, ['Fort Mill, SC']);
    assert.equal(carried.json.filters?.location, 'Fort Mill, SC');
    assert.equal(carried.calls[0]?.powertrainType, 'HEV');
    assert.equal(carried.calls[0]?.maxPrice, 30000);
    assert.equal(carried.calls[0]?.maxMiles, 40000);

    const zipped = await ask(nextUser(), {
      message: NARROW,
      zip: '29708',
      previousFilters: { ...prior, location: 'Charlotte, NC' },
    });
    assert.equal(zipped.status, 200);
    assert.deepEqual(zipped.places, ['29708']);
    assert.equal(zipped.json.filters?.location, '29708');
    assert.equal(JSON.stringify(zipped.json.filters).includes('Charlotte'), false);

    const gps = await ask(nextUser(), {
      message: NARROW,
      ...GPS,
      previousFilters: { ...prior, location: 'Charlotte, NC' },
    });
    assert.equal(gps.status, 200);
    assert.equal(gps.json.filters?.location, undefined);
    assert.deepEqual(gps.points[0], { latitude: 35.01, longitude: -80.95 });
    assert.equal(gps.calls[0]?.bodyType, 'SUV');
    assert.equal(JSON.stringify(gps.json.filters).includes('Charlotte'), false);
  });

  await t.test('another shopper cannot read a conversation cache, and a bad id does not', async () => {
    const owner = nextUser();
    const first = await ask(owner, { message: HYBRID, ...GPS });
    assert.equal(first.status, 200);
    const conversationId = first.json.conversationId ?? '';
    assert.equal(readAskFilterCache(owner, conversationId, NOW)?.powertrainType, 'HEV');

    const other = await ask(nextUser(), {
      message: 'under $20,000',
      ...GPS,
      conversationId,
    });
    assert.equal(other.status, 403);
    assert.equal(other.json.error?.code, 'conversation_forbidden');
    assert.equal(other.calls.length, 0);
    assert.equal(readAskFilterCache(owner, conversationId, NOW)?.powertrainType, 'HEV');

    const stranger = await ask(nextUser(), { message: 'under $20,000', ...GPS });
    assert.equal(stranger.status, 200);
    assert.deepEqual(stranger.calls[0], { maxPrice: 20000 });

    const replaced = await ask(owner, {
      message: 'under $20,000',
      ...GPS,
      conversationId: 'not-a-uuid',
    });
    assert.equal(replaced.status, 200);
    assert.deepEqual(replaced.calls[0], { maxPrice: 20000 });
    assert.notEqual(replaced.json.conversationId, conversationId);
    assert.equal(readAskFilterCache(owner, conversationId, NOW)?.powertrainType, 'HEV');
  });

  await t.test('a failed ask does not replace the cached filters', async () => {
    const user = nextUser();
    const first = await ask(user, { message: HYBRID, ...GPS });
    assert.equal(first.status, 200);
    const conversationId = first.json.conversationId ?? '';

    const failed = await ask(user, {
      message: 'Model 3',
      ...GPS,
      conversationId,
    }, {
      parse: async () => ({
        filters: { make: 'Tesla', model: 'Model 3' },
        explicitFields: ['make', 'model'],
        confidence: 0.9,
      }),
      search: async () => ({ vehicles: [], numFound: 0, upstreamFailed: true }),
    });
    assert.equal(failed.status, 503);
    assert.equal(failed.json.error?.code, 'ask_unavailable');
    assert.equal(readAskFilterCache(user, conversationId, NOW)?.powertrainType, 'HEV');
    assert.equal(readAskFilterCache(user, conversationId, NOW)?.make, undefined);

    const again = await ask(user, {
      message: NARROW,
      ...GPS,
      conversationId,
    });
    assert.equal(again.status, 200);
    assert.deepEqual(again.calls[0], NARROWED);
  });

  await t.test('the conversation cache expires on the ask clock', async () => {
    const expiredUser = nextUser();
    const first = await ask(expiredUser, { message: HYBRID, ...GPS });
    assert.equal(first.status, 200);
    const expired = await ask(expiredUser, {
      message: NARROW,
      ...GPS,
      conversationId: first.json.conversationId,
    }, { nowMs: NOW + ASK_FILTER_CACHE_TTL_MS });
    assert.equal(expired.status, 200);
    assert.deepEqual(expired.calls[0], { maxPrice: 30000, maxMiles: 40000 });

    const user = nextUser();
    const fresh = await ask(user, { message: HYBRID, ...GPS });
    assert.equal(fresh.status, 200);
    const still = await ask(user, {
      message: NARROW,
      ...GPS,
      conversationId: fresh.json.conversationId,
    }, { nowMs: NOW + ASK_FILTER_CACHE_TTL_MS - 1 });
    assert.equal(still.status, 200);
    assert.deepEqual(still.calls[0], NARROWED);
  });

  await t.test('merge resets, switches, and keeps untouched fields', async () => {
    for (const message of [
      'start over',
      'Start over, show me Honda Civics',
      'new search',
      'please reset',
      'forget that',
      'forget it',
      'scratch that',
      'clear filters',
      'clear the filters',
      'clear my filters',
      'from scratch',
      'start from scratch',
      'start again',
      'start fresh',
    ]) {
      assert.equal(messageResetsAskFilters(message), true, message);
    }
    for (const message of ['preset the budget', 'hybrid SUVs under 40k', 'show me Honda Civics', NARROW]) {
      assert.equal(messageResetsAskFilters(message), false, message);
    }

    const prior: AskCarriedFilters = {
      make: 'Toyota',
      model: 'Camry',
      trim: 'XLE',
      bodyType: 'SUV',
      powertrainType: 'HEV',
      fuelType: 'Diesel',
      minPrice: 10000,
      maxPrice: 40000,
      maxMiles: 80000,
      year: 2019,
      exteriorColor: 'Red',
      seatingCapacity: 5,
      condition: 'used',
      location: 'Charlotte, NC',
    };
    const reset = mergeAskTurn({
      message: RESET,
      current: parsed({ make: 'Honda', model: 'Civic' }),
      prior,
      requestHasLocation: false,
    });
    assert.deepEqual(reset.filters, { make: 'Honda', model: 'Civic' });

    const sameMake = mergeAskTurn({
      message: 'toyota',
      current: parsed({ make: 'toyota' }),
      prior: { make: 'Toyota', model: 'RAV4', trim: 'XLE' },
      requestHasLocation: false,
    });
    assert.equal(sameMake.filters.model, 'RAV4');
    assert.equal(sameMake.filters.trim, 'XLE');

    const year = mergeAskTurn({
      message: '2020',
      current: parsed({ year: 2020 }),
      prior: { minYear: 2018, maxYear: 2022, make: 'Honda' },
      requestHasLocation: true,
    });
    assert.equal(year.filters.year, 2020);
    assert.equal(year.filters.minYear, undefined);
    assert.equal(year.filters.maxYear, undefined);
    assert.equal(year.filters.make, 'Honda');

    const range = mergeAskTurn({
      message: '2021 or newer',
      current: parsed({ minYear: 2021 }),
      prior: { year: 2019, maxYear: 2024, make: 'Honda' },
      requestHasLocation: true,
    });
    assert.equal(range.filters.year, undefined);
    assert.equal(range.filters.minYear, 2021);
    assert.equal(range.filters.maxYear, 2024);

    const carriedPlace = mergeAskTurn({
      message: 'under 30k',
      current: parsed({ maxPrice: 30000 }),
      prior: { location: 'Fort Mill, SC', powertrainType: 'HEV' },
      requestHasLocation: false,
    });
    assert.equal(carriedPlace.filters.locationText, 'Fort Mill, SC');
    assert.equal(carriedPlace.explicitFields.includes('locationText'), true);
    assert.equal(carriedPlace.explicitFields.includes('powertrainType'), true);

    const gps = mergeAskTurn({
      message: 'under 30k',
      current: parsed({ maxPrice: 30000 }),
      prior: { location: 'Charlotte, NC' },
      requestHasLocation: true,
    });
    assert.equal(gps.filters.locationText, undefined);

    const narrowed = mergeAskTurn({
      message: NARROW,
      current: parsed({ maxPrice: 30000, maxMiles: 40000 }),
      prior: { powertrainType: 'HEV', bodyType: 'SUV', maxPrice: 40000, exteriorColor: 'Blue', seatingCapacity: 7 },
      requestHasLocation: true,
    });
    assert.equal(narrowed.filters.powertrainType, 'HEV');
    assert.equal(narrowed.filters.bodyType, 'SUV');
    assert.equal(narrowed.filters.maxPrice, 30000);
    assert.equal(narrowed.filters.maxMiles, 40000);
    assert.equal(narrowed.filters.exteriorColor, 'Blue');
    assert.equal(narrowed.filters.seatingCapacity, 7);
    assert.equal(narrowed.explicitFields.includes('seatingCapacity'), true);
    assert.equal(prior.model, 'Camry');

    const guarded = applyAskFilterGuards(mergeAskTurn({
      message: 'ford',
      current: parsed({ make: 'Ford, Truck', maxPrice: 30000 }),
      prior: { powertrainType: 'HEV', bodyType: 'SUV', maxPrice: 40000 },
      requestHasLocation: true,
    }));
    assert.equal(guarded.filters.make, undefined);
    assert.equal(guarded.filters.powertrainType, 'HEV');
    assert.equal(guarded.filters.bodyType, 'SUV');
    assert.equal(guarded.filters.maxPrice, 30000);
    assert.equal(guarded.explicitFields.includes('make'), false);
    assert.equal(guarded.explicitFields.includes('powertrainType'), true);
  });

  await t.test('sanitize keeps allowlisted values and drops everything else', async () => {
    const clean = sanitizeCarriedAskFilters({
      make: ' Ford ',
      model: 'F-150',
      trim: 'XLT',
      bodyType: 'SUV',
      powertrainType: 'HEV',
      fuelType: 'Diesel',
      condition: 'used',
      exteriorColor: ' Red ',
      year: 2020,
      minPrice: 10000,
      maxPrice: 40000,
      maxMiles: 40000,
      seatingCapacity: 7,
      location: 'jane@example.com near 29708',
      evil: 'drop table',
    });
    assert.deepEqual(clean, {
      make: 'Ford',
      model: 'F-150',
      trim: 'XLT',
      bodyType: 'SUV',
      powertrainType: 'HEV',
      fuelType: 'Diesel',
      condition: 'used',
      exteriorColor: 'Red',
      year: 2020,
      minPrice: 10000,
      maxPrice: 40000,
      maxMiles: 40000,
      seatingCapacity: 7,
      location: '29708',
    });

    const dirty = sanitizeCarriedAskFilters({
      make: 'Ford, Truck',
      model: 12,
      bodyType: 'Truck',
      powertrainType: 'hev',
      fuelType: 'gasoline',
      condition: 'Used',
      exteriorColor: '<script>',
      year: 1980,
      maxPrice: 900_000,
      maxMiles: Number.POSITIVE_INFINITY,
      seatingCapacity: 7.5,
      location: '123 Main Street',
      note: 'nope',
    });
    assert.deepEqual(dirty, {});
    assert.equal(sanitizeCarriedAskFilters({ seatingCapacity: 1 }).seatingCapacity, 1);
    assert.equal(sanitizeCarriedAskFilters({ seatingCapacity: 15 }).seatingCapacity, 15);
    assert.equal(sanitizeCarriedAskFilters({ seatingCapacity: 0 }).seatingCapacity, undefined);
    assert.equal(sanitizeCarriedAskFilters({ seatingCapacity: 16 }).seatingCapacity, undefined);
    assert.deepEqual(sanitizeCarriedAskFilters([]), {});
  });

  await t.test('the filter cache is hashed, isolated, copied, capped, and expired', async () => {
    assert.equal(ASK_FILTER_CACHE_MAX, 2_000);
    assert.equal(ASK_FILTER_CACHE_TTL_MS, 30 * 60 * 1000);

    const user = '11111111-2222-4333-8444-555555555555';
    const conversationId = `aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.${'ab'.repeat(32)}`;
    const key = askFilterCacheKey(user, conversationId);
    assert.equal(key, createHash('sha256').update(`${user}:${conversationId}`).digest('hex'));
    assert.equal(key.includes(user), false);
    assert.equal(key.includes(conversationId), false);

    const cache = createAskFilterCache({ max: 3, ttlMs: 1_000 });
    const filters: Record<string, string | number> = { make: 'Ford', maxPrice: 10, evil: 'nope' };
    cache.write(user, conversationId, filters, 0);
    filters.make = 'Changed';
    assert.deepEqual(cache.read(user, conversationId, 0), { make: 'Ford', maxPrice: 10 });
    const peeked = cache.read(user, conversationId, 0);
    if (peeked) peeked.make = 'Mutated';
    assert.equal(cache.read(user, conversationId, 0)?.make, 'Ford');
    for (const stored of cache.keys()) {
      assert.match(stored, /^[0-9a-f]{64}$/);
      assert.equal(stored.includes('.'), false);
      assert.equal(stored.includes(user), false);
    }

    cache.write('user-a', 'same', { powertrainType: 'HEV', bodyType: 'SUV' }, 0);
    cache.write('user-b', 'same', { make: 'Honda' }, 0);
    assert.equal(cache.read('user-a', 'same', 0)?.powertrainType, 'HEV');
    assert.equal(cache.read('user-a', 'same', 0)?.make, undefined);
    assert.equal(cache.read('user-b', 'same', 0)?.make, 'Honda');
    assert.equal(cache.read('user-b', 'same', 0)?.powertrainType, undefined);

    const lru = createAskFilterCache({ max: 3, ttlMs: 1_000 });
    lru.write('user-a', 'a', { make: 'A' }, 0);
    lru.write('user-a', 'b', { make: 'B' }, 0);
    lru.write('user-a', 'c', { make: 'C' }, 0);
    assert.equal(lru.read('user-a', 'a', 0)?.make, 'A');
    lru.write('user-a', 'd', { make: 'D' }, 0);
    assert.equal(lru.read('user-a', 'b', 0), undefined);
    assert.equal(lru.read('user-a', 'a', 0)?.make, 'A');
    assert.equal(lru.read('user-a', 'c', 0)?.make, 'C');
    assert.equal(lru.read('user-a', 'd', 0)?.make, 'D');
    assert.equal(lru.size(), 3);

    const expiring = createAskFilterCache({ max: 2, ttlMs: 1_000 });
    expiring.write('user', 'old', { make: 'Old' }, 0);
    assert.equal(expiring.read('user', 'old', 999)?.make, 'Old');
    assert.equal(expiring.read('user', 'old', 1_000), undefined);
    expiring.write('user', 'a', { make: 'A' }, 0);
    expiring.write('user', 'b', { make: 'B' }, 0);
    expiring.write('user', 'c', { make: 'C' }, 1_000);
    assert.equal(expiring.size(), 1);
    assert.equal(expiring.read('user', 'c', 1_000)?.make, 'C');
    assert.equal(expiring.read('user', 'a', 1_000), undefined);

    const bounded = createAskFilterCache();
    for (let i = 0; i <= ASK_FILTER_CACHE_MAX; i += 1) {
      bounded.write('bounded-user', `conversation-${i}`, { maxPrice: i + 1 }, 0);
    }
    assert.equal(bounded.size(), ASK_FILTER_CACHE_MAX);
    assert.equal(bounded.read('bounded-user', 'conversation-0', 0), undefined);
    assert.equal(bounded.read('bounded-user', `conversation-${ASK_FILTER_CACHE_MAX}`, 0)?.maxPrice, ASK_FILTER_CACHE_MAX + 1);

    const cacheUser = nextUser();
    writeAskFilterCache(cacheUser, 'reset-me', { make: 'Ford' }, NOW);
    assert.equal(readAskFilterCache(cacheUser, 'reset-me', NOW)?.make, 'Ford');
    resetAskFilterCacheForTests();
    assert.equal(readAskFilterCache(cacheUser, 'reset-me', NOW), undefined);
    for (const stored of askFilterCacheKeysForTests()) {
      assert.match(stored, /^[0-9a-f]{64}$/);
    }

    const askSource = readFileSync(join(HERE, 'ask.ts'), 'utf8');
    const contextSource = readFileSync(join(HERE, 'ask-context.ts'), 'utf8');
    assert.equal(askSource.includes('.insert('), false);
    assert.equal(askSource.includes('.upsert('), false);
    assert.equal(askSource.includes('.delete('), false);
    assert.match(askSource, /applyAskFilterGuards\(mergeAskTurn\(/);
    const secretAt = askSource.indexOf('payloadContainsSecret');
    const writeAt = askSource.indexOf('writeAskFilterCache(');
    assert.ok(secretAt >= 0 && writeAt > secretAt);
    assert.equal(contextSource.includes('supabase'), false);
    assert.equal(contextSource.includes('process.env'), false);
    assert.match(contextSource, /createHash\('sha256'\)/);
    assert.match(contextSource, /ASK_FILTER_CACHE_MAX = 2_000/);
    assert.match(contextSource, /ASK_FILTER_CACHE_TTL_MS = 30 \* 60 \* 1000/);
  });
});
