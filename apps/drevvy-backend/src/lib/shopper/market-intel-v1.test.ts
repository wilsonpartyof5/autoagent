import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';

import type { FairPriceComp } from '@/lib/marketcheck/price';

import { MarketCheckUpstreamError, McpRateLimitError } from '@/lib/marketcheck/mcp-client';
import { FAIR_PRICE_GLOBAL_DAILY_CAP, resetFairPriceGuardsForTests, tryConsumeFairPriceCall } from '@/lib/marketcheck/price';

import { loadShopperMarketIntel, marketIntelHasValue, toStoredMarketIntel } from './market-intel';
import {
  FAIR_BAND,
  HIGH_BAND,
  MARKET_INTEL_CALL_BUDGET,
  MARKET_INTEL_PARTIAL_MS,
  MIN_SHOW,
  UNLOCK_PARTIALS_MAX,
  buildMarketIntelV1,
  loadMarketIntelV1,
  resetMarketIntelUnlockCacheForTests,
  unlockPartialCacheSizeForTests,
  type IntelInputs,
  type Subject,
} from './market-intel-v1';

function subject(overrides: Partial<Subject> = {}): Subject {
  return {
    id: 'mc-jeep-1',
    vin: '1C4HJXDG5LW123456',
    year: 2020,
    make: 'Jeep',
    model: 'Wrangler',
    trim: 'Limited',
    condition: 'used',
    price: 26724,
    miles: 83609,
    domActive: 40,
    dosActive: 12,
    refPrice: null,
    refPriceDate: null,
    dealerName: 'Example Jeep',
    dealerType: 'franchise',
    zip: '62701',
    latitude: null,
    longitude: null,
    ...overrides,
  };
}

function comp(
  id: string,
  price: number,
  miles: number | null,
  overrides: Partial<FairPriceComp> = {},
): FairPriceComp {
  return {
    id,
    vin: null,
    price,
    daysOnMarket: 10,
    year: 2020,
    trim: 'Limited',
    miles,
    distanceMiles: 12,
    dealerName: null,
    vdpUrl: null,
    ...overrides,
  };
}

/** 2017 Explorer Base. Listing id starts with the VIN, which the refund log must not print. */
function explorer(idSuffix = 'listing'): Subject {
  const car = subject();
  return subject({
    id: `${car.vin}-${idSuffix}`,
    year: 2017,
    make: 'Ford',
    model: 'Explorer',
    trim: 'Base',
    price: 14900,
    miles: 98000,
  });
}

function liveSearch(prices: number[]) {
  return {
    num_found: prices.length,
    listings: prices.map((price) => ({ price, dom_active: 14 })),
  };
}

function inputs(partial: Partial<IntelInputs> = {}): IntelInputs {
  return {
    subject: subject(),
    fairPrice: null,
    usedComps: null,
    usedCompsRadius: null,
    newComps: null,
    newCompsRadius: null,
    cheaper: null,
    cheaperRadius: null,
    history: null,
    mds: null,
    recents: null,
    recentsRadius: null,
    neovin: null,
    incentives: null,
    today: new Date('2026-11-24T12:00:00Z'),
    ...partial,
  };
}

const JEEP_PRICES = [22000, 23000, 24000, 25000, 25500, 26000, 26500, 27000, 28000, 29000, 30000, 31000];

function jeepInputs(overrides: Partial<IntelInputs> = {}): IntelInputs {
  return inputs({
    fairPrice: {
      price: 25151,
      msrp: 51875,
      comparables: JEEP_PRICES.map((price, index) => comp(`c${index}`, price, 80000)),
    },
    cheaper: {
      num_found: 2,
      listings: [
        {
          id: 'cheap-1',
          vin: 'OTHERVIN000000001',
          price: 24000,
          miles: 70000,
          dist: 18,
          build: { year: 2020, make: 'Jeep', model: 'Wrangler', trim: 'Sport' },
        },
      ],
    },
    cheaperRadius: 80,
    mds: { mds: 45, total_active_cars_for_ymmt: 20, total_cars_sold_in_last_45_days: 9 },
    recents: {
      num_found: 8,
      stats: { price: { median: 24000, percentiles: { '25.0': 22000, '50.0': 24000, '75.0': 26000 } } },
    },
    ...overrides,
  });
}

