import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { GET as getSavedCars } from '../../app/api/consumer/saved-cars/route';
import { DISCOVER_DAY_MS, DISCOVER_MINUTE_MS } from '@/lib/public-discover/constants';
import { MemoryRateLimitStore } from '@/lib/public-discover/rate-limit';

import { McpQuotaError } from '../marketcheck/mcp-client';
import { ShopperDealError, shopperPrivateError, shopperPrivateJson } from './deals';
import {
  SAVED_CAR_LIST_DAY_COPY,
  SAVED_CAR_LIST_MINUTE_COPY,
  SAVED_CAR_LIST_PER_DAY,
  SAVED_CAR_LIST_PER_MINUTE,
  SAVED_CAR_LIST_UNAVAILABLE_COPY,
  SAVED_CAR_SAVE_DAY_COPY,
  SAVED_CAR_SAVE_MINUTE_COPY,
  SAVED_CAR_SAVE_PER_DAY,
  SAVED_CAR_SAVE_PER_MINUTE,
  SAVED_CAR_SAVE_UNAVAILABLE_COPY,
  readSavedCarList,
  savedCarListLimitWindows,
  savedCarSaveLimitWindows,
  saveLimitedSavedCar,
} from './saved-car-rate-limit';
import {
  LISTING_DATA_MESSAGE,
  SAVED_CAR_LIST_CAP,
  SAVED_CAR_LOOKUP_CONCURRENCY,
  deleteSavedCar,
  listSavedCars,
  readSaveCarInput,
  saveSavedCar,
  savedCarColumns,
  storedColumnNames,
  toLiveListing,
  type SavedCarRepository,
  type SavedCarRow,
} from './saved-cars';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEALER = 'Rick Hendrick Chevrolet';
const PHONE = '803-555-0199';
const PHOTO = 'https://images.marketcheck.com/tahoe.jpg';
const DEAL_ID = '11111111-1111-4111-8111-111111111111';

function memoryRepo(): SavedCarRepository & { rows: SavedCarRow[] } {
  const rows: SavedCarRow[] = [];
  return {
    rows,
    async list(userId) {
      return rows.filter((row) => row.userId === userId);
    },
    async find(userId, listingId) {
      return rows.find((row) => row.userId === userId && row.listingId === listingId) ?? null;
    },
    async save(row) {
      const index = rows.findIndex((item) => item.userId === row.userId && item.listingId === row.listingId);
      if (index >= 0) rows[index] = row;
      else rows.push(row);
      return row;
    },
    async remove(userId, listingId) {
      const index = rows.findIndex((item) => item.userId === userId && item.listingId === listingId);
      if (index < 0) return false;
      rows.splice(index, 1);
      return true;
    },
  };
}

function liveDetail() {
  return {
    id: 'mc-listing-1',
    vin: '1GNSKCKD5RR123456',
    year: 2024,
    make: 'Chevrolet',
    model: 'Tahoe',
    trim: 'LT',
    condition: 'used',
    price: 52900,
    miles: 12000,
    photoUrls: [PHOTO],
    daysOnMarket: 18,
    location: {
      latitude: 35.2271,
      longitude: -80.8431,
      dealerName: DEALER,
      dealerCity: 'Charlotte',
      dealerState: 'NC',
      dealerPhone: PHONE,
      dealerWebsite: 'https://rickhendrick.com',
      dealerAddress: '123 Hendrick Way',
    },
    sellerComments: `Call ${DEALER} at ${PHONE}`,
  };
}

test('a save rejects listing price, photos, dealer, and specs', () => {
  assert.throws(
    () => readSaveCarInput({ listingId: 'mc-listing-1', price: 52900, photoUrls: [PHOTO], dealerName: DEALER }),
    (error: unknown) => error instanceof ShopperDealError && error.code === 'listing_data_rejected',
  );
  assert.equal(LISTING_DATA_MESSAGE.includes('transparency'), true);
  assert.equal(/negotiat/i.test(LISTING_DATA_MESSAGE), false);
  const input = readSaveCarInput({ listingId: 'mc-listing-1', vin: '1gnskckd5rr123456' });
  assert.equal(input.vin, '1GNSKCKD5RR123456');
  assert.deepEqual(storedColumnNames(), ['user_id', 'listing_id', 'vin', 'saved_at', 'moved_to_deal_id']);
});

