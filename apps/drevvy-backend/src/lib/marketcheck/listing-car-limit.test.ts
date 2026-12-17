import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { MemoryRateLimitStore, type RateLimitStore } from '@/lib/public-discover/rate-limit';

import { DurableRateLimitUnavailable, takeDurableLimits } from '@/lib/shopper/durable-rate-limit';

import {
  ListingCarRateLimited,
  enforceListingCarDailyCap,
  listingCarLimitWindows,
  withListingCarLimits,
} from './listing-car-limit';

const HERE = dirname(fileURLToPath(import.meta.url));

test('listing car caps keep the global day breaker and skip the per-IP day bucket', () => {
  const windows = listingCarLimitWindows('203.0.113.10');
  assert.equal(windows.length, 1);
  assert.equal(windows[0]?.bucket, 'mc:car:shop:g:d');
  assert.equal(windows[0]?.limit, 2_000);
  assert.equal(windows.some((window) => window.bucket.includes(':ip:')), false);
  assert.equal(listingCarLimitWindows('203.0.113.11')[0]?.bucket, windows[0]?.bucket);
  const listing = readFileSync(join(HERE, 'listing-car.ts'), 'utf8');
  const enforceAt = listing.indexOf('await enforceListingCarDailyCap()');
  const recordAt = listing.indexOf('recordMarketCheckCall(LISTING_CAR_ENDPOINT)');
  assert.equal(enforceAt > 0 && recordAt > enforceAt, true);
});

test('the old per-IP listing cap does not stop the next paid call', async () => {
  const store = new MemoryRateLimitStore();
  const nowMs = Date.parse('2026-11-22T18:00:00.000Z');
  const buckets = new Set<string>();
  const counting: RateLimitStore = {
    async hit(bucket, windowStartMs, windowMs, limit, now) {
      buckets.add(bucket);
      return store.hit(bucket, windowStartMs, windowMs, limit, now);
    },
  };
  for (let i = 0; i < 101; i += 1) {
    await withListingCarLimits({ ip: '203.0.113.10', store: counting, nowMs }, () => enforceListingCarDailyCap());
  }
  assert.equal([...buckets].some((bucket) => bucket.includes(':ip:')), false);
  assert.equal(buckets.has('mc:car:shop:g:d'), true);

  let globalHits = 0;
  const blocking: RateLimitStore = {
    async hit(bucket) {
      assert.equal(bucket, 'mc:car:shop:g:d');
      globalHits += 1;
      return {
        allowed: globalHits <= 1,
        count: globalHits,
        limit: 1,
        remaining: 0,
        resetAtMs: nowMs + 86_400_000,
      };
    },
  };
  await withListingCarLimits({ ip: '203.0.113.10', store: blocking, nowMs }, () => enforceListingCarDailyCap());
  await assert.rejects(
    () => withListingCarLimits({ ip: '198.51.100.10', store: blocking, nowMs }, () => enforceListingCarDailyCap()),
    (error: unknown) => error instanceof ListingCarRateLimited,
  );
});

test('a listing lookup outside the cap context is not counted', async () => {
  await enforceListingCarDailyCap();
});

test('discover and inventory detail fetches do not spend the deal or OTD cap', async () => {
  const store = new MemoryRateLimitStore();
  const nowMs = Date.parse('2026-11-22T18:00:00.000Z');
  let hits = 0;
  const counting: RateLimitStore = {
    async hit(bucket, windowStartMs, windowMs, limit, now) {
      hits += 1;
      assert.equal(bucket, 'mc:car:shop:g:d');
      return store.hit(bucket, windowStartMs, windowMs, limit, now);
    },
  };
  for (let i = 0; i < 20; i += 1) await enforceListingCarDailyCap();
  await withListingCarLimits(
    { ip: '198.51.100.10', store: counting, nowMs },
    () => enforceListingCarDailyCap(),
  );
  assert.equal(hits, 1);

  const root = join(HERE, '../..');
  const handlers = readFileSync(join(root, 'lib/public-discover/handlers.ts'), 'utf8');
  const inventory = readFileSync(join(root, 'app/api/inventory/detail/[id]/route.ts'), 'utf8');
  const network = readFileSync(join(root, 'app/api/consumer/listings/network/route.ts'), 'utf8');
  assert.equal(handlers.includes('withListingCarLimits'), false);
  assert.equal(inventory.includes('withListingCarLimits'), false);
  assert.equal(network.includes('withListingCarLimits'), false);
  assert.match(handlers, /getVehicleDetailMcp/);
  assert.match(inventory, /getVehicleDetailMcp/);
  assert.match(inventory, /ListingCarRateLimited/);
  assert.match(handlers, /ListingCarRateLimited/);
});

test('a missing shopper rate-limit store fails closed instead of throwing a raw error', async () => {
  await assert.rejects(
    () => takeDurableLimits({
      windows: [{ bucket: 'mc:car:shop:g:d', windowMs: 86_400_000, limit: 1 }],
      nowMs: Date.parse('2026-11-22T18:00:00.000Z'),
      env: { NODE_ENV: 'production', VERCEL_ENV: 'production' },
    }),
    (error: unknown) => error instanceof DurableRateLimitUnavailable,
  );
});