function shownText(card: ReturnType<typeof buildMarketIntelV1>): string {
  return card.lines
    .filter((line) => line.shown)
    .map((line) => [line.text, line.detail].filter(Boolean).join(' '))
    .join('\n');
}

test('deal bands stay at the patch cutoffs', () => {
  assert.equal(FAIR_BAND, 0.03);
  assert.equal(HIGH_BAND, 0.08);
  assert.equal(MIN_SHOW, 3);
});

test('a mile-matched used car shows the deal score and the range', () => {
  const card = buildMarketIntelV1(jeepInputs());
  const deal = card.lines.find((line) => line.key === 'deal_score');
  assert.equal(deal?.shown, true);
  assert.equal(deal?.text, 'A bit high: $1,573 over the fair price');
  assert.match(deal?.detail ?? '', /Fair price \$25,151\./);
  assert.match(deal?.detail ?? '', /Most cars like this:/);
  assert.equal(card.similar?.mileMatched, true);
  assert.ok(card.similar?.low != null && card.similar?.high != null);

  const copy = shownText(card);
  assert.equal(/\bsold\b/i.test(copy), false);
  assert.equal(/days of supply/i.test(copy), false);
  assert.equal(copy.includes('%'), false);
  assert.match(copy, /About 45 days to sell\./);
  assert.match(copy, /These are not final sale prices\./);
  assert.match(copy, /It cost about \$51,875 new\. They ask \$26,724 now\./);
  assert.match(copy, /within 80 miles/);
  assert.equal(/discount|%\s*off|\boff\b|savings/i.test(copy), false);
});

test('the range stays hidden when the cars are not mile-matched', () => {
  const noMiles = buildMarketIntelV1(jeepInputs({ subject: subject({ miles: null }) }));
  assert.equal(noMiles.similar?.mileMatched, false);
  assert.equal(noMiles.similar?.low, null);
  assert.equal(noMiles.similar?.high, null);
  const hiddenDeal = noMiles.lines.find((line) => line.key === 'deal_score');
  assert.equal((hiddenDeal?.detail ?? '').includes('Most cars like this'), false);

  const farMiles = buildMarketIntelV1(jeepInputs({
    fairPrice: {
      price: 25151,
      msrp: 51875,
      comparables: JEEP_PRICES.map((price, index) => comp(`far${index}`, price, 10000)),
    },
  }));
  assert.equal(farMiles.similar?.mileMatched, false);
  assert.equal(farMiles.similar?.low, null);
  assert.equal(farMiles.similar?.high, null);
});

test('no fair price is not stored, so the key can be refunded', () => {
  const card = buildMarketIntelV1(jeepInputs({ fairPrice: null }));
  const deal = card.lines.find((line) => line.key === 'deal_score');
  assert.equal(deal?.shown, false);
  assert.equal(card.fairPrice, null);
  assert.equal(toStoredMarketIntel(card), null);
});

test('five live comps store a band when price comps are thinner than the minimum', () => {
  const card = buildMarketIntelV1(inputs({
    subject: explorer(),
    fairPrice: {
      price: 15000,
      msrp: 32000,
      comparables: [comp('other-trim', 14000, 90000, { year: 2017, trim: 'XLT' })],
    },
    usedComps: liveSearch([14000, 14500, 15000, 15500, 16000]),
    usedCompsRadius: 100,
  }));
  assert.equal(card.similar?.count, 5);
  assert.match(card.similar?.rule ?? '', /^live search:/);
  assert.equal(card.similar?.mileMatched, true);
  assert.equal(card.similar?.searchedMiles, 100);
  const stored = toStoredMarketIntel(card);
  assert.ok(stored);
  assert.equal(stored.comparablesCount, 5);
  assert.equal(stored.fairVehiclePrice, 15000);
  assert.equal(marketIntelHasValue(stored), true);
  assert.ok(stored.lowPrice != null && stored.medianPrice != null && stored.highPrice != null);
  assert.ok(stored.lowPrice <= stored.medianPrice && stored.medianPrice <= stored.highPrice);
});