test('saving a car keeps the id and VIN and fetches the listing live', async () => {
  const repo = memoryRepo();
  const lookups: string[] = [];
  const saved = await saveSavedCar('shopper-1', {
    listingId: 'mc-listing-1',
    vin: '1GNSKCKD5RR123456',
  }, {
    repo,
    ownsDeal: async () => false,
    lookup: async (listingId) => {
      lookups.push(listingId);
      return liveDetail();
    },
    now: new Date('2026-10-14T12:00:00.000Z'),
  });

  assert.deepEqual(savedCarColumns(repo.rows[0]), {
    user_id: 'shopper-1',
    listing_id: 'mc-listing-1',
    vin: '1GNSKCKD5RR123456',
    saved_at: '2026-10-14T12:00:00.000Z',
    moved_to_deal_id: null,
  });
  assert.equal('price' in repo.rows[0], false);
  assert.equal(saved.listing?.price, 52900);
  assert.deepEqual(saved.listing?.photoUrls, [PHOTO]);
  assert.equal(saved.listing?.city, 'Charlotte');
  const serialized = JSON.stringify(saved);
  assert.equal(serialized.includes(DEALER), false);
  assert.equal(serialized.includes(PHONE), false);
  assert.equal(serialized.includes('Hendrick Way'), false);
  assert.equal(serialized.includes('rickhendrick.com'), false);

  const again = await saveSavedCar('shopper-1', { listingId: 'mc-listing-1', movedToDealId: DEAL_ID }, {
    repo,
    ownsDeal: async (userId, dealId) => userId === 'shopper-1' && dealId === DEAL_ID,
    lookup: async () => null,
    now: new Date('2026-10-15T12:00:00.000Z'),
  });
  assert.equal(again.savedAt, '2026-10-14T12:00:00.000Z');
  assert.equal(again.vin, '1GNSKCKD5RR123456');
  assert.equal(again.movedToDealId, DEAL_ID);
  assert.equal(again.listing, null);
  assert.equal(repo.rows.length, 1);

  const listed = await listSavedCars('shopper-1', {
    repo,
    ownsDeal: async () => false,
    lookup: async () => liveDetail(),
    now: new Date('2026-10-15T12:00:00.000Z'),
  });
  assert.equal(listed.length, 1);
  assert.equal('price' in repo.rows[0], false);
  assert.equal(lookups.length, 1);

  await deleteSavedCar('shopper-1', 'mc-listing-1', {
    repo,
    ownsDeal: async () => false,
    lookup: async () => null,
    now: new Date(),
  });
  assert.equal(repo.rows.length, 0);
});

test('a saved car cannot point at someone else\'s deal', async () => {
  const repo = memoryRepo();
  await assert.rejects(
    () => saveSavedCar('shopper-1', { listingId: 'mc-listing-1', movedToDealId: DEAL_ID }, {
      repo,
      ownsDeal: async () => false,
      lookup: async () => null,
      now: new Date(),
    }),
    (error: unknown) => error instanceof ShopperDealError && error.code === 'not_found',
  );
  assert.equal(repo.rows.length, 0);
});

test('live listing drops dealer identity and keeps the car', () => {
  const listing = toLiveListing({
    id: 'mc-listing-1',
    year: 2024,
    make: 'Chevrolet',
    model: 'Tahoe',
    price: 100,
    dealerName: DEALER,
    dealerPhone: PHONE,
    location: { dealerName: DEALER, dealerPhone: PHONE, dealerCity: 'Charlotte' },
  });
  assert.equal(listing?.price, 100);
  assert.equal(JSON.stringify(listing).includes(DEALER), false);
  assert.equal(JSON.stringify(listing).includes(PHONE), false);
});

