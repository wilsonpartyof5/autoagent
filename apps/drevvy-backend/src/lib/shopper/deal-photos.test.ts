import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { resetMarketCheckCacheForTests } from '@/lib/marketcheck/cache-policy';

import {
  DEAL_PHOTO_LIST_CAP,
  DEAL_PHOTO_LOOKUP_CONCURRENCY,
  enrichShopperDealReads,
  liveMarketCheckDealPhoto,
  safeDealPhotoUrl,
  type DealPhotoSubject,
} from './deal-photos';
import {
  listShopperDeals,
  shopperPrivateJson,
  type NewShopperDeal,
  type ShopperDealRepository,
  type ShopperDealRow,
} from './deals';

const HERE = dirname(fileURLToPath(import.meta.url));
const PHOTO = 'https://cdn.dealer.example/tahoe.jpg';
const VIN = '1GNSKCKD5RR123456';

type Deal = DealPhotoSubject & {
  id: string;
  status: 'interested' | 'negotiating' | 'accepted' | 'closed';
  outreachLockedUntilPaid: true;
  vehicle: { year: number; make: string; model: string; price: number; vin?: string; thumbnailUrl?: string };
  createdAt: string;
  updatedAt: string;
  endState: 'open' | 'sold' | 'ended_no_response' | 'dealer_declined';
  findSimilar: boolean;
  visit?: { latitude: number };
  fairPrice?: { price: number; fromCache: boolean };
  photoUrl?: string | null;
};

const DEAL_KEYS = [
  'createdAt',
  'endState',
  'findSimilar',
  'id',
  'listingId',
  'outreachLockedUntilPaid',
  'photoUrl',
  'status',
  'updatedAt',
  'vehicle',
].sort();

function openDeal(listingId: string, vin?: string, id: string = randomUUID()): Deal {
  return {
    id,
    listingId,
    status: 'interested',
    outreachLockedUntilPaid: true,
    vehicle: {
      year: 2024,
      make: 'Chevrolet',
      model: 'Tahoe',
      price: 52900,
      ...(vin ? { vin } : {}),
    },
    createdAt: '2026-10-01T16:00:00.000Z',
    updatedAt: '2026-10-01T16:00:00.000Z',
    endState: 'open',
    findSimilar: false,
  };
}

function handlerSource(source: string, name: string, next: string): string {
  const start = source.indexOf(`export async function ${name}`);
  const end = source.indexOf(`export async function ${next}`);
  assert.ok(start >= 0 && end > start);
  return source.slice(start, end);
}

function assertNoDealWrite(source: string): void {
  assert.equal(source.includes('.insert('), false);
  assert.equal(source.includes('.update('), false);
  assert.equal(source.includes('.upsert('), false);
  assert.equal(source.includes('.from('), false);
  assert.equal(source.includes('createAdminClient'), false);
  assert.equal(source.includes('getVehicleDetailMcp'), false);
}