test('two comps still have no stored band, so the key is refunded', () => {
  const card = buildMarketIntelV1(inputs({
    subject: explorer(),
    fairPrice: {
      price: 15000,
      msrp: 32000,
      comparables: [14000, 16000].map((price, index) => comp(`p${index}`, price, 95000, { year: 2017, trim: 'Base' })),
    },
    usedComps: liveSearch([10000, 11000]),
    usedCompsRadius: 100,
  }));
  assert.equal(card.similar?.count, 2);
  assert.match(card.similar?.rule ?? '', /^price comps:/);
  assert.equal(card.fairPrice, 15000);
  assert.equal(toStoredMarketIntel(card), null);
  assert.equal(marketIntelHasValue(null), false);
});

test('a no-value refund logs the reason and does not log the VIN', () => {
  const car = explorer('refund-log');
  const card = buildMarketIntelV1(inputs({
    subject: car,
    fairPrice: {
      price: 15000,
      msrp: 32000,
      comparables: [14000, 16000].map((price, index) => comp(`p${index}`, price, 95000, { year: 2017, trim: 'Base' })),
    },
    usedComps: liveSearch([10000, 11000]),
    usedCompsRadius: 100,
  }));
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };
  try {
    assert.equal(toStoredMarketIntel(card), null);
  } finally {
    console.warn = original;
  }
  const expectedHash = createHash('sha256').update(car.id).digest('hex').slice(0, 12);
  const logs = warnings
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((entry) => entry.event === 'market_intel_refund_reason' && entry.listingIdHash === expectedHash);
  assert.equal(logs.length, 1);
  const log = logs[0];
  assert.deepEqual(Object.keys(log).sort(), [
    'compSource',
    'event',
    'hasFairPrice',
    'listingIdHash',
    'mileMatched',
    'rule',
    'similarCount',
  ]);
  assert.equal(log.event, 'market_intel_refund_reason');
  assert.equal(log.similarCount, 2);
  assert.equal(log.compSource, 'price');
  assert.equal(log.hasFairPrice, true);
  assert.equal(log.mileMatched, true);
  assert.match(String(log.rule), /^price comps:/);
  assert.equal(log.listingIdHash, expectedHash);
  const text = warnings.find((line) => line.includes(expectedHash)) ?? '';
  assert.equal(text.includes(car.vin), false);
  assert.equal(text.includes(car.id), false);
  assert.equal(text.includes(String(car.price)), false);
  assert.equal(text.includes('15000'), false);
  assert.equal(text.includes('32000'), false);
  assert.equal(text.includes('userId'), false);
  assert.equal(text.includes('@'), false);
});

test('maker deals are real offers and each one says when it ends', () => {
  const card = buildMarketIntelV1(inputs({
    subject: subject({
      condition: 'new',
      price: 43000,
      miles: 12,
      model: 'Wrangler',
    }),
    newComps: {
      num_found: 4,
      listings: [40000, 42000, 44000, 46000].map((price, index) => ({
        vin: `NEWVIN${index}`,
        price,
        dom_active: 10,
      })),
    },
    neovin: { combined_msrp: 46000 },
    incentives: {
      listings: [{
        offer: {
          vehicles: [{ model: 'Wrangler', year: 2020 }],
          valid_through: '2026-12-31',
          offer_type: 'lease',
          titles: ['Holiday lease'],
          amounts: [{ monthly: 399, term: 36 }],
          due_at_signing: 2999,
        },
      }],
    },
  }));
  const deals = card.lines.find((line) => line.key === 'maker_deals');
  assert.equal(deals?.shown, true);
  assert.match(deals?.detail ?? '', /Ends Dec 31\./);
  assert.equal(card.similar?.mileMatched, false);
  assert.equal(card.similar?.low, null);
  const used = buildMarketIntelV1(jeepInputs());
  assert.equal(used.lines.find((line) => line.key === 'maker_deals')?.shown, false);
});

