import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextRequest } from 'next/server';

import CarSharePage, { generateMetadata } from '@/app/(public)/cars/[listingId]/page';
import { resetMarketCheckCacheForTests } from '@/lib/marketcheck/cache-policy';
import { resetMarketCheckUsageForTests } from '@/lib/marketcheck/usage';
import { MemoryRateLimitStore, type RateLimitStore } from '@/lib/public-discover/rate-limit';
import { middleware } from '@/middleware';
import {
  loadPublicShareListing,
  parseShareListingId,
  resetShareListingCacheForTests,
  SHARE_FALLBACK_DESCRIPTION,
  SHARE_FALLBACK_TITLE,
  SHARE_GET_APP_LABEL,
  SHARE_LISTING_GLOBAL_PER_DAY,
  SHARE_LISTING_ID_MAX,
  SHARE_LISTING_IP_PER_DAY,
  shareListingLimitWindows,
  verifiedHttpsPhotoUrl,
  withShareListingLimit,
} from '@/lib/shopper/vdp-share';
import { GET_PATH } from '@/lib/store-links';

const HERE = dirname(fileURLToPath(import.meta.url));
const VIN = '1HGCM82633A004352';
const LISTING_ID = 'mc-listing-1';
const PHOTO = 'https://images.marketcheck.com/rav4.jpg';
const API_KEY = 'test-marketcheck-key-do-not-ship';

const DEALER_NAME = 'Example Motors';
const DEALER_STREET = '123 Secret Street';
const DEALER_PHONE = '(704) 555-0199';
const DEALER_EMAIL = 'sales@example-motors.test';
const DEALER_SITE = 'https://example-motors.test/inventory';
const DEALER_ZIP = '28202';
const STOCK = 'SECRET-STOCK';

function isNotFound(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const digest = (error as { digest?: unknown }).digest;
  return typeof digest === 'string' && digest.endsWith(';404');
}

function pageProps(listingId: string) {
  return { params: Promise.resolve({ listingId }) };
}

function listingPayload(overrides: Record<string, unknown> = {}) {
  return {
    id: LISTING_ID,
    vin: VIN,
    price: 31400,
    miles: 41200,
    inventory_type: 'used',
    stock_no: STOCK,
    heading: `2025 Toyota RAV4 ${VIN}`,
    seller_comments: `Call ${DEALER_PHONE} about ${VIN}`,
    vdp_url: DEALER_SITE,
    build: { year: 2025, make: 'Toyota', model: 'RAV4', trim: 'XLE%20Premium' },
    media: { photo_links: [PHOTO] },
    dealer: {
      name: DEALER_NAME,
      street: DEALER_STREET,
      city: 'Charlotte',
      state: 'NC',
      zip: DEALER_ZIP,
      phone: DEALER_PHONE,
      email: DEALER_EMAIL,
      website: DEALER_SITE,
    },
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function withMarketCheck(
  impl: () => Response | Promise<Response> | never,
  run: (info: { urls: string[]; logs: string[] }) => Promise<void>,
) {
  const urls: string[] = [];
  const logs: string[] = [];
  const originalFetch = globalThis.fetch;
  const originalError = console.error;
  const previousKey = process.env.MARKETCHECK_API_KEY;
  process.env.MARKETCHECK_API_KEY = API_KEY;
  resetMarketCheckUsageForTests();
  resetMarketCheckCacheForTests();
  resetShareListingCacheForTests();
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    urls.push(url);
    return impl();
  }) as typeof fetch;
  console.error = (...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  };
  try {
    await run({ urls, logs });
  } finally {
    globalThis.fetch = originalFetch;
    console.error = originalError;
    resetMarketCheckUsageForTests();
    resetMarketCheckCacheForTests();
    resetShareListingCacheForTests();
    if (previousKey === undefined) delete process.env.MARKETCHECK_API_KEY;
    else process.env.MARKETCHECK_API_KEY = previousKey;
  }
}