test('GET /api/consumer/deals and GET /api/consumer/deals/[id] add a live photoUrl', async () => {
  const listRoute = readFileSync(join(HERE, '../../app/api/consumer/deals/route.ts'), 'utf8');
  const detailRoute = readFileSync(join(HERE, '../../app/api/consumer/deals/[id]/route.ts'), 'utf8');
  const listGet = handlerSource(listRoute, 'GET', 'POST');
  const detailGet = handlerSource(detailRoute, 'GET', 'PATCH');
  assert.match(listGet, /enrichShopperDealReads\(result\.deals, \{ mode: 'list' \}\)/);
  assert.match(listGet, /shopperPrivateJson\(\{ success: true, data: result\.deals, credits: result\.credits \}\)/);
  assert.match(detailGet, /enrichShopperDealReads\(\[loaded\], \{ mode: 'detail' \}\)/);
  assert.match(detailGet, /shopperPrivateJson\(\{ success: true, data \}\)/);
  assert.match(listGet, /withMarketCheckContext/);
  assert.match(detailGet, /withMarketCheckContext/);
  assertNoDealWrite(listGet);
  assertNoDealWrite(detailGet);
  const helper = readFileSync(join(HERE, 'deal-photos.ts'), 'utf8');
  assert.equal(helper.includes('.insert('), false);
  assert.equal(helper.includes('.update('), false);
  assert.equal(helper.includes('.upsert('), false);
  assert.equal(helper.includes('createAdminClient'), false);
  assert.equal(helper.includes('supabase'), false);
  assert.match(helper, /getVehicleDetailMcp\(listingId, vin \?\? undefined, \['listing'\]\)/);

  const { GET: listDeals } = await import('@/app/api/consumer/deals/route');
  const { GET: readDeal } = await import('@/app/api/consumer/deals/[id]/route');
  const list = await listDeals(new Request('https://shop.example/api/consumer/deals') as never);
  const one = await readDeal(
    new Request('https://shop.example/api/consumer/deals/x') as never,
    { params: Promise.resolve({ id: 'x' }) },
  );
  for (const response of [list, one]) {
    assert.equal(response.status, 401);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
  }

  let calls = 0;
  const listed = openDeal('mc-listing-1', VIN);
  listed.visit = { latitude: 35.2 };
  listed.fairPrice = { price: 50100, fromCache: false };
  const duplicate = openDeal('mc-listing-1', VIN);
  const enriched = await enrichShopperDealReads([listed, duplicate], {
    mode: 'list',
    lookup: async (listingId, vin) => {
      calls += 1;
      assert.equal(listingId, 'mc-listing-1');
      assert.equal(vin, VIN);
      return {
        photoUrls: [PHOTO, 'http://cdn.dealer.example/skip.jpg'],
        location: { dealerName: 'Secret Dealer', dealerPhone: '803-555-0199' },
      };
    },
  });
  assert.equal(calls, 1);
  assert.equal(enriched[0]?.photoUrl, PHOTO);
  assert.equal(enriched[1]?.photoUrl, PHOTO);
  assert.equal(enriched[0]?.visit?.latitude, 35.2);
  assert.equal(enriched[0]?.fairPrice?.price, 50100);
  assert.equal('photoUrl' in listed, false);

  const listBody = await shopperPrivateJson({
    success: true,
    data: enriched,
    credits: { balance: 1 },
  }).json() as { success: boolean; data: Deal[]; credits: { balance: number } };
  assert.equal(listBody.success, true);
  assert.equal(listBody.credits.balance, 1);
  assert.deepEqual(Object.keys(listBody.data[0] ?? {}).sort(), [...DEAL_KEYS, 'fairPrice', 'visit'].sort());
  assert.equal(listBody.data[0]?.vehicle.price, 52900);
  assert.equal(JSON.stringify(listBody).includes('Secret Dealer'), false);
  assert.equal(JSON.stringify(listBody).includes('803-555-0199'), false);
  assert.equal(listBody.data[0]?.photoUrl, PHOTO);

  const closed = { ...openDeal('mc-closed-1'), status: 'closed' as const, endState: 'sold' as const };
  const [detail] = await enrichShopperDealReads([closed], {
    mode: 'detail',
    lookup: async () => ({ photoUrls: [PHOTO] }),
  });
  const detailResponse = shopperPrivateJson({ success: true, data: detail });
  assert.equal(detailResponse.headers.get('cache-control'), 'private, no-store');
  const detailBody = await detailResponse.json() as { success: boolean; data: Deal };
  assert.equal(detailBody.success, true);
  assert.equal(detailBody.data.photoUrl, PHOTO);
  assert.equal(detailBody.data.status, 'closed');
  assert.deepEqual(Object.keys(detailBody.data).sort(), DEAL_KEYS);
});