test('a new car talks about the typical asking price and never says fair', () => {
  const card = buildMarketIntelV1(inputs({
    subject: subject({ condition: 'new', price: 40000, miles: 8, model: 'Wrangler' }),
    newComps: {
      num_found: 4,
      listings: [42000, 44000, 46000, 48000].map((price, index) => ({
        vin: `NEWVIN${index}`,
        price,
        dom_active: 10,
      })),
    },
  }));
  const deal = card.lines.find((line) => line.key === 'deal_score');
  assert.equal(deal?.shown, true);
  assert.equal(deal?.title, 'Typical asking price');
  assert.match(deal?.text ?? '', /under the typical asking price/);
  assert.match(deal?.detail ?? '', /^Typical asking price /);
  const shown = card.lines.filter((line) => line.shown).map((line) => `${line.title} ${line.text} ${line.detail ?? ''}`).join('\n');
  assert.equal(/fair/i.test(shown), false);
  const used = buildMarketIntelV1(jeepInputs());
  assert.match(used.lines.find((line) => line.key === 'deal_score')?.text ?? '', /fair price/);
});

test('no fair price stops before more paid calls, and a retry does not pay again', async () => {
  const previous = process.env.FAIR_PRICE_SPEND_ENABLED;
  process.env.FAIR_PRICE_SPEND_ENABLED = 'true';
  resetMarketIntelUnlockCacheForTests();
  const paths: string[] = [];
  const listing = {
    id: 'budget-used',
    vin: '1C4HJXDG5LW123456',
    price: 26724,
    miles: 83609,
    inventory_type: 'used',
    build: { year: 2020, make: 'Jeep', model: 'Wrangler', trim: 'Limited' },
    dealer: { zip: '28202' },
  };
  try {
    const get = async (path: string) => {
      paths.push(path);
      if (path.startsWith('listing/')) return listing;
      throw new Error(`unexpected ${path}`);
    };
    const first = await loadMarketIntelV1({
      listingId: 'budget-used',
      get: get as never,
      loadPrice: async () => null,
    });
    assert.equal(first.definitiveEmpty, true);
    assert.equal(first.upstreamRetry, false);
    assert.deepEqual(paths, ['listing/car/budget-used']);
    const second = await loadMarketIntelV1({
      listingId: 'budget-used',
      get: get as never,
      loadPrice: async () => { throw new Error('paid again'); },
    });
    assert.equal(second.definitiveEmpty, true);
    assert.deepEqual(paths, ['listing/car/budget-used']);
  } finally {
    resetMarketIntelUnlockCacheForTests();
    if (previous === undefined) delete process.env.FAIR_PRICE_SPEND_ENABLED;
    else process.env.FAIR_PRICE_SPEND_ENABLED = previous;
  }
});

test('a 402 is a retry, not an empty quote', async () => {
  const previous = process.env.FAIR_PRICE_SPEND_ENABLED;
  process.env.FAIR_PRICE_SPEND_ENABLED = 'true';
  resetMarketIntelUnlockCacheForTests();
  try {
    const result = await loadMarketIntelV1({
      listingId: 'retry-used',
      get: async () => ({
        id: 'retry-used',
        vin: '1C4HJXDG5LW123456',
        price: 26724,
        miles: 83609,
        inventory_type: 'used',
        build: { year: 2020, make: 'Jeep', model: 'Wrangler' },
        dealer: { zip: '28202' },
      }),
      loadPrice: async () => {
        throw new MarketCheckUpstreamError('quota', 402);
      },
    });
    assert.equal(result.upstreamRetry, true);
    assert.equal(result.definitiveEmpty, false);
    assert.equal(result.card, null);
  } finally {
    resetMarketIntelUnlockCacheForTests();
    if (previous === undefined) delete process.env.FAIR_PRICE_SPEND_ENABLED;
    else process.env.FAIR_PRICE_SPEND_ENABLED = previous;
  }
});