function assertNoPrivateListingData(value: string) {
  for (const secret of [VIN, VIN.toLowerCase(), DEALER_NAME, DEALER_STREET, DEALER_PHONE, DEALER_EMAIL, DEALER_SITE, DEALER_ZIP, STOCK, API_KEY, 'seller_comments', 'vdp_url']) {
    assert.equal(value.includes(secret), false, secret);
  }
}

function metaField(value: unknown, key: string): unknown {
  if (!value || typeof value !== 'object' || !(key in value)) return undefined;
  return (value as Record<string, unknown>)[key];
}

function openGraphImageUrls(meta: Awaited<ReturnType<typeof generateMetadata>>): string[] {
  const images = meta.openGraph?.images;
  if (!images) return [];
  const list = Array.isArray(images) ? images : [images];
  return list.map((image) => {
    if (typeof image === 'string') return image;
    if (image instanceof URL) return image.toString();
    return String(image.url);
  });
}

test('parseShareListingId trims, caps length, and keeps the listing id charset', () => {
  assert.equal(parseShareListingId(`  ${LISTING_ID}  `), LISTING_ID);
  assert.equal(parseShareListingId('A.b_c-9'), 'A.b_c-9');
  assert.equal(parseShareListingId('a'.repeat(SHARE_LISTING_ID_MAX)), 'a'.repeat(SHARE_LISTING_ID_MAX));
  for (const raw of [
    '',
    '   ',
    'a'.repeat(SHARE_LISTING_ID_MAX + 1),
    '../etc',
    'a b',
    'a/b',
    '<script>',
    'id?x=1',
    'café',
    'id\nmc',
    'javascript:alert(1)',
    ` ${VIN} `,
  ]) {
    if (raw.trim() === VIN) {
      assert.equal(parseShareListingId(raw), VIN);
      continue;
    }
    assert.equal(parseShareListingId(raw), null, JSON.stringify(raw));
  }
});

test('a live listing renders the share card and Open Graph image without the VIN', async () => {
  await withMarketCheck(() => jsonResponse(listingPayload()), async ({ urls, logs }) => {
    const meta = await generateMetadata(pageProps(`  ${LISTING_ID}  `));
    const html = renderToStaticMarkup(await CarSharePage(pageProps(LISTING_ID)));

    assert.equal(meta.title, '2025 Toyota RAV4 XLE Premium');
    assert.equal(meta.description, '2025 Toyota RAV4 XLE Premium on Drevvy. Asking price $31,400 in Charlotte, NC.');
    assert.equal(meta.openGraph?.title, '2025 Toyota RAV4 XLE Premium');
    assert.equal(meta.openGraph?.description, meta.description);
    assert.equal(meta.openGraph?.url, `https://www.drevvy.com/cars/${LISTING_ID}`);
    assert.equal(metaField(meta.openGraph, 'type'), 'website');
    assert.deepEqual(openGraphImageUrls(meta), [PHOTO]);
    assert.equal(metaField(meta.twitter, 'card'), 'summary_large_image');
    assert.equal(metaField(meta.twitter, 'title'), meta.openGraph?.title);

    assert.equal(html.includes('2025 Toyota RAV4 XLE Premium'), true);
    assert.equal(html.includes('$31,400'), true);
    assert.equal(html.includes('41,200 mi'), true);
    assert.equal(html.includes('Charlotte, NC'), true);
    assert.equal(html.includes(`src="${PHOTO}"`), true);
    assert.equal(html.includes('alt="2025 Toyota RAV4 XLE Premium"'), true);
    assert.equal(html.includes(`href="${GET_PATH}"`), true);
    assert.equal(html.includes(SHARE_GET_APP_LABEL), true);
    assert.equal(html.includes('Open in the Drevvy app'), false);
    assert.equal(html.includes('<script'), false);
    assert.equal(metaField(meta.robots, 'index'), false);
    assert.equal(metaField(meta.robots, 'follow'), false);

    assertNoPrivateListingData(JSON.stringify(meta));
    assertNoPrivateListingData(html);
    assertNoPrivateListingData(logs.join('\n'));
    assert.equal(urls.length, 1);
    for (const url of urls) {
      assert.match(url, new RegExp(`/v2/listing/car/${LISTING_ID}\\?`));
      assert.equal(url.includes(VIN), false);
    }
  });
});