test('identical listing ids and VINs share one live photo lookup', async () => {
  const seen: string[] = [];
  const deals = [
    openDeal('mc-same', VIN),
    openDeal('mc-same', '1gnskckd5rr123456'),
    openDeal('mc-other', VIN),
    openDeal('mc-plain'),
    openDeal('mc-plain'),
  ];
  const enriched = await enrichShopperDealReads(deals, {
    mode: 'list',
    lookup: async (listingId, vin) => {
      seen.push(`${listingId}:${vin ?? ''}`);
      return { primaryPhotoUrl: `https://cdn.dealer.example/${listingId}.jpg` };
    },
  });
  assert.deepEqual(seen, [`mc-same:${VIN}`, 'mc-plain:']);
  assert.equal(enriched[0]?.photoUrl, 'https://cdn.dealer.example/mc-same.jpg');
  assert.equal(enriched[1]?.photoUrl, enriched[0]?.photoUrl);
  assert.equal(enriched[2]?.photoUrl, enriched[0]?.photoUrl);
  assert.equal(enriched[3]?.photoUrl, 'https://cdn.dealer.example/mc-plain.jpg');
  assert.equal(enriched[4]?.photoUrl, enriched[3]?.photoUrl);
});

test('a list reads at most 20 open deals and keeps concurrency bounded', async () => {
  assert.equal(DEAL_PHOTO_LIST_CAP, 20);
  assert.equal(DEAL_PHOTO_LOOKUP_CONCURRENCY, 4);

  const deals = [
    { ...openDeal('mc-closed'), status: 'closed' as const, endState: 'sold' as const },
    ...Array.from({ length: 22 }, (_, index) => openDeal(`mc-cap-${index}`)),
  ];
  deals.push(openDeal('mc-cap-0'));
  const seen: string[] = [];
  let active = 0;
  let maxActive = 0;
  let release: () => void = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started = 0;

  const enriched = await enrichShopperDealReads(deals, {
    mode: 'list',
    lookup: async (listingId) => {
      seen.push(listingId);
      active += 1;
      maxActive = Math.max(maxActive, active);
      started += 1;
      if (started === DEAL_PHOTO_LOOKUP_CONCURRENCY) release();
      await released;
      active -= 1;
      return { photoUrls: [`https://cdn.dealer.example/${listingId}.jpg`] };
    },
  });

  assert.equal(seen.length, DEAL_PHOTO_LIST_CAP);
  assert.deepEqual(seen, Array.from({ length: 20 }, (_, index) => `mc-cap-${index}`));
  assert.equal(maxActive <= DEAL_PHOTO_LOOKUP_CONCURRENCY, true);
  assert.equal(enriched[0]?.photoUrl, null);
  assert.equal(enriched[1]?.photoUrl, 'https://cdn.dealer.example/mc-cap-0.jpg');
  assert.equal(enriched[20]?.photoUrl, 'https://cdn.dealer.example/mc-cap-19.jpg');
  assert.equal(enriched[21]?.photoUrl, null);
  assert.equal(enriched[22]?.photoUrl, null);
  assert.equal(enriched[23]?.photoUrl, enriched[1]?.photoUrl);
});