test('a 429, a 402, and a timeout log the endpoint and stay retryable', async () => {
  const previous = process.env.FAIR_PRICE_SPEND_ENABLED;
  process.env.FAIR_PRICE_SPEND_ENABLED = 'true';
  resetMarketIntelUnlockCacheForTests();
  const errors: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(' '));
  };
  const listing = {
    id: 'retry-402',
    vin: '1C4HJXDG5LW123456',
    price: 26724,
    miles: 83609,
    inventory_type: 'used',
    build: { year: 2020, make: 'Jeep', model: 'Wrangler' },
    dealer: { zip: '28202' },
  };
  try {
    const limited = await loadMarketIntelV1({
      listingId: 'retry-429',
      get: (async () => {
        throw new McpRateLimitError();
      }) as never,
      loadPrice: async () => {
        throw new Error('should not price');
      },
    });
    assert.equal(limited.upstreamRetry, true);
    assert.equal(limited.card, null);
    const rate = JSON.parse(errors.find((line) => line.includes('market_intel_upstream_retry')) ?? '{}') as {
      endpoint?: string;
      status?: number;
      reason?: string;
    };
    assert.equal(rate.endpoint, 'listing_detail');
    assert.equal(rate.status, 429);
    assert.equal(rate.reason, 'rate_limit');
    assert.equal(errors.join('\n').includes('1C4HJXDG5LW123456'), false);

    errors.length = 0;
    const quota = await loadMarketIntelV1({
      listingId: 'retry-402',
      get: (async (path: string) => {
        if (path.startsWith('listing/')) return listing;
        throw new Error(`unexpected ${path}`);
      }) as never,
      loadPrice: async () => {
        throw new MarketCheckUpstreamError('quota', 402);
      },
    });
    assert.equal(quota.upstreamRetry, true);
    assert.equal(quota.definitiveEmpty, false);
    const priced = JSON.parse(errors.find((line) => line.includes('market_intel_upstream_retry')) ?? '{}') as {
      endpoint?: string;
      status?: number;
      reason?: string;
    };
    assert.equal(priced.endpoint, 'fair_price');
    assert.equal(priced.status, 402);
    assert.equal(priced.reason, 'quota');

    errors.length = 0;
    const timedOut = await loadMarketIntelV1({
      listingId: 'retry-timeout',
      get: (async () => {
        throw new MarketCheckUpstreamError('MarketCheck listing_detail timed out', null, 'timeout');
      }) as never,
    });
    assert.equal(timedOut.upstreamRetry, true);
    const timeout = JSON.parse(errors.find((line) => line.includes('market_intel_upstream_retry')) ?? '{}') as {
      endpoint?: string;
      status?: number | null;
      reason?: string;
    };
    assert.equal(timeout.endpoint, 'listing_detail');
    assert.equal(timeout.status, null);
    assert.equal(timeout.reason, 'timeout');
    assert.equal(errors.join('\n').includes('api_key'), false);
  } finally {
    console.error = original;
    resetMarketIntelUnlockCacheForTests();
    if (previous === undefined) delete process.env.FAIR_PRICE_SPEND_ENABLED;
    else process.env.FAIR_PRICE_SPEND_ENABLED = previous;
  }
});