test('saved car routes and the migration stay on the shopper\'s own rows', () => {
  for (const route of [
    '../../app/api/consumer/saved-cars/route.ts',
    '../../app/api/consumer/saved-cars/[listingId]/route.ts',
  ]) {
    const source = readFileSync(join(HERE, route), 'utf8');
    assert.match(source, /requireShopperAuth\(/);
    assert.equal(/negotiat/i.test(source), false);
  }

  const store = readFileSync(join(HERE, 'saved-car-store.ts'), 'utf8');
  assert.match(store, /savedCarColumns/);
  assert.match(store, /user_id, listing_id, vin, saved_at, moved_to_deal_id/);
  assert.equal(store.includes('price'), false);
  assert.equal(store.includes('photo'), false);
  assert.equal(/negotiat/i.test(store), false);

  const sql = readFileSync(join(HERE, '../../../../../supabase/migrations/20261017130000_saved_cars.sql'), 'utf8');
  assert.match(sql, /NOT APPLIED/);
  assert.match(sql, /Shoppers read own saved cars/);
  assert.match(sql, /Shoppers insert own saved cars/);
  assert.match(sql, /Shoppers update own saved cars/);
  assert.match(sql, /with check/);
  assert.match(sql, /Shoppers delete own saved cars/);
  assert.match(sql, /\(select auth\.uid\(\)\) = user_id/);
  assert.match(sql, /grant select, insert, update, delete on public\.saved_cars to authenticated/);
  assert.equal(sql.includes('shopper_credits'), false);
  assert.equal(sql.includes('to anon'), false);
  const create = sql.slice(sql.indexOf('create table'), sql.indexOf(');') + 2).toLowerCase();
  for (const word of ['price', 'photo', 'dealer', 'spec', 'msrp']) {
    assert.equal(create.includes(word), false, word);
  }
});

const MINUTE = Date.parse('2026-12-13T00:00:00.000Z');

function savedRow(userId: string, index: number, listingId?: string): SavedCarRow {
  return {
    userId,
    listingId: listingId ?? `mc-${String(index).padStart(4, '0')}`,
    vin: null,
    savedAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
    movedToDealId: null,
  };
}

test('the saved-car list keeps the newest 50 and does not live-read the rest', async () => {
  assert.equal(SAVED_CAR_LIST_CAP, 50);
  const store = readFileSync(join(HERE, 'saved-car-store.ts'), 'utf8');
  const listQuery = store.slice(store.indexOf('async list'), store.indexOf('async find'));
  assert.match(listQuery, /\.order\('saved_at', \{ ascending: false \}\)/);
  assert.match(listQuery, /\.limit\(SAVED_CAR_LIST_CAP\)/);
  assert.equal(store.slice(store.indexOf('async find')).includes('.limit(SAVED_CAR_LIST_CAP)'), false);

  const repo = memoryRepo();
  for (let index = 0; index < SAVED_CAR_LIST_CAP + 5; index += 1) {
    repo.rows.push(savedRow('shopper-1', index));
  }
  const lookedUp: string[] = [];
  const listed = await listSavedCars('shopper-1', {
    repo,
    ownsDeal: async () => false,
    lookup: async (listingId) => {
      lookedUp.push(listingId);
      return { ...liveDetail(), id: listingId };
    },
    now: new Date('2026-10-14T12:00:00.000Z'),
  });

  assert.equal(listed.length, SAVED_CAR_LIST_CAP + 5);
  assert.equal(lookedUp.length, SAVED_CAR_LIST_CAP);
  assert.equal(listed[0]?.listingId, 'mc-0054');
  assert.equal(listed[0]?.listing?.id, 'mc-0054');
  assert.equal(listed[SAVED_CAR_LIST_CAP - 1]?.listingId, 'mc-0005');
  assert.equal(listed[SAVED_CAR_LIST_CAP]?.listingId, 'mc-0004');
  assert.equal(listed[SAVED_CAR_LIST_CAP]?.listing, null);
  assert.equal(listed[listed.length - 1]?.listing, null);
  assert.equal(lookedUp.includes('mc-0004'), false);
  assert.equal(lookedUp.includes('mc-0000'), false);
  assert.equal(new Set(lookedUp).size, SAVED_CAR_LIST_CAP);
});

test('live listing lookups never exceed five at once', async () => {
  assert.equal(SAVED_CAR_LOOKUP_CONCURRENCY, 5);
  const repo = memoryRepo();
  for (let index = 0; index < 12; index += 1) repo.rows.push(savedRow('shopper-1', index));

  let inFlight = 0;
  let peak = 0;
  let started = 0;
  const waiting: Array<() => void> = [];
  let notify: (() => void) | null = null;
  const signal = () => {
    const current = notify;
    notify = null;
    current?.();
  };
  const waitForWaiter = () => {
    if (waiting.length > 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      notify = resolve;
    });
  };

  const listed = listSavedCars('shopper-1', {
    repo,
    ownsDeal: async () => false,
    lookup: () => {
      inFlight += 1;
      started += 1;
      peak = Math.max(peak, inFlight);
      return new Promise((resolve) => {
        waiting.push(() => {
          inFlight -= 1;
          resolve(liveDetail());
        });
        signal();
      });
    },
    now: new Date('2026-10-14T12:00:00.000Z'),
  });

  await waitForWaiter();
  assert.equal(started, SAVED_CAR_LOOKUP_CONCURRENCY);
  assert.equal(inFlight, SAVED_CAR_LOOKUP_CONCURRENCY);
  assert.equal(peak, SAVED_CAR_LOOKUP_CONCURRENCY);

  waiting.shift()?.();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(started, SAVED_CAR_LOOKUP_CONCURRENCY + 1);
  assert.equal(inFlight, SAVED_CAR_LOOKUP_CONCURRENCY);
  assert.equal(peak, SAVED_CAR_LOOKUP_CONCURRENCY);

  const finished = listed.then((cars) => {
    signal();
    return cars;
  });
  for (;;) {
    const step = await Promise.race([
      finished.then(() => 'done' as const),
      waitForWaiter().then(() => 'more' as const),
    ]);
    if (step === 'done') break;
    while (waiting.length > 0) waiting.shift()?.();
  }

  const cars = await finished;
  assert.equal(cars.length, 12);
  assert.equal(cars.every((car) => car.listing?.price === 52900), true);
  assert.equal(started, 12);
  assert.equal(peak, SAVED_CAR_LOOKUP_CONCURRENCY);
  assert.equal(inFlight, 0);
});