test('MarketCheck failures, timeouts, and unsafe photo URLs are photoUrl null', async () => {
  assert.equal(safeDealPhotoUrl('http://cdn.dealer.example/a.jpg'), null);
  assert.equal(safeDealPhotoUrl('ftp://cdn.dealer.example/a.jpg'), null);
  assert.equal(safeDealPhotoUrl('javascript:alert(1)'), null);
  assert.equal(safeDealPhotoUrl('https://cdn.dealer.example/a.jpg?api_key=secret'), null);
  assert.equal(safeDealPhotoUrl('https://cdn.dealer.example/coming_soon.jpg'), null);
  assert.equal(safeDealPhotoUrl('not a url'), null);
  assert.equal(safeDealPhotoUrl({ photoUrls: ['http://cdn.dealer.example/a.jpg', PHOTO] }), PHOTO);
  assert.equal(safeDealPhotoUrl({ media: { photo_links: ['https://cdn.dealer.example/from-media.jpg'] } }), 'https://cdn.dealer.example/from-media.jpg');

  const started = Date.now();
  const enriched = await enrichShopperDealReads([
    openDeal('mc-down'),
    openDeal('mc-slow'),
    openDeal('mc-http'),
    openDeal('mc-secret'),
    openDeal('mc-ok'),
  ], {
    mode: 'list',
    timeoutMs: 40,
    lookup: async (listingId) => {
      if (listingId === 'mc-down') throw new Error('MarketCheck rate limited');
      if (listingId === 'mc-slow') return new Promise(() => {});
      if (listingId === 'mc-http') return { photoUrls: ['http://cdn.dealer.example/a.jpg'] };
      if (listingId === 'mc-secret') return { photoUrls: ['https://cdn.dealer.example/a.jpg?api_key=secret'] };
      return { photoUrls: [PHOTO] };
    },
  });
  assert.ok(Date.now() - started < 1_000);
  assert.equal(enriched[0]?.photoUrl, null);
  assert.equal(enriched[1]?.photoUrl, null);
  assert.equal(enriched[2]?.photoUrl, null);
  assert.equal(enriched[3]?.photoUrl, null);
  assert.equal(enriched[4]?.photoUrl, PHOTO);
  assert.equal(enriched[4]?.listingId, 'mc-ok');
});

test('a photo read does not write the deal, and a stored thumbnail is not reused', async () => {
  const writes = { insert: 0, close: 0, discard: 0 };
  const rows: ShopperDealRow[] = [];
  const repo: ShopperDealRepository = {
    async findOpen() {
      return null;
    },
    async insert(deal) {
      writes.insert += 1;
      const now = '2026-10-01T16:00:00.000Z';
      const row: ShopperDealRow = {
        id: randomUUID(),
        consumerUserId: deal.consumerUserId,
        listingId: deal.listingId,
        status: 'interested',
        outreachLockedUntilPaid: true,
        vehicle: deal.vehicle,
        createdAt: now,
        updatedAt: now,
      };
      rows.push(row);
      return row;
    },
    async list(consumerUserId) {
      return rows.filter((row) => row.consumerUserId === consumerUserId);
    },
    async get() {
      return null;
    },
    async close() {
      writes.close += 1;
      return null;
    },
    async discard() {
      writes.discard += 1;
    },
  };

  const created = await repo.insert({
    consumerUserId: 'shopper-1',
    listingId: 'mc-listing-1',
    status: 'interested',
    outreachLockedUntilPaid: true,
    vehicle: {
      year: 2024,
      make: 'Chevrolet',
      model: 'Tahoe',
      price: 52900,
      vin: VIN,
      thumbnailUrl: 'https://cdn.dealer.example/stored.jpg',
    },
  } satisfies NewShopperDeal);
  const stored = JSON.stringify(rows);
  const [deal] = await listShopperDeals(repo, 'shopper-1');
  assert.ok(deal);
  const withThumb = {
    ...openDeal(deal.listingId, VIN, created.id),
    vehicle: { ...openDeal(deal.listingId).vehicle, vin: VIN, thumbnailUrl: 'https://cdn.dealer.example/stored.jpg' },
  };
  const [miss] = await enrichShopperDealReads([withThumb], {
    mode: 'list',
    lookup: async () => null,
  });
  assert.equal(miss?.photoUrl, null);
  assert.equal(miss?.vehicle.thumbnailUrl, 'https://cdn.dealer.example/stored.jpg');

  const [hit] = await enrichShopperDealReads([withThumb], {
    mode: 'list',
    lookup: async () => ({ photoUrls: [PHOTO] }),
  });
  assert.equal(hit?.photoUrl, PHOTO);
  assert.equal(writes.insert, 1);
  assert.equal(writes.close, 0);
  assert.equal(writes.discard, 0);
  assert.equal(JSON.stringify(rows), stored);
  assert.equal(JSON.stringify(rows).includes(PHOTO), false);
  assert.equal(JSON.stringify(rows).includes('photoUrl'), false);
});

