/**
 * Opening one car from Discover calls listing_detail twice: the car page
 * and POST /api/consumer/listings/network. Listing detail is not stored, so
 * both requests pay. The network route needs dealer identity that only the
 * listing GET returns, and its body is a listing id.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { lookupListingDealerIdentity } from '@/lib/dealer/rooftop-store';

import { MARKETCHECK_CACHE_POLICY, marketCheckStoredKeyCount, resetMarketCheckCacheForTests } from './cache-policy';
import { getVehicleDetailMcp } from './mcp-adapter';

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

test('a Discover car open and the network lookup each pay for listing_detail', async () => {
  assert.deepEqual(MARKETCHECK_CACHE_POLICY.listing_detail, { allowed: false, ttlMs: 0 });
  resetMarketCheckCacheForTests();
  const previousKey = process.env.MARKETCHECK_API_KEY;
  process.env.MARKETCHECK_API_KEY = 'test-marketcheck-key';
  const calls: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push(url);
    return new Response(JSON.stringify(LISTING), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  try {
    const detail = await getVehicleDetailMcp('open-1', undefined, ['listing']);
    const found = await lookupListingDealerIdentity('open-1');
    assert.equal(calls.length, 2);
    assert.equal(calls.every((url) => url.includes('/v2/listing/car/open-1')), true);
    assert.equal(marketCheckStoredKeyCount(), 0);
    assert.equal(detail?.price, 22000);
    assert.equal(detail?.make, 'Honda');
    assert.equal(detail?.model, 'Civic');
    assert.equal(detail?.vin, '1HGCM82633A004352');
    assert.equal(found.status, 'found');
    if (found.status === 'found') {
      assert.equal(found.identity.listingId, 'open-1');
      assert.equal(found.identity.marketcheckDealerId, 4242);
      assert.equal(found.vehicle?.price, 22000);
      assert.equal(found.vehicle?.make, 'Honda');
    }

    const network = readFileSync(join(HERE, '../../app/api/consumer/listings/network/route.ts'), 'utf8');
    const authAt = network.indexOf('requireShopperAuth');
    const lookupAt = network.indexOf('lookupListingIdentity');
    assert.equal(authAt >= 0 && lookupAt > authAt, true);
  } finally {
    globalThis.fetch = original;
    if (previousKey === undefined) delete process.env.MARKETCHECK_API_KEY;
    else process.env.MARKETCHECK_API_KEY = previousKey;
    resetMarketCheckCacheForTests();
  }
});
