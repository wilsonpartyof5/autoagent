/**
 * MarketCheck call counts for one Ask.
 * Common lexicon vehicles stay on the search call. An unknown word may take
 * one facet lookup on a cold cache, then only the search while that list is warm.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { resetMarketCheckCacheForTests } from '@/lib/marketcheck/cache-policy';
import { MemoryRateLimitStore } from '@/lib/public-discover/rate-limit';
import { facetValueCacheKey, resolveCanonicalFilters } from '@/lib/query/resolve-canonical-filters';

import { handleConsumerAsk, type AskHandlerDeps } from './ask';

const USER = '11111111-2222-4333-8444-555555555555';

function facetResponse(facets: Record<string, Array<{ item: string; count: number }>>): Response {
  return new Response(JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    result: {
      content: [{
        type: 'text',
        text: JSON.stringify({ data: { facets } }),
      }],
    },
  }), { status: 200, headers: { 'content-type': 'application/json' } });
}

function installFacetFetch(facets: Record<string, Array<{ item: string; count: number }>>) {
  const calls: Array<Record<string, unknown>> = [];
  const original = globalThis.fetch;
  process.env.MARKETCHECK_API_KEY = 'test-marketcheck-key';
  delete process.env.OPENAI_API_KEY;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { params?: { arguments?: Record<string, unknown> } };
    calls.push(body.params?.arguments ?? {});
    return facetResponse(facets);
  }) as typeof fetch;
  return {
    calls,
    restore() {
      globalThis.fetch = original;
      delete process.env.MARKETCHECK_API_KEY;
    },
  };
}

test('facet cache keys are facet names and an optional make, never a coordinate', () => {
  assert.equal(facetValueCacheKey(['model', 'body_type'], 'Honda'), 'body_type,model|make:Honda');
  assert.equal(facetValueCacheKey(['make']), 'make');
  assert.equal(facetValueCacheKey(['model'], 'Honda').includes('35'), false);
  assert.equal(facetValueCacheKey(['model'], 'Honda').includes('latitude'), false);
});

test('a catalog make and model resolve with no facet lookup', async () => {
  resetMarketCheckCacheForTests();
  const facet = installFacetFetch({ model: [{ item: 'CAMRY', count: 4 }] });
  try {
    const resolved = await resolveCanonicalFilters(
      { make: 'Toyota', model: 'Camry', bodyType: 'Sedan', powertrainType: 'HEV' },
      { latitude: 35.01, longitude: -80.95, radiusMiles: 25, quiet: true },
    );
    assert.equal(facet.calls.length, 0);
    assert.equal(resolved.canonicalFilters.make, 'Toyota');
    assert.equal(resolved.canonicalFilters.model, 'Camry');
    assert.equal(resolved.canonicalFilters.bodyType, 'Sedan');
    assert.equal(resolved.canonicalFilters.powertrainType, 'HEV');
    assert.equal(resolved.meta.facetSource, 'lexicon');
    assert.equal(resolved.meta.facetCalls, 0);
    assert.equal(resolved.meta.fields.model?.source, 'direct');
  } finally {
    facet.restore();
    resetMarketCheckCacheForTests();
  }
});

test('a non-exact model still direct-matches the facet string, then the list is reused', async () => {
  resetMarketCheckCacheForTests();
  const facet = installFacetFetch({
    model: [{ item: 'Camry', count: 20 }, { item: 'Corolla', count: 10 }],
  });
  try {
    const first = await resolveCanonicalFilters(
      { make: 'Honda', model: 'camry' },
      { latitude: 35.01, longitude: -80.95, radiusMiles: 25, quiet: true },
    );
    assert.equal(facet.calls.length, 1);
    assert.equal(facet.calls[0]?.rows, 1);
    assert.equal(facet.calls[0]?.make, 'Honda');
    assert.equal(facet.calls[0]?.facets, 'model|0|60');
    assert.equal(facet.calls[0]?.latitude, 35.01);
    assert.equal(first.canonicalFilters.model, 'Camry');
    assert.equal(first.canonicalFilters.make, 'Honda');
    assert.equal(first.meta.facetCalls, 1);
    assert.equal(first.meta.fields.model?.source, 'direct');

    const second = await resolveCanonicalFilters(
      { make: 'Honda', model: 'camry' },
      { latitude: 40.71, longitude: -74.0, radiusMiles: 10, quiet: true },
    );
    assert.equal(facet.calls.length, 1);
    assert.equal(second.canonicalFilters.model, 'Camry');
    assert.equal(second.meta.facetSource, 'cache');
    assert.equal(second.meta.facetCalls, 0);
  } finally {
    facet.restore();
    resetMarketCheckCacheForTests();
  }
});

test('an unknown make and model share one cold facet lookup', async () => {
  resetMarketCheckCacheForTests();
  const facet = installFacetFetch({
    make: [{ item: 'Toyota', count: 30 }],
    model: [{ item: 'Camry', count: 12 }],
  });
  try {
    const resolved = await resolveCanonicalFilters(
      { make: 'Koenigsegg', model: 'Gemera' },
      { latitude: 35.01, longitude: -80.95, radiusMiles: 25, quiet: true },
    );
    assert.equal(facet.calls.length, 1);
    assert.equal(facet.calls[0]?.make, undefined);
    assert.equal(String(facet.calls[0]?.facets).includes('make'), true);
    assert.equal(String(facet.calls[0]?.facets).includes('model'), true);
    assert.equal(resolved.canonicalFilters.make, 'Koenigsegg');
    assert.equal(resolved.canonicalFilters.model, 'Gemera');
    assert.equal(resolved.meta.facetCalls, 1);
  } finally {
    facet.restore();
    resetMarketCheckCacheForTests();
  }
});

async function askWith(
  filters: { make?: string; model?: string },
  explicitFields: string[],
): Promise<{ filters: Record<string, unknown>; searches: number; facetCalls: number }> {
  const searches: Array<Record<string, unknown>> = [];
  let facetCalls = 0;
  const deps: AskHandlerDeps = {
    requireAuth: async () => ({ userId: USER }),
    dealerLookup: async () => false,
    store: new MemoryRateLimitStore(),
    env: { NODE_ENV: 'test', SUPABASE_JWT_SECRET: 'test-signing-secret-value', DREVVY_IP_HASH_PEPPER: 'pepper' },
    nowMs: 1_700_000_000_000,
    uuid: () => 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    geocode: async () => null,
    parse: async () => ({ filters, explicitFields, confidence: 0.9 }),
    search: async (params) => {
      searches.push({ ...(params.filters ?? {}) });
      return { vehicles: [], numFound: 0 };
    },
    log: () => undefined,
    origin: 'https://api.drevvy.com',
  };
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    facetCalls += 1;
    return facetResponse({});
  }) as typeof fetch;
  try {
    const response = await handleConsumerAsk(new Request('https://api.drevvy.com/api/consumer/ask', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer shopper-jwt',
        'x-forwarded-for': '203.0.113.40',
      },
      body: JSON.stringify({ message: 'lookup', lat: 35.01, lng: -80.95 }),
    }), deps);
    assert.equal(response.status, 200);
  } finally {
    globalThis.fetch = original;
  }
  return { filters: searches[0] ?? {}, searches: searches.length, facetCalls };
}

test('one Ask is one MarketCheck call for a common vehicle and at most two when the word is unknown', async () => {
  resetMarketCheckCacheForTests();
  const previousKey = process.env.MARKETCHECK_API_KEY;
  const previousOpenAI = process.env.OPENAI_API_KEY;
  process.env.MARKETCHECK_API_KEY = 'test-marketcheck-key';
  delete process.env.OPENAI_API_KEY;
  try {
    const common = await askWith(
      { make: 'Honda', model: 'Civic' },
      ['make', 'model'],
    );
    assert.deepEqual(common.filters, { make: 'Honda', model: 'Civic' });
    assert.equal(common.searches, 1);
    assert.equal(common.facetCalls, 0);
    assert.equal(common.searches + common.facetCalls, 1);

    const unknownModel = await askWith(
      { make: 'Honda', model: 'Frobnitz' },
      ['make', 'model'],
    );
    assert.equal(unknownModel.filters.make, 'Honda');
    assert.equal(unknownModel.filters.model, 'Frobnitz');
    assert.equal(unknownModel.searches, 1);
    assert.equal(unknownModel.facetCalls, 1);
    assert.equal(unknownModel.searches + unknownModel.facetCalls, 2);

    const warm = await askWith(
      { make: 'Honda', model: 'Frobnitz' },
      ['make', 'model'],
    );
    assert.equal(warm.filters.model, 'Frobnitz');
    assert.equal(warm.searches, 1);
    assert.equal(warm.facetCalls, 0);
    assert.equal(warm.searches + warm.facetCalls, 1);

    resetMarketCheckCacheForTests();
    const unknownBoth = await askWith(
      { make: 'Koenigsegg', model: 'Gemera' },
      ['make', 'model'],
    );
    assert.equal(unknownBoth.filters.make, 'Koenigsegg');
    assert.equal(unknownBoth.filters.model, 'Gemera');
    assert.equal(unknownBoth.searches, 1);
    assert.equal(unknownBoth.facetCalls, 1);
    assert.equal(unknownBoth.searches + unknownBoth.facetCalls, 2);
  } finally {
    if (previousKey === undefined) delete process.env.MARKETCHECK_API_KEY;
    else process.env.MARKETCHECK_API_KEY = previousKey;
    if (previousOpenAI === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousOpenAI;
    resetMarketCheckCacheForTests();
  }
});