test('optional enrichment 429, 402, and timeout keep the paid fair price', async () => {
  const previous = process.env.FAIR_PRICE_SPEND_ENABLED;
  process.env.FAIR_PRICE_SPEND_ENABLED = 'true';
  resetMarketIntelUnlockCacheForTests();
  const warnings: string[] = [];
  const errors: string[] = [];
  const originalWarn = console.warn;
  const originalError = console.error;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(' '));
  };
  const calls: string[] = [];
  try {
    const result = await loadMarketIntelV1({
      listingId: 'mc-jeep-1',
      get: (async (path: string, _params: unknown, endpoint: string) => {
        calls.push(endpoint);
        if (endpoint === 'car_history') throw new McpRateLimitError();
        if (endpoint === 'mds') throw new MarketCheckUpstreamError('quota', 402);
        if (endpoint === 'search_recents') {
          throw new MarketCheckUpstreamError('MarketCheck search_recents timed out', null, 'timeout');
        }
        if (path.startsWith('listing/')) {
          return {
            id: 'mc-jeep-1',
            vin: '1C4HJXDG5LW123456',
            price: 26724,
            miles: 83609,
            inventory_type: 'used',
            build: { year: 2020, make: 'Jeep', model: 'Wrangler', trim: 'Limited' },
            dealer: { zip: '28202', latitude: 35.22, longitude: -80.84 },
          };
        }
        return { num_found: 0, listings: [] };
      }) as never,
      loadPrice: async () => ({
        price: 25151,
        fromCache: false,
        msrp: 51875,
        comparables: JEEP_PRICES.map((price, index) => comp(`c${index}`, price, 80000)),
      }),
    });
    assert.equal(result.upstreamRetry, false);
    assert.equal(result.card?.fairPrice, 25151);
    assert.equal(result.card?.lines.some((line) => line.key === 'deal_score' && line.shown), true);
    assert.equal(calls.includes('car_history'), true);
    assert.equal(calls.includes('mds'), true);
    assert.equal(calls.includes('search_recents'), true);
    const degraded = warnings.filter((line) => line.includes('market_intel_enrichment_degraded'));
    assert.equal(degraded.length, 3);
    assert.equal(degraded.some((line) => line.includes('"endpoint":"car_history"') && line.includes('"status":429')), true);
    assert.equal(degraded.some((line) => line.includes('"endpoint":"mds"') && line.includes('"status":402')), true);
    assert.equal(degraded.some((line) => line.includes('"endpoint":"search_recents"') && line.includes('"reason":"timeout"')), true);
    assert.equal(errors.some((line) => line.includes('market_intel_upstream_retry')), false);
    const joined = warnings.join('\n');
    assert.equal(joined.includes('1C4HJXDG5LW123456'), false);
    assert.equal(joined.includes('25151'), false);
  } finally {
    console.warn = originalWarn;
    console.error = originalError;
    resetMarketIntelUnlockCacheForTests();
    if (previous === undefined) delete process.env.FAIR_PRICE_SPEND_ENABLED;
    else process.env.FAIR_PRICE_SPEND_ENABLED = previous;
  }
});

test('a shopper miss without a card is logged, and an upstream retry is flagged', async () => {
  const previous = process.env.FAIR_PRICE_SPEND_ENABLED;
  process.env.FAIR_PRICE_SPEND_ENABLED = 'true';
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };
  const listingId = '1C4HJXDG5LW123456-listing';
  try {
    const empty = await loadShopperMarketIntel({
      listingId,
      vin: null,
      profileZip: null,
      loadV1: async () => ({ card: null, definitiveEmpty: true, upstreamRetry: false }),
    });
    assert.equal(empty.intel, null);
    assert.equal(empty.shopperMiss, true);
    assert.equal(empty.upstreamRetry, false);
    const miss = warnings.join('\n');
    assert.match(miss, /"event":"market_intel_miss"/);
    assert.match(miss, /"reason":"no_card"/);
    assert.equal(miss.includes(listingId), false);
    assert.equal(miss.includes('1C4HJXDG5LW123456'), false);

    warnings.length = 0;
    const retry = await loadShopperMarketIntel({
      listingId,
      vin: null,
      profileZip: null,
      loadV1: async () => ({ card: null, definitiveEmpty: false, upstreamRetry: true }),
    });
    assert.equal(retry.upstreamRetry, true);
    assert.equal(retry.cacheableMiss, false);
    assert.equal(retry.shopperMiss, false);
    assert.match(warnings.join('\n'), /"reason":"upstream_retry"/);
  } finally {
    console.warn = original;
    if (previous === undefined) delete process.env.FAIR_PRICE_SPEND_ENABLED;
    else process.env.FAIR_PRICE_SPEND_ENABLED = previous;
  }
});