test('a failed or empty live listing is null and the other saved cars still load', async () => {
  const repo = memoryRepo();
  for (const [index, listingId] of ['missing', 'broken', 'thin', 'ok-car'].entries()) {
    repo.rows.push(savedRow('shopper-1', index, listingId));
  }
  const calls: string[] = [];
  const listed = await listSavedCars('shopper-1', {
    repo,
    ownsDeal: async () => false,
    lookup: async (listingId) => {
      calls.push(listingId);
      if (listingId === 'missing') return null;
      if (listingId === 'broken') throw new Error('upstream down');
      if (listingId === 'thin') return { id: 'thin' };
      return liveDetail();
    },
    now: new Date('2026-10-14T12:00:00.000Z'),
  });

  const byId = new Map(listed.map((car) => [car.listingId, car]));
  assert.equal(listed.length, 4);
  assert.deepEqual(calls.sort(), ['broken', 'missing', 'ok-car', 'thin']);
  assert.equal(byId.get('missing')?.listing, null);
  assert.equal(byId.get('broken')?.listing, null);
  assert.equal(byId.get('thin')?.listing, null);
  assert.equal(byId.get('ok-car')?.listingId, 'ok-car');
  assert.equal(byId.get('ok-car')?.listing?.price, 52900);
  assert.equal(byId.get('missing')?.userId, 'shopper-1');
});

test('listing detail is read again on the next list and is not cached', async () => {
  const repo = memoryRepo();
  repo.rows.push(savedRow('shopper-1', 1));
  let calls = 0;
  const deps = {
    repo,
    ownsDeal: async () => false,
    lookup: async () => {
      calls += 1;
      return liveDetail();
    },
    now: new Date('2026-10-14T12:00:00.000Z'),
  };
  await listSavedCars('shopper-1', deps);
  await listSavedCars('shopper-1', deps);
  assert.equal(calls, 2);

  const source = readFileSync(join(HERE, 'saved-cars.ts'), 'utf8');
  const route = readFileSync(join(HERE, '../../app/api/consumer/saved-cars/route.ts'), 'utf8');
  assert.equal(source.includes('cache.set'), false);
  assert.equal(source.includes('new Map'), false);
  assert.match(route, /getVehicleDetailMcp\(listingId, vin \?\? undefined\)/);
  assert.equal(route.includes('cache.set'), false);
});