test('invalid listing ids are a 404 and do not call MarketCheck', async () => {
  const originalFetch = globalThis.fetch;
  let called = false;
  globalThis.fetch = (() => {
    called = true;
    throw new Error('fetch should not run');
  }) as typeof fetch;
  try {
    for (const listingId of ['../etc', 'a b', '<script>', 'a'.repeat(SHARE_LISTING_ID_MAX + 1), '', '   ']) {
      await assert.rejects(() => generateMetadata(pageProps(listingId)), isNotFound, listingId);
      await assert.rejects(() => CarSharePage(pageProps(listingId)), isNotFound, listingId);
    }
    assert.equal(called, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('quota, upstream failure, timeout, and a missing listing render the fallback', async () => {
  const abort = new Error('The operation was aborted');
  abort.name = 'AbortError';
  const cases: Array<{ name: string; respond: () => Response | Promise<Response> }> = [
    { name: '402 quota', respond: () => jsonResponse({ message: 'quota' }, 402) },
    {
      name: '429 quota',
      respond: () => jsonResponse({ message: `Monthly API quota exhausted ${VIN}` }, 429),
    },
    { name: '429 rate limit', respond: () => jsonResponse({ message: 'Rate limit exceeded' }, 429) },
    { name: '503', respond: () => new Response(`unavailable ${VIN}`, { status: 503 }) },
    { name: '500', respond: () => new Response(`boom ${VIN}`, { status: 500 }) },
    { name: 'timeout', respond: () => Promise.reject(abort) },
    { name: '404', respond: () => jsonResponse({ message: VIN }, 404) },
    { name: '422', respond: () => jsonResponse({}, 422) },
    { name: 'empty listing', respond: () => jsonResponse({}) },
  ];

  for (const item of cases) {
    await withMarketCheck(item.respond, async ({ logs }) => {
      const meta = await generateMetadata(pageProps(LISTING_ID));
      const html = renderToStaticMarkup(await CarSharePage(pageProps(LISTING_ID)));
      assert.deepEqual(meta.title, { absolute: SHARE_FALLBACK_TITLE }, item.name);
      assert.equal(meta.description, SHARE_FALLBACK_DESCRIPTION, item.name);
      assert.equal(meta.openGraph?.url, `https://www.drevvy.com/cars/${LISTING_ID}`, item.name);
      assert.equal(metaField(meta.openGraph, 'type'), 'website', item.name);
      assert.equal(meta.openGraph?.images, undefined, item.name);
      assert.equal(metaField(meta.twitter, 'card'), 'summary', item.name);
      assert.equal(html.includes(SHARE_FALLBACK_TITLE), true, item.name);
      assert.equal(html.includes(SHARE_FALLBACK_DESCRIPTION), true, item.name);
      assert.equal(html.includes(SHARE_GET_APP_LABEL), true, item.name);
      assert.equal(metaField(meta.robots, 'index'), false, item.name);
      assert.equal(metaField(meta.robots, 'follow'), false, item.name);
      assert.equal(html.includes(`href="${GET_PATH}"`), true, item.name);
      assert.equal(html.includes('<img'), false, item.name);
      assertNoPrivateListingData(JSON.stringify(meta));
      assertNoPrivateListingData(html);
      assertNoPrivateListingData(logs.join('\n'));
      if (item.name !== '404' && item.name !== '422' && item.name !== 'empty listing') {
        assert.match(logs.join('\n'), /vdp_share_unavailable/, item.name);
      }
    });
  }
});

test('a non-https or VIN-bearing photo is left out of og:image', async () => {
  assert.equal(verifiedHttpsPhotoUrl('http://cdn.example/car.jpg'), null);
  assert.equal(verifiedHttpsPhotoUrl('javascript:alert(1)'), null);
  assert.equal(verifiedHttpsPhotoUrl('data:image/png;base64,aaaa'), null);
  assert.equal(verifiedHttpsPhotoUrl(`https://cdn.example/${VIN}/1.jpg`, VIN), null);
  assert.equal(verifiedHttpsPhotoUrl('https://cdn.example/car.jpg?api_key=supersecretvalue'), null);
  assert.equal(verifiedHttpsPhotoUrl(PHOTO), PHOTO);

  await withMarketCheck(() => jsonResponse(listingPayload({
    media: {
      photo_links: [
        'http://cdn.example/car.jpg',
        `https://cdn.example/${VIN}/1.jpg`,
        'https://cdn.example/car.jpg?api_key=supersecretvalue',
      ],
      primary_photo_url: 'http://cdn.example/primary.jpg',
    },
  })), async () => {
    const meta = await generateMetadata(pageProps(LISTING_ID));
    const html = renderToStaticMarkup(await CarSharePage(pageProps(LISTING_ID)));
    assert.equal(meta.openGraph?.images, undefined);
    assert.equal(metaField(meta.twitter, 'card'), 'summary');
    assert.equal(html.includes('<img'), false);
    assert.equal(html.includes('http://'), false);
    assert.equal(html.includes('api_key'), false);
    assert.equal(html.includes('supersecretvalue'), false);
    assert.equal(html.includes(VIN), false);
    assert.equal(JSON.stringify(meta).includes(VIN), false);
    assert.equal(JSON.stringify(meta).includes('http://'), false);
    assert.equal(html.includes('2025 Toyota RAV4 XLE Premium'), true);
    assert.equal(html.includes(`href="${GET_PATH}"`), true);
  });
});

test('an https photo is kept when earlier links are not safe', async () => {
  await withMarketCheck(() => jsonResponse(listingPayload({
    media: {
      photo_links: ['http://cdn.example/car.jpg', PHOTO],
    },
  })), async () => {
    const meta = await generateMetadata(pageProps(LISTING_ID));
    const html = renderToStaticMarkup(await CarSharePage(pageProps(LISTING_ID)));
    assert.deepEqual(openGraphImageUrls(meta), [PHOTO]);
    assert.equal(metaField(meta.twitter, 'card'), 'summary_large_image');
    assert.equal(html.includes(`src="${PHOTO}"`), true);
    assert.equal(html.includes('http://cdn.example'), false);
  });
});

test('markup in the vehicle name is not rendered or placed in metadata', async () => {
  await withMarketCheck(() => jsonResponse(listingPayload({
    build: { year: 2025, make: '<script>alert(1)</script>', model: 'RAV4', trim: 'XLE' },
  })), async () => {
    const meta = await generateMetadata(pageProps(LISTING_ID));
    const html = renderToStaticMarkup(await CarSharePage(pageProps(LISTING_ID)));
    assert.equal(meta.title, '2025 RAV4 XLE');
    assert.equal(html.includes('<script'), false);
    assert.equal(html.includes('alert(1)'), false);
    assert.equal(JSON.stringify(meta).includes('<script'), false);
    assert.equal(html.includes('>2025 RAV4 XLE<'), true);
  });
});

test('share windows hash the IP and keep a separate global daily cap', () => {
  const windows = shareListingLimitWindows('203.0.113.10');
  assert.equal(windows[0]?.limit, SHARE_LISTING_IP_PER_DAY);
  assert.equal(windows[0]?.bucket.startsWith('mc:car:vdp:ip:'), true);
  assert.equal(windows[0]?.bucket.includes('203.0.113.10'), false);
  assert.equal(windows[1]?.bucket, 'mc:car:vdp:g:d');
  assert.equal(windows[1]?.limit, SHARE_LISTING_GLOBAL_PER_DAY);
  assert.equal(windows.some((window) => window.bucket.includes('mc:car:shop:')), false);

  const samePrefix = shareListingLimitWindows('2001:db8:abcd:12::1');
  const samePrefixOther = shareListingLimitWindows('2001:db8:abcd:12::9');
  const otherPrefix = shareListingLimitWindows('2001:db8:abcd:13::1');
  assert.equal(samePrefix[0]?.bucket, samePrefixOther[0]?.bucket);
  assert.notEqual(samePrefix[0]?.bucket, otherPrefix[0]?.bucket);
});

test('a capped share IP or the global daily cap renders the unavailable card', async () => {
  const store = new MemoryRateLimitStore();
  const nowMs = Date.parse('2026-12-13T12:00:00.000Z');
  const limits = { global: 3, ip: 2 };
  await withMarketCheck(() => jsonResponse(listingPayload()), async ({ urls, logs }) => {
    await withShareListingLimit({ store, nowMs, limits }, async () => {
      resetShareListingCacheForTests();
      assert.equal((await loadPublicShareListing('cap-a', '203.0.113.10')).status, 'available');
      resetShareListingCacheForTests();
      assert.equal((await loadPublicShareListing('cap-b', '203.0.113.10')).status, 'available');
      const fetchesAtIpCap = urls.length;
      resetShareListingCacheForTests();
      const blockedIp = await loadPublicShareListing('cap-c', '203.0.113.10');
      assert.equal(blockedIp.status, 'unavailable');
      assert.equal(blockedIp.title, SHARE_FALLBACK_TITLE);
      assert.equal(urls.length, fetchesAtIpCap);

      resetShareListingCacheForTests();
      assert.equal((await loadPublicShareListing('cap-d', '203.0.113.11')).status, 'available');
      const fetchesAtGlobalCap = urls.length;
      resetShareListingCacheForTests();
      const blockedGlobal = await loadPublicShareListing('cap-e', '198.51.100.20');
      assert.equal(blockedGlobal.status, 'unavailable');
      assert.equal(urls.length, fetchesAtGlobalCap);

      resetShareListingCacheForTests();
      const html = renderToStaticMarkup(await CarSharePage(pageProps('cap-e')));
      assert.equal(html.includes(SHARE_FALLBACK_TITLE), true);
      assert.equal(html.includes(SHARE_FALLBACK_DESCRIPTION), true);
      assert.equal(html.includes(SHARE_GET_APP_LABEL), true);
      assert.equal(urls.length, fetchesAtGlobalCap);
      const logged = logs.join('\n');
      assert.match(logged, /"reason":"capped"/);
      assert.equal(logged.includes('203.0.113.10'), false);
      assert.equal(logged.includes('198.51.100.20'), false);
      assertNoPrivateListingData(html);
    });
  });
});

test('a share lookup fails closed to the unavailable card when the counter is down', async () => {
  const nowMs = Date.parse('2026-12-13T12:00:00.000Z');
  await withMarketCheck(() => jsonResponse(listingPayload()), async ({ urls, logs }) => {
    await withShareListingLimit({
      nowMs,
      env: { NODE_ENV: 'production', VERCEL_ENV: 'production' },
    }, async () => {
      const view = await loadPublicShareListing('closed-1', '203.0.113.77');
      assert.equal(view.status, 'unavailable');
      assert.equal(view.title, SHARE_FALLBACK_TITLE);
      assert.equal(urls.length, 0);
      const logged = logs.join('\n');
      assert.match(logged, /"reason":"cap_unavailable"/);
      assert.equal(logged.includes('203.0.113.77'), false);
    });
  });
});

test('generateMetadata and the page share one MarketCheck call', async () => {
  const store = new MemoryRateLimitStore();
  const nowMs = Date.parse('2026-12-13T12:00:00.000Z');
  let hits = 0;
  const counting: RateLimitStore = {
    async hit(bucket, windowStartMs, windowMs, limit, now) {
      hits += 1;
      assert.equal(bucket.startsWith('mc:car:vdp:'), true);
      assert.equal(bucket.includes('unknown'), false);
      return store.hit(bucket, windowStartMs, windowMs, limit, now);
    },
  };
  await withMarketCheck(() => jsonResponse(listingPayload()), async ({ urls }) => {
    await withShareListingLimit({ store: counting, nowMs, limits: { global: 10, ip: 10 } }, async () => {
      await generateMetadata(pageProps(LISTING_ID));
      const html = renderToStaticMarkup(await CarSharePage(pageProps(LISTING_ID)));
      assert.equal(urls.length, 1);
      assert.equal(hits, 2);
      assert.equal(html.includes(SHARE_GET_APP_LABEL), true);
      assert.equal(html.includes('$31,400'), true);
    });
  });
});

test('www and apex /cars links are outside the desk matcher and are not redirected', async () => {
  const middlewareSource = readFileSync(join(HERE, '../../middleware.ts'), 'utf8');
  const matcher = middlewareSource.slice(middlewareSource.lastIndexOf('export const config'));
  assert.equal(matcher.includes("'/cars"), false);
  assert.equal(matcher.includes('"/cars'), false);
  assert.match(matcher, /'\/dealer'/);

  const nextConfig = readFileSync(join(HERE, '../../../next.config.js'), 'utf8');
  assert.equal(nextConfig.includes('/cars'), false);
  assert.equal(nextConfig.includes('async redirects'), false);
  assert.equal(nextConfig.includes('async rewrites'), false);
  assert.match(nextConfig, /source: '\/dealer'/);

  const pageSource = readFileSync(join(HERE, '../../app/(public)/cars/[listingId]/page.tsx'), 'utf8');
  const helperSource = readFileSync(join(HERE, 'vdp-share.ts'), 'utf8');
  assert.equal(pageSource.includes('dangerouslySetInnerHTML'), false);
  assert.equal(pageSource.includes('next/image'), false);
  assert.match(pageSource, /GET_PATH/);
  assert.equal(pageSource.includes('drevvy://'), false);
  assert.match(helperSource, /fetchMarketCheckListing/);
  assert.match(helperSource, /rateLimitIpKey/);
  assert.match(helperSource, /takeDurableLimits/);
  assert.match(helperSource, /reactCache/);
  assert.match(helperSource, /index: false, follow: false/);
  assert.match(pageSource, /SHARE_GET_APP_LABEL/);
  assert.equal(pageSource.includes('SHARE_OPEN_APP_LABEL'), false);
  assert.equal(helperSource.includes('getVehicleDetailMcp'), false);

  const env = process.env as Record<string, string | undefined>;
  const previousUrl = env.NEXT_PUBLIC_SUPABASE_URL;
  const previousKey = env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  delete env.NEXT_PUBLIC_SUPABASE_URL;
  delete env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  try {
    for (const host of ['www.drevvy.com', 'drevvy.com']) {
      const response = await middleware(new NextRequest(`https://${host}/cars/${LISTING_ID}`, { headers: { host } }));
      assert.equal(response.status, 200, host);
      assert.equal(response.headers.get('location'), null, host);
    }
    const dealer = await middleware(new NextRequest('https://www.drevvy.com/dealer', { headers: { host: 'www.drevvy.com' } }));
    assert.equal(dealer.status, 404);
    const apexDealer = await middleware(new NextRequest('https://drevvy.com/dealer/inbox', { headers: { host: 'drevvy.com' } }));
    assert.equal(apexDealer.status, 404);
  } finally {
    if (previousUrl === undefined) delete env.NEXT_PUBLIC_SUPABASE_URL;
    else env.NEXT_PUBLIC_SUPABASE_URL = previousUrl;
    if (previousKey === undefined) delete env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    else env.NEXT_PUBLIC_SUPABASE_ANON_KEY = previousKey;
  }
});