test('unlock partials expire and evict the oldest past the max size', async () => {
  const previous = process.env.FAIR_PRICE_SPEND_ENABLED;
  process.env.FAIR_PRICE_SPEND_ENABLED = 'true';
  resetMarketIntelUnlockCacheForTests();
  const calls: string[] = [];
  const get = (async (path: string) => {
    calls.push(path);
    return null;
  }) as never;
  const now = 1_700_000_000_000;
  try {
    await loadMarketIntelV1({ listingId: 'ttl-a', nowMs: now, get, loadPrice: async () => null });
    await loadMarketIntelV1({ listingId: 'ttl-b', nowMs: now, get, loadPrice: async () => null });
    assert.equal(unlockPartialCacheSizeForTests(), 2);
    calls.length = 0;
    await loadMarketIntelV1({
      listingId: 'ttl-c',
      nowMs: now + MARKET_INTEL_PARTIAL_MS + 1,
      get,
      loadPrice: async () => null,
    });
    assert.equal(unlockPartialCacheSizeForTests(), 1);
    await loadMarketIntelV1({
      listingId: 'ttl-a',
      nowMs: now + MARKET_INTEL_PARTIAL_MS + 1,
      get,
      loadPrice: async () => null,
    });
    assert.equal(calls.some((path) => path.includes('ttl-a')), true);

    resetMarketIntelUnlockCacheForTests();
    calls.length = 0;
    for (let index = 0; index < UNLOCK_PARTIALS_MAX; index += 1) {
      await loadMarketIntelV1({
        listingId: `cap-${index}`,
        nowMs: now,
        get,
        loadPrice: async () => null,
      });
    }
    assert.equal(unlockPartialCacheSizeForTests(), UNLOCK_PARTIALS_MAX);
    await loadMarketIntelV1({
      listingId: 'cap-extra',
      nowMs: now,
      get,
      loadPrice: async () => null,
    });
    assert.equal(unlockPartialCacheSizeForTests(), UNLOCK_PARTIALS_MAX);
    const before = calls.length;
    await loadMarketIntelV1({ listingId: 'cap-0', nowMs: now, get, loadPrice: async () => null });
    assert.ok(calls.length > before);
    const cachedCalls = calls.length;
    await loadMarketIntelV1({ listingId: 'cap-extra', nowMs: now, get, loadPrice: async () => null });
    assert.equal(calls.length, cachedCalls);
  } finally {
    resetMarketIntelUnlockCacheForTests();
    if (previous === undefined) delete process.env.FAIR_PRICE_SPEND_ENABLED;
    else process.env.FAIR_PRICE_SPEND_ENABLED = previous;
  }
});

test('one unlock stays inside the paid-call budget', () => {
  assert.equal(MARKET_INTEL_CALL_BUDGET, 12);
});

test('price calls stop at the process-wide daily ceiling', () => {
  resetFairPriceGuardsForTests();
  const now = Date.parse('2026-11-22T12:00:00.000Z');
  let allowed = 0;
  for (let user = 0; user < 15; user += 1) {
    for (let call = 0; call < 20; call += 1) {
      if (tryConsumeFairPriceCall(`ceiling-${user}`, now)) allowed += 1;
    }
  }
  assert.equal(allowed, FAIR_PRICE_GLOBAL_DAILY_CAP);
  assert.equal(tryConsumeFairPriceCall('ceiling-extra', now), false);
  resetFairPriceGuardsForTests();
});