test('missing MarketCheck credentials and a failed listing read yield photoUrl null', async () => {
  const previousKey = process.env.MARKETCHECK_API_KEY;
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    throw new Error('network should not be called');
  }) as typeof fetch;
  try {
    delete process.env.MARKETCHECK_API_KEY;
    const [unconfigured] = await enrichShopperDealReads([openDeal('mc-listing-1', VIN)], { mode: 'detail' });
    assert.equal(unconfigured?.photoUrl, null);
    assert.equal(await liveMarketCheckDealPhoto('mc-listing-1', VIN), null);
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = original;
    if (previousKey === undefined) delete process.env.MARKETCHECK_API_KEY;
    else process.env.MARKETCHECK_API_KEY = previousKey;
  }
});

test('a live listing photo is returned and a MarketCheck error stays null', async () => {
  const previousKey = process.env.MARKETCHECK_API_KEY;
  const original = globalThis.fetch;
  process.env.MARKETCHECK_API_KEY = 'test-marketcheck-key-do-not-ship';
  resetMarketCheckCacheForTests();
  const calls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    assert.equal(url.includes('test-marketcheck-key-do-not-ship'), true);
    if (url.includes('/v2/listing/car/mc-missing')) {
      return new Response('nope', { status: 404 });
    }
    if (url.includes('/v2/listing/car/mc-limited')) {
      return new Response('slow down', { status: 429, headers: { 'retry-after': '1' } });
    }
    if (url.includes('/v2/listing/car/mc-bad-photo')) {
      return new Response(JSON.stringify({
        id: 'mc-bad-photo',
        price: 1000,
        build: { year: 2020, make: 'Honda', model: 'Civic' },
        media: {
          photo_links: [
            'https://cdn.dealer.example/civic.jpg?api_key=secret',
            'https://cdn.dealer.example/coming_soon.jpg',
          ],
          primary_photo_url: 'ftp://cdn.dealer.example/civic.jpg',
          photo_url: 'http://user:pass@cdn.dealer.example/civic.jpg',
        },
        dealer: { name: 'Secret Dealer', phone: '803-555-0199' },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({
      id: 'mc-listing-1',
      price: 52900,
      miles: 12000,
      inventory_type: 'used',
      build: { year: 2024, make: 'Chevrolet', model: 'Tahoe', trim: 'LT' },
      media: { photo_links: [PHOTO] },
      dealer: { name: 'Secret Dealer', phone: '803-555-0199', city: 'Charlotte', state: 'NC' },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

  try {
    const enriched = await enrichShopperDealReads([
      openDeal('mc-listing-1'),
      openDeal('mc-listing-1'),
      openDeal('mc-missing'),
      openDeal('mc-limited'),
      openDeal('mc-bad-photo'),
    ], { mode: 'list' });
    assert.equal(enriched[0]?.photoUrl, PHOTO);
    assert.equal(enriched[1]?.photoUrl, PHOTO);
    assert.equal(enriched[2]?.photoUrl, null);
    assert.equal(enriched[3]?.photoUrl, null);
    assert.equal(enriched[4]?.photoUrl, null);
    assert.equal(calls.length, 4);
    const body = JSON.stringify(enriched);
    assert.equal(body.includes('Secret Dealer'), false);
    assert.equal(body.includes('803-555-0199'), false);
    assert.equal(body.includes('test-marketcheck-key-do-not-ship'), false);
    assert.equal(body.includes('api_key'), false);
  } finally {
    globalThis.fetch = original;
    resetMarketCheckCacheForTests();
    if (previousKey === undefined) delete process.env.MARKETCHECK_API_KEY;
    else process.env.MARKETCHECK_API_KEY = previousKey;
  }
});