test('a heart save still looks up one car and does not spend a key', async () => {
  const repo = memoryRepo();
  for (let index = 0; index < 60; index += 1) repo.rows.push(savedRow('shopper-1', index));
  let calls = 0;
  const saved = await saveSavedCar('shopper-1', {
    listingId: 'mc-new-heart',
    vin: '1GNSKCKD5RR123456',
  }, {
    repo,
    ownsDeal: async () => false,
    lookup: async (listingId) => {
      calls += 1;
      assert.equal(listingId, 'mc-new-heart');
      return liveDetail();
    },
    now: new Date('2026-12-01T00:00:00.000Z'),
  });
  assert.equal(calls, 1);
  assert.equal(saved.listing?.price, 52900);
  assert.equal(repo.rows.length, 61);

  const route = readFileSync(join(HERE, '../../app/api/consumer/saved-cars/route.ts'), 'utf8');
  const post = route.slice(route.indexOf('export async function POST'));
  assert.match(post, /saveLimitedSavedCar\(/);
  assert.equal(post.includes('readSavedCarList'), false);
  assert.equal(post.includes('enforceSavedCarListLimit'), false);
  assert.equal(post.includes('takeDurableLimits'), false);
  const limiter = readFileSync(join(HERE, 'saved-car-rate-limit.ts'), 'utf8');
  const limited = limiter.slice(limiter.indexOf('export async function saveLimitedSavedCar'));
  assert.ok(limited.indexOf('enforceSavedCarSaveLimit') < limited.indexOf('saveSavedCar'));
  assert.equal(post.includes('unlockMarketAndSave'), false);
  assert.equal(post.includes('spendMarketSaveKey'), false);
  assert.equal(post.includes('consumeCredit'), false);
});

test('a tight saved-car refresh is 429 before any listing lookup', async () => {
  assert.equal(SAVED_CAR_LIST_PER_MINUTE, 10);
  assert.equal(SAVED_CAR_LIST_PER_DAY, 200);
  const windows = savedCarListLimitWindows('shopper-1');
  assert.equal(windows[0]?.limit, SAVED_CAR_LIST_PER_MINUTE);
  assert.equal(windows[0]?.windowMs, DISCOVER_MINUTE_MS);
  assert.equal(windows[1]?.limit, SAVED_CAR_LIST_PER_DAY);
  assert.equal(windows[1]?.windowMs, 86_400_000);
  for (const window of windows) {
    assert.equal(window.bucket.length >= 8 && window.bucket.length <= 180, true);
  }
  assert.notEqual(windows[0]?.bucket, windows[1]?.bucket);
  assert.notEqual(
    savedCarListLimitWindows('shopper-1')[0]?.bucket,
    savedCarListLimitWindows('shopper-2')[0]?.bucket,
  );

  const store = new MemoryRateLimitStore();
  const repo = memoryRepo();
  repo.rows.push(savedRow('shopper-1', 1));
  repo.rows.push(savedRow('shopper-2', 2));
  let lookups = 0;
  let lists = 0;
  const originalList = repo.list.bind(repo);
  repo.list = async (userId) => {
    lists += 1;
    return originalList(userId);
  };
  const deps = {
    repo,
    ownsDeal: async () => false,
    lookup: async () => {
      lookups += 1;
      return liveDetail();
    },
    now: new Date(MINUTE),
  };
  const limits = { store, nowMs: MINUTE, env: { NODE_ENV: 'test' } as NodeJS.ProcessEnv };

  for (let index = 0; index < SAVED_CAR_LIST_PER_MINUTE; index += 1) {
    const cars = await readSavedCarList('shopper-1', deps, limits);
    assert.equal(cars.length, 1);
  }
  await assert.rejects(
    () => readSavedCarList('shopper-1', deps, limits),
    (error: unknown) => error instanceof ShopperDealError
      && error.status === 429
      && error.code === 'rate_limited'
      && error.message === SAVED_CAR_LIST_MINUTE_COPY,
  );
  assert.equal(lookups, SAVED_CAR_LIST_PER_MINUTE);
  assert.equal(lists, SAVED_CAR_LIST_PER_MINUTE);

  const other = await readSavedCarList('shopper-2', deps, limits);
  assert.equal(other.length, 1);
  assert.equal(other[0]?.listing?.price, 52900);
  assert.equal(lookups, SAVED_CAR_LIST_PER_MINUTE + 1);

  const later = await readSavedCarList('shopper-1', deps, {
    store,
    nowMs: MINUTE + DISCOVER_MINUTE_MS,
    env: limits.env,
  });
  assert.equal(later.length, 1);
});

test('the saved-car day cap returns 429 and does not read another listing', async () => {
  const store = new MemoryRateLimitStore();
  const repo = memoryRepo();
  repo.rows.push(savedRow('shopper-1', 1));
  let lookups = 0;
  const deps = {
    repo,
    ownsDeal: async () => false,
    lookup: async () => {
      lookups += 1;
      return null;
    },
    now: new Date(MINUTE),
  };
  const minutes = Math.ceil(SAVED_CAR_LIST_PER_DAY / SAVED_CAR_LIST_PER_MINUTE);
  for (let minute = 0; minute < minutes; minute += 1) {
    const slots = Math.min(
      SAVED_CAR_LIST_PER_MINUTE,
      SAVED_CAR_LIST_PER_DAY - minute * SAVED_CAR_LIST_PER_MINUTE,
    );
    for (let slot = 0; slot < slots; slot += 1) {
      await readSavedCarList('shopper-1', deps, {
        store,
        nowMs: MINUTE + minute * DISCOVER_MINUTE_MS,
      });
    }
  }
  assert.equal(lookups, SAVED_CAR_LIST_PER_DAY);
  await assert.rejects(
    () => readSavedCarList('shopper-1', deps, {
      store,
      nowMs: MINUTE + minutes * DISCOVER_MINUTE_MS,
    }),
    (error: unknown) => error instanceof ShopperDealError
      && error.status === 429
      && error.code === 'rate_limited'
      && error.message === SAVED_CAR_LIST_DAY_COPY,
  );
  assert.equal(lookups, SAVED_CAR_LIST_PER_DAY);
});

test('a down saved-car limiter does not call MarketCheck', async () => {
  let lookups = 0;
  await assert.rejects(
    () => readSavedCarList('shopper-1', {
      repo: memoryRepo(),
      ownsDeal: async () => false,
      lookup: async () => {
        lookups += 1;
        return liveDetail();
      },
      now: new Date(MINUTE),
    }, {
      nowMs: MINUTE,
      store: {
        async hit() {
          throw new Error('db down');
        },
      },
    }),
    (error: unknown) => error instanceof ShopperDealError
      && error.status === 503
      && error.code === 'rate_limit_unavailable'
      && error.message === SAVED_CAR_LIST_UNAVAILABLE_COPY,
  );
  assert.equal(lookups, 0);
});

test('GET /api/consumer/saved-cars is private and not stored', async () => {
  const ok = shopperPrivateJson({ success: true, data: [] });
  assert.equal(ok.headers.get('cache-control'), 'private, no-store');
  const limited = shopperPrivateError(
    new ShopperDealError(SAVED_CAR_LIST_MINUTE_COPY, 429, 'rate_limited'),
  );
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('cache-control'), 'private, no-store');

  const response = await getSavedCars(
    new Request('https://shop.example/api/consumer/saved-cars') as never,
  );
  assert.equal(response.status, 401);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');

  const route = readFileSync(join(HERE, '../../app/api/consumer/saved-cars/route.ts'), 'utf8');
  const get = route.slice(route.indexOf('export async function GET'), route.indexOf('export async function POST'));
  assert.match(get, /requireShopperAuth\(/);
  assert.match(get, /readSavedCarList\(/);
  assert.match(get, /shopperPrivateJson\(payload\)/);
  assert.match(get, /shopperPrivateError\(error\)/);
  assert.ok(get.indexOf('requireShopperAuth(') < get.indexOf('readSavedCarList('));

  const reader = readFileSync(join(HERE, 'saved-car-rate-limit.ts'), 'utf8');
  const read = reader.slice(reader.indexOf('export async function readSavedCarList'));
  assert.ok(read.indexOf('enforceSavedCarListLimit') < read.indexOf('listSavedCars'));
  assert.equal(read.includes('cache.set'), false);
});

test('a repeat save of the same car does not call MarketCheck again', async () => {
  const repo = memoryRepo();
  let lookups = 0;
  const deps = {
    repo,
    ownsDeal: async () => false,
    lookup: async () => {
      lookups += 1;
      return liveDetail();
    },
    now: new Date('2026-10-14T12:00:00.000Z'),
  };
  const first = await saveSavedCar('shopper-1', {
    listingId: 'mc-listing-1',
    vin: '1GNSKCKD5RR123456',
  }, deps);
  assert.equal(first.listing?.price, 52900);
  assert.equal(lookups, 1);

  const again = await saveSavedCar('shopper-1', { listingId: 'mc-listing-1' }, deps);
  assert.equal(again.listing, null);
  assert.equal(again.vin, '1GNSKCKD5RR123456');
  assert.equal(again.savedAt, first.savedAt);
  assert.equal(lookups, 1);
  assert.equal(repo.rows.length, 1);
});

test('a tight heart-save loop is 429 before any listing lookup', async () => {
  assert.equal(SAVED_CAR_SAVE_PER_MINUTE, 30);
  assert.equal(SAVED_CAR_SAVE_PER_DAY, 200);
  const windows = savedCarSaveLimitWindows('shopper-1');
  assert.equal(windows[0]?.limit, SAVED_CAR_SAVE_PER_MINUTE);
  assert.equal(windows[0]?.windowMs, DISCOVER_MINUTE_MS);
  assert.equal(windows[1]?.limit, SAVED_CAR_SAVE_PER_DAY);
  assert.equal(windows[1]?.windowMs, DISCOVER_DAY_MS);
  for (const window of windows) {
    assert.equal(window.bucket.length >= 8 && window.bucket.length <= 180, true);
  }
  assert.notEqual(windows[0]?.bucket, windows[1]?.bucket);
  assert.notEqual(windows[0]?.bucket, savedCarListLimitWindows('shopper-1')[0]?.bucket);
  assert.notEqual(
    savedCarSaveLimitWindows('shopper-1')[0]?.bucket,
    savedCarSaveLimitWindows('shopper-2')[0]?.bucket,
  );

  const store = new MemoryRateLimitStore();
  const repo = memoryRepo();
  let lookups = 0;
  const deps = {
    repo,
    ownsDeal: async () => false,
    lookup: async () => {
      lookups += 1;
      return liveDetail();
    },
    now: new Date(MINUTE),
  };
  const limits = { store, nowMs: MINUTE, env: { NODE_ENV: 'test' } as NodeJS.ProcessEnv };

  for (let index = 0; index < SAVED_CAR_SAVE_PER_MINUTE; index += 1) {
    const saved = await saveLimitedSavedCar('shopper-1', { listingId: `mc-save-${index}` }, deps, limits);
    assert.equal(saved.listing?.price, 52900);
  }
  await assert.rejects(
    () => saveLimitedSavedCar('shopper-1', { listingId: 'mc-save-blocked' }, deps, limits),
    (error: unknown) => error instanceof ShopperDealError
      && error.status === 429
      && error.code === 'rate_limited'
      && error.message === SAVED_CAR_SAVE_MINUTE_COPY,
  );
  assert.equal(lookups, SAVED_CAR_SAVE_PER_MINUTE);

  const other = await saveLimitedSavedCar('shopper-2', { listingId: 'mc-save-other' }, deps, limits);
  assert.equal(other.listing?.price, 52900);
  assert.equal(lookups, SAVED_CAR_SAVE_PER_MINUTE + 1);
});

test('the saved-car save day cap returns 429 and does not read another listing', async () => {
  const store = new MemoryRateLimitStore();
  const repo = memoryRepo();
  let lookups = 0;
  const deps = {
    repo,
    ownsDeal: async () => false,
    lookup: async () => {
      lookups += 1;
      return null;
    },
    now: new Date(MINUTE),
  };
  const minutes = Math.ceil(SAVED_CAR_SAVE_PER_DAY / SAVED_CAR_SAVE_PER_MINUTE);
  for (let minute = 0; minute < minutes; minute += 1) {
    const slots = Math.min(
      SAVED_CAR_SAVE_PER_MINUTE,
      SAVED_CAR_SAVE_PER_DAY - minute * SAVED_CAR_SAVE_PER_MINUTE,
    );
    for (let slot = 0; slot < slots; slot += 1) {
      const index = minute * SAVED_CAR_SAVE_PER_MINUTE + slot;
      await saveLimitedSavedCar('shopper-1', { listingId: `mc-day-${index}` }, deps, {
        store,
        nowMs: MINUTE + minute * DISCOVER_MINUTE_MS,
      });
    }
  }
  assert.equal(lookups, SAVED_CAR_SAVE_PER_DAY);
  await assert.rejects(
    () => saveLimitedSavedCar('shopper-1', { listingId: 'mc-day-extra' }, deps, {
      store,
      nowMs: MINUTE + minutes * DISCOVER_MINUTE_MS,
    }),
    (error: unknown) => error instanceof ShopperDealError
      && error.status === 429
      && error.code === 'rate_limited'
      && error.message === SAVED_CAR_SAVE_DAY_COPY,
  );
  assert.equal(lookups, SAVED_CAR_SAVE_PER_DAY);
});

test('a down saved-car save limiter does not call MarketCheck', async () => {
  let lookups = 0;
  await assert.rejects(
    () => saveLimitedSavedCar('shopper-1', { listingId: 'mc-listing-1' }, {
      repo: memoryRepo(),
      ownsDeal: async () => false,
      lookup: async () => {
        lookups += 1;
        return liveDetail();
      },
      now: new Date(MINUTE),
    }, {
      nowMs: MINUTE,
      store: {
        async hit() {
          throw new Error('db down');
        },
      },
    }),
    (error: unknown) => error instanceof ShopperDealError
      && error.status === 503
      && error.code === 'rate_limit_unavailable'
      && error.message === SAVED_CAR_SAVE_UNAVAILABLE_COPY,
  );
  assert.equal(lookups, 0);
});

test('a MarketCheck quota refusal is temporarily unavailable, not a missing listing', async () => {
  const repo = memoryRepo();
  repo.rows.push(savedRow('shopper-1', 1, 'mc-listing-1'));
  await assert.rejects(
    () => listSavedCars('shopper-1', {
      repo,
      ownsDeal: async () => false,
      lookup: async () => {
        throw new McpQuotaError();
      },
      now: new Date('2026-10-14T12:00:00.000Z'),
    }),
    (error: unknown) => error instanceof McpQuotaError,
  );
  assert.equal(repo.rows.length, 1);
  assert.equal(repo.rows[0]?.listingId, 'mc-listing-1');

  await assert.rejects(
    () => saveSavedCar('shopper-1', { listingId: 'mc-quota-new' }, {
      repo: memoryRepo(),
      ownsDeal: async () => false,
      lookup: async () => {
        throw new McpQuotaError(120);
      },
      now: new Date('2026-10-14T12:00:00.000Z'),
    }),
    (error: unknown) => error instanceof McpQuotaError && error.retryAfter === 120,
  );

  const response = shopperPrivateError(new McpQuotaError(120));
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('retry-after'), '120');
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  const body = await response.json() as {
    success: boolean;
    error: { code: string; message: string };
  };
  assert.equal(body.success, false);
  assert.equal(body.error.code, 'upstream_quota');
  assert.equal(body.error.message, 'Live vehicle inventory is temporarily unavailable. Please try again later.');
});
