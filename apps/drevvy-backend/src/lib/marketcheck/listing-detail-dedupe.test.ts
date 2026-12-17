/**
 * Opening one car from Discover used to call listing_detail twice:
 * the car page and POST /api/consumer/listings/network. Both go through
 * fetchMarketCheckListing, so one id is one paid GET for two minutes.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { MemoryRateLimitStore, type RateLimitStore } from '@/lib/public-discover/rate-limit';
import { lookupListingDealerIdentity } from '@/lib/dealer/rooftop-store';

import { LISTING_DETAIL_DEDUPE_TTL_MS, resetMarketCheckCacheForTests } from './cache-policy';
import { fetchMarketCheckListing } from './listing-car';
import { withListingCarLimits } from './listing-car-limit';
import { getVehicleDetailMcp } from './mcp-adapter';
import { resetMarketCheckUsageForTests } from './usage';

const HERE = dirname(fileURLToPath(import.meta.url));

const LISTING = {
  id: 'open-1',
  vin: '1HGCM82633A004352',
  price: 22000,
  miles: 18000,
  inventory_type: 'used',
  vdp_url: 'https://dealer.example/vdp/open-1',
  build: { year: 2021, make: 'Honda', model: 'Civic', body_type: 'Sedan' },
  dealer: {
    id: 4242,
    name: 'Plain Motors',
    city: 'Rock Hill',
    state: 'SC',
    website: 'https://dealer.example',
  },
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('one car open pays for one listing_detail across the page and the network lookup', async () => {
  resetMarketCheckCacheForTests();
  resetMarketCheckUsageForTests();
  const previousKey = process.env.MARKETCHECK_API_KEY;
  process.env.MARKETCHECK_API_KEY = 'test-marketcheck-key';
  const original = globalThis.fetch;
  const originalLog = console.log;
  const logs: string[] = [];
  let calls = 0;
  console.log = (line?: unknown) => {
    logs.push(String(line ?? ''));
  };
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    calls += 1;
    const url = String(input);
    assert.match(url, /\/v2\/listing\/car\/open-1\?/);
    assert.equal(url.includes('search'), false);
    return json(LISTING);
  }) as typeof fetch;
  try {
    const detail = await getVehicleDetailMcp('open-1', undefined, ['listing']);
    const found = await lookupListingDealerIdentity('open-1');
    assert.equal(calls, 1);
    assert.equal(detail?.id, 'open-1');
    assert.equal(detail?.price, 22000);
    assert.equal(detail?.make, 'Honda');
    assert.equal(detail?.model, 'Civic');
    assert.equal(detail?.vin, LISTING.vin);
    assert.equal(found.status, 'found');
    if (found.status === 'found') {
      assert.equal(found.identity.listingId, 'open-1');
      assert.equal(found.identity.marketcheckDealerId, 4242);
      assert.equal(found.vehicle?.price, 22000);
      assert.equal(found.vehicle?.make, 'Honda');
    }

    const again = await fetchMarketCheckListing('open-1');
    assert.equal(calls, 1);
    assert.equal(again?.price, 22000);
    assert.notEqual(again, detail);

    const deduped = logs
      .map((line) => {
        try {
          return JSON.parse(line) as { event?: string; endpoint?: string };
        } catch {
          return null;
        }
      })
      .filter((entry) => entry?.event === 'marketcheck_call_deduped');
    assert.equal(deduped.length >= 1, true);
    assert.equal(deduped.every((entry) => entry?.endpoint === 'listing_detail'), true);
    assert.equal(JSON.stringify(deduped).includes('open-1'), false);
    assert.equal(JSON.stringify(deduped).includes('35.'), false);

    const network = readFileSync(join(HERE, '../../app/api/consumer/listings/network/route.ts'), 'utf8');
    const authAt = network.indexOf('requireShopperAuth');
    const lookupAt = network.indexOf('lookupListingIdentity');
    assert.equal(authAt >= 0 && lookupAt > authAt, true);
  } finally {
    globalThis.fetch = original;
    console.log = originalLog;
    if (previousKey === undefined) delete process.env.MARKETCHECK_API_KEY;
    else process.env.MARKETCHECK_API_KEY = previousKey;
    resetMarketCheckCacheForTests();
  }
});

test('a listing dedupe hit does not spend another daily cap token', async () => {
  resetMarketCheckCacheForTests();
  const previousKey = process.env.MARKETCHECK_API_KEY;
  process.env.MARKETCHECK_API_KEY = 'test-marketcheck-key';
  const original = globalThis.fetch;
  const store = new MemoryRateLimitStore();
  let hits = 0;
  const counting: RateLimitStore = {
    async hit(bucket, windowStartMs, windowMs, limit, now) {
      hits += 1;
      return store.hit(bucket, windowStartMs, windowMs, limit, now);
    },
  };
  globalThis.fetch = (async () => json({ ...LISTING, id: 'cap-1' })) as typeof fetch;
  try {
    const nowMs = Date.parse('2026-11-22T18:00:00.000Z');
    await withListingCarLimits({ ip: '203.0.113.10', store: counting, nowMs }, async () => {
      const first = await fetchMarketCheckListing('cap-1');
      const second = await fetchMarketCheckListing('cap-1');
      assert.equal(first?.id, 'cap-1');
      assert.equal(second?.price, 22000);
    });
    assert.equal(hits, 2);
  } finally {
    globalThis.fetch = original;
    if (previousKey === undefined) delete process.env.MARKETCHECK_API_KEY;
    else process.env.MARKETCHECK_API_KEY = previousKey;
    resetMarketCheckCacheForTests();
  }
});

test('listing detail expires after the dedupe window and errors are not stored', async () => {
  resetMarketCheckCacheForTests();
  const previousKey = process.env.MARKETCHECK_API_KEY;
  process.env.MARKETCHECK_API_KEY = 'test-marketcheck-key';
  const original = globalThis.fetch;
  let calls = 0;
  let status = 500;
  globalThis.fetch = (async () => {
    calls += 1;
    if (status === 200) return json({ ...LISTING, id: 'ttl-1', price: 23000 });
    if (status === 404) return new Response('missing', { status: 404 });
    return new Response('upstream', { status });
  }) as typeof fetch;
  try {
    await assert.rejects(() => fetchMarketCheckListing('ttl-1'));
    status = 200;
    let now = 5_000;
    const first = await fetchMarketCheckListing('ttl-1', { now: () => now });
    assert.equal(first?.price, 23000);
    now += LISTING_DETAIL_DEDUPE_TTL_MS - 1;
    const hit = await fetchMarketCheckListing('ttl-1', { now: () => now });
    assert.equal(hit?.price, 23000);
    now += 2;
    const expired = await fetchMarketCheckListing('ttl-1', { now: () => now });
    assert.equal(expired?.price, 23000);
    assert.equal(calls, 3);

    status = 404;
    assert.equal(await fetchMarketCheckListing('gone-1'), null);
    assert.equal(await fetchMarketCheckListing('gone-1'), null);
    assert.equal(calls, 4);
  } finally {
    globalThis.fetch = original;
    if (previousKey === undefined) delete process.env.MARKETCHECK_API_KEY;
    else process.env.MARKETCHECK_API_KEY = previousKey;
    resetMarketCheckCacheForTests();
  }
});

test('parallel opens of the same listing share one in-flight GET', async () => {
  resetMarketCheckCacheForTests();
  const previousKey = process.env.MARKETCHECK_API_KEY;
  process.env.MARKETCHECK_API_KEY = 'test-marketcheck-key';
  const original = globalThis.fetch;
  let calls = 0;
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  globalThis.fetch = (async () => {
    calls += 1;
    await gate;
    return json({ ...LISTING, id: 'race-1' });
  }) as typeof fetch;
  try {
    const pending = Promise.all([
      getVehicleDetailMcp('race-1', undefined, ['listing']),
      lookupListingDealerIdentity('race-1'),
    ]);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls, 1);
    release();
    const [detail, found] = await pending;
    assert.equal(detail?.id, 'race-1');
    assert.equal(detail?.price, 22000);
    assert.equal(found.status, 'found');
    if (found.status === 'found') assert.equal(found.identity.listingId, 'race-1');
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = original;
    if (previousKey === undefined) delete process.env.MARKETCHECK_API_KEY;
    else process.env.MARKETCHECK_API_KEY = previousKey;
    resetMarketCheckCacheForTests();
  }
});
