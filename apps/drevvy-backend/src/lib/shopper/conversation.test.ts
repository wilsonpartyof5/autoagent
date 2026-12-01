import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import type { OnboardedRooftop } from '@/lib/dealer/rooftop-match';
import {
  normalizeListingVehicle,
  resolveRooftopMatch,
  vehicleFactsFromMarketCheckListing,
  type RooftopDirectory,
} from '@/lib/dealer/rooftop-store';
import { ShopperDealConflict, ShopperDealError, type ShopperDealRepository, type ShopperDealRow } from './deals';
import { requireInNetworkMatch, startDealerConversation } from './conversation';
import { createMemoryLifecycleRepository } from './lifecycle-store';
import type { DealDeps } from './deal-actions';

const HERE = dirname(fileURLToPath(import.meta.url));

const HONDA: OnboardedRooftop = {
  id: 'roof-honda',
  name: 'Honda Cars Of Rock Hill',
  marketcheckDealerId: '1038994',
  websiteUrl: 'https://www.hondacarsorockhill.com',
};

const VEHICLE = {
  year: 2024,
  make: 'Honda',
  model: 'CR-V',
  price: 32900,
};

function memoryDeals(): ShopperDealRepository & { rows: ShopperDealRow[] } {
  const rows: ShopperDealRow[] = [];
  return {
    rows,
    async findOpen(consumerUserId, listingId) {
      return rows.find((row) =>
        row.consumerUserId === consumerUserId
        && row.listingId === listingId
        && (row.status === 'interested' || row.status === 'negotiating'),
      ) ?? null;
    },
    async insert(deal) {
      const open = await this.findOpen(deal.consumerUserId, deal.listingId);
      if (open) throw new ShopperDealConflict();
      const now = '2026-10-27T16:00:00.000Z';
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
    async get(consumerUserId, dealId) {
      return rows.find((row) => row.consumerUserId === consumerUserId && row.id === dealId) ?? null;
    },
    async close() {
      return null;
    },
    async discard(consumerUserId, dealId) {
      const index = rows.findIndex((item) => item.consumerUserId === consumerUserId && item.id === dealId);
      if (index >= 0) rows.splice(index, 1);
    },
  };
}

function credits(balance: number, firstName = 'Dana Blake') {
  const row = { balance, lifetime_purchased: balance, lifetime_used: 0, lifetime_refunded: 0 };
  const keys = new Set<string>();
  const conversations: Array<Record<string, unknown>> = [];
  const vdpMatches: Array<Record<string, unknown>> = [];
  const spends: Array<Record<string, unknown>> = [];
  return {
    conversations,
    vdpMatches,
    spends,
    from: (table: string) => {
      if (table === 'consumer_profiles') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: { first_name: firstName }, error: null }),
            }),
          }),
        };
      }
      if (table === 'shopper_dealer_conversations') {
        return {
          upsert: async (data: Record<string, unknown>) => {
            conversations.push(data);
            return { error: null };
          },
        };
      }
      if (table === 'drevvy_vdp_matches') {
        return {
          insert: (data: Record<string, unknown>) => {
            assert.equal(
              Object.prototype.hasOwnProperty.call(data, 'network_status'),
              false,
              'network_status is GENERATED ALWAYS; a payload that writes it fails with SQLSTATE 428C9',
            );
            const saved = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', ...data };
            vdpMatches.push(saved);
            return {
              select: () => ({
                single: async () => ({ data: saved, error: null }),
              }),
            };
          },
        };
      }
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: { ...row, user_id: 'shopper-1' }, error: null }),
          }),
        }),
        upsert: async () => ({ error: null }),
      };
    },
    rpc: async (fnName: string, params: { p_deal_id?: string; p_vdp_match_id?: string | null }) => {
      if (fnName !== 'consume_credit_atomic') return { data: null, error: { message: 'unknown' } };
      spends.push(params);
      const key = `use:dealer_conversation:${params.p_deal_id ?? ''}`;
      if (keys.has(key)) return { data: [{ consumed: true, already_consumed: true, ...row }], error: null };
      if (row.balance <= 0) return { data: [{ consumed: false, already_consumed: false, ...row }], error: null };
      keys.add(key);
      row.balance -= 1;
      row.lifetime_used += 1;
      return { data: [{ consumed: true, already_consumed: false, ...row }], error: null };
    },
  };
}

test('conversation starts only for an onboarded rooftop and spends the dealer key', async () => {
  const deals = memoryDeals();
  const supabase = credits(2);
  const deps: DealDeps & { rooftops: { listOnboardedRooftops: () => Promise<OnboardedRooftop[]>; loadListingIdentity: () => Promise<{ marketcheckDealerId: string }>; loadListingVehicle: () => Promise<typeof VEHICLE> } } = {
    deals,
    lifecycle: createMemoryLifecycleRepository(),
    now: new Date('2026-10-27T16:00:00.000Z'),
    live: false,
    supabase: supabase as unknown as DealDeps['supabase'],
    rooftops: {
      listOnboardedRooftops: async () => [HONDA],
      loadListingIdentity: async () => ({ marketcheckDealerId: '1038994' }),
      loadListingVehicle: async () => VEHICLE,
    },
  };

  const started = await startDealerConversation('shopper-1', {
    listingId: 'mc-listing-1',
    vehicle: VEHICLE,
  }, deps);
  assert.equal(started.match.network, 'in_network');
  assert.equal(started.match.channel, 'in_app_message');
  assert.equal(started.match.shopperKnown, true);
  assert.equal(started.shopperFirstName, 'Dana');
  assert.equal(started.match.opener, 'Dana wants your best itemized out-the-door');
  assert.equal(/Blake|@/.test(started.match.opener), false);
  assert.equal(started.credits.balance, 1);
  assert.equal(deals.rows.length, 1);
  assert.equal(supabase.conversations[0]?.shopper_first_name, 'Dana');
  assert.equal(Object.prototype.hasOwnProperty.call(supabase.vdpMatches[0] ?? {}, 'network_status'), false);
  assert.equal(supabase.vdpMatches[0]?.dealership_id, HONDA.id);
  assert.equal(supabase.vdpMatches[0]?.match_method, 'dealer_map');
  assert.equal(supabase.spends[0]?.p_vdp_match_id, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
});

test('email and last name never reach the in-network dealer', async () => {
  const deals = memoryDeals();
  const supabase = credits(1, 'alex@example.com');
  const deps: DealDeps & { rooftops: { listOnboardedRooftops: () => Promise<OnboardedRooftop[]>; loadListingIdentity: () => Promise<{ marketcheckDealerId: string }>; loadListingVehicle: () => Promise<typeof VEHICLE> } } = {
    deals,
    lifecycle: createMemoryLifecycleRepository(),
    now: new Date('2026-10-27T16:00:00.000Z'),
    live: false,
    supabase: supabase as unknown as DealDeps['supabase'],
    rooftops: {
      listOnboardedRooftops: async () => [HONDA],
      loadListingIdentity: async () => ({ marketcheckDealerId: '1038994' }),
      loadListingVehicle: async () => VEHICLE,
    },
  };
  const started = await startDealerConversation('shopper-1', {
    listingId: 'mc-listing-2',
    vehicle: VEHICLE,
  }, deps);
  assert.equal(started.shopperFirstName, null);
  assert.equal(started.match.opener, 'A shopper wants your best itemized out-the-door');
});

test('off-network listings cannot start a dealer conversation', async () => {
  await assert.rejects(
    () => requireInNetworkMatch(
      { listingUrl: 'https://cars.com/vdp/1' },
      { listOnboardedRooftops: async () => [HONDA] },
    ),
    (error: unknown) => error instanceof ShopperDealError && error.code === 'off_network',
  );
});

const TOYOTA: OnboardedRooftop = {
  id: 'roof-toyota',
  name: 'Toyota of Rock Hill',
  marketcheckDealerId: '1002003',
  websiteUrl: 'https://www.toyotarockhill.com',
};

const TOYOTA_VDP = 'https://www.toyotarockhill.com/new/Camry/123';
const LYING_VEHICLE = {
  year: 1999,
  make: 'Fake',
  model: 'Car',
  price: 1,
  trim: 'Lie',
  miles: 9,
  vin: 'JH4KA8260MC000000',
  city: 'Rock Hill',
};
const FETCHED_FACTS = {
  year: 2021,
  make: 'Honda',
  model: 'Civic',
  trim: 'EX',
  price: 21950,
  miles: 14000,
  vin: '1HGCM82633A004352',
};

function chatDeps(rooftops: RooftopDirectory, calls: string[]) {
  const book = credits(2);
  const rpc = book.rpc.bind(book);
  book.rpc = async (fnName: string, params: { p_deal_id?: string; p_vdp_match_id?: string | null }) => {
    calls.push(fnName);
    return rpc(fnName, params);
  };
  const deals = memoryDeals();
  const deps: DealDeps & { rooftops: typeof rooftops } = {
    deals,
    lifecycle: createMemoryLifecycleRepository(),
    now: new Date('2026-10-27T16:00:00.000Z'),
    live: false,
    supabase: book as unknown as DealDeps['supabase'],
    rooftops,
  };
  return { deps, deals, book };
}

async function expectOffNetwork(run: () => Promise<unknown>, calls: string[]) {
  await assert.rejects(
    run,
    (error: unknown) => error instanceof ShopperDealError
      && error.status === 409
      && error.code === 'off_network',
  );
  assert.equal(calls.includes('consume_credit_atomic'), false);
  const lookupAt = calls.indexOf('lookup');
  const consumeAt = calls.indexOf('consume_credit_atomic');
  if (lookupAt >= 0 && consumeAt >= 0) {
    assert.equal(lookupAt < consumeAt, true);
  }
}

test('a fake listing id plus a rooftop website URL is off-network and spends no key', async () => {
  const calls: string[] = [];
  const { deps, deals } = chatDeps({
    listOnboardedRooftops: async () => [TOYOTA, HONDA],
    loadListingIdentity: async () => {
      calls.push('lookup');
      return { listingId: 'fake-listing-1' };
    },
  }, calls);

  await expectOffNetwork(
    () => startDealerConversation('shopper-1', {
      listingId: 'fake-listing-1',
      listingUrl: TOYOTA_VDP,
      vehicle: LYING_VEHICLE,
    }, deps),
    calls,
  );
  assert.equal(deals.rows.length, 0);
  assert.deepEqual(calls, ['lookup']);
});

test('a MarketCheck lookup throw is off-network and spends no key', async () => {
  const calls: string[] = [];
  const { deps, deals } = chatDeps({
    listOnboardedRooftops: async () => [TOYOTA],
    lookupListingIdentity: async () => {
      calls.push('lookup');
      throw new Error('socket hang up');
    },
  }, calls);

  await expectOffNetwork(
    () => startDealerConversation('shopper-1', {
      listingId: 'mc-throw-1',
      listingUrl: TOYOTA_VDP,
      vehicle: LYING_VEHICLE,
    }, deps),
    calls,
  );
  assert.equal(deals.rows.length, 0);
  assert.deepEqual(calls, ['lookup']);
});

test('a not-found lookup is off-network, including the cached miss, and spends no key', async () => {
  const calls: string[] = [];
  let lookups = 0;
  const rooftops = {
    listOnboardedRooftops: async () => [TOYOTA],
    lookupListingIdentity: async () => {
      lookups += 1;
      calls.push('lookup');
      return { status: 'unavailable' as const, reason: 'not_found' as const };
    },
  };
  const { deps, deals } = chatDeps(rooftops, calls);
  const body = {
    listingId: 'mc-missing-url',
    listingUrl: TOYOTA_VDP,
    vehicle: LYING_VEHICLE,
  };

  await expectOffNetwork(() => startDealerConversation('shopper-1', body, deps), calls);
  await expectOffNetwork(() => startDealerConversation('shopper-1', body, deps), calls);
  assert.equal(lookups, 1);
  assert.equal(deals.rows.length, 0);
  assert.equal(calls.includes('consume_credit_atomic'), false);
});

test('a valid MarketCheck dealer id matches in-network and the fetched car wins', async () => {
  const calls: string[] = [];
  const { deps, deals, book } = chatDeps({
    listOnboardedRooftops: async () => [HONDA, TOYOTA],
    lookupListingIdentity: async () => {
      calls.push('lookup');
      return {
        status: 'found',
        identity: {
          listingId: 'mc-valid-dealer',
          marketcheckDealerId: '1038994',
          listingUrl: 'https://www.hondacarsorockhill.com/used/civic',
        },
        vehicle: FETCHED_FACTS,
      };
    },
  }, calls);

  const started = await startDealerConversation('shopper-1', {
    listingId: 'mc-valid-dealer',
    listingUrl: TOYOTA_VDP,
    vehicle: LYING_VEHICLE,
  }, deps);

  assert.equal(started.match.network, 'in_network');
  assert.equal(started.match.method, 'marketcheck_dealer_id');
  assert.equal(started.match.rooftop.id, HONDA.id);
  assert.equal(started.deal.vehicle.year, 2021);
  assert.equal(started.deal.vehicle.make, 'Honda');
  assert.equal(started.deal.vehicle.model, 'Civic');
  assert.equal(started.deal.vehicle.trim, 'EX');
  assert.equal(started.deal.vehicle.price, 21950);
  assert.equal(started.deal.vehicle.miles, 14000);
  assert.equal(started.deal.vehicle.vin, '1HGCM82633A004352');
  assert.equal(started.deal.vehicle.city, undefined);
  assert.equal('thumbnailUrl' in started.deal.vehicle, false);
  assert.equal(calls[0], 'lookup');
  assert.equal(calls.indexOf('lookup') < calls.indexOf('consume_credit_atomic'), true);
  assert.equal(deals.rows.length, 1);
  const stored = deals.rows[0]?.vehicle as { price?: number; make?: string };
  assert.equal(stored.price, 21950);
  assert.equal(stored.make, 'Honda');
  assert.equal(book.vdpMatches[0]?.url_domain, 'hondacarsorockhill.com');
  assert.equal(JSON.stringify(book.vdpMatches).includes('toyotarockhill'), false);
});

test('a cached in-network identity still takes car facts from a fresh listing read', async () => {
  const now = new Date('2026-10-27T18:00:00.000Z');
  let lookups = 0;
  let vehicleReads = 0;
  const rooftops = {
    listOnboardedRooftops: async () => [HONDA],
    lookupListingIdentity: async () => {
      lookups += 1;
      return {
        status: 'found' as const,
        identity: { listingId: 'mc-cached-facts', marketcheckDealerId: '1038994' },
      };
    },
    loadListingVehicle: async () => {
      vehicleReads += 1;
      return FETCHED_FACTS;
    },
  };
  await resolveRooftopMatch(
    { listingId: 'mc-cached-facts', listingUrl: TOYOTA_VDP },
    rooftops,
    { nowMs: now.getTime() },
  );
  const book = credits(2);
  const deals = memoryDeals();
  const started = await startDealerConversation('shopper-cached', {
    listingId: 'mc-cached-facts',
    listingUrl: TOYOTA_VDP,
    vehicle: LYING_VEHICLE,
  }, {
    deals,
    lifecycle: createMemoryLifecycleRepository(),
    now,
    live: false,
    supabase: book as unknown as DealDeps['supabase'],
    rooftops,
  });

  assert.equal(lookups, 1);
  assert.equal(vehicleReads, 1);
  assert.equal(started.match.rooftop.id, HONDA.id);
  assert.equal(started.deal.vehicle.price, 21950);
  assert.equal(started.deal.vehicle.model, 'Civic');
  assert.equal(book.spends.length, 1);
});

test('a found off-network dealer id cannot be pulled in-network by a client URL', async () => {
  const calls: string[] = [];
  const { deps, deals } = chatDeps({
    listOnboardedRooftops: async () => [TOYOTA],
    lookupListingIdentity: async () => {
      calls.push('lookup');
      return {
        status: 'found',
        identity: {
          listingId: 'mc-other-dealer',
          marketcheckDealerId: '999000',
          dealerWebsite: 'https://independent.example',
        },
      };
    },
  }, calls);

  await expectOffNetwork(
    () => startDealerConversation('shopper-1', {
      listingId: 'mc-other-dealer',
      listingUrl: TOYOTA_VDP,
      vehicle: VEHICLE,
    }, deps),
    calls,
  );
  assert.equal(deals.rows.length, 0);
});

const TRACKER = 'https://tracker.example/pixel.gif';
const FETCHED_PHOTO = 'https://cdn.example/civic.jpg';

async function expectIncomplete(run: () => Promise<unknown>, calls: string[]) {
  await assert.rejects(
    run,
    (error: unknown) => error instanceof ShopperDealError
      && error.status === 409
      && error.code === 'listing_incomplete',
  );
  assert.equal(calls.includes('consume_credit_atomic'), false);
}

test('a found listing with no car facts is listing_incomplete and spends no key', async () => {
  const calls: string[] = [];
  const { deps, deals } = chatDeps({
    listOnboardedRooftops: async () => [HONDA],
    lookupListingIdentity: async () => {
      calls.push('lookup');
      return {
        status: 'found',
        identity: { listingId: 'mc-null-vehicle', marketcheckDealerId: '1038994' },
        vehicle: null,
      };
    },
  }, calls);

  await expectIncomplete(
    () => startDealerConversation('shopper-1', {
      listingId: 'mc-null-vehicle',
      listingUrl: TOYOTA_VDP,
      vehicle: { ...LYING_VEHICLE, price: 1, thumbnailUrl: TRACKER },
    }, deps),
    calls,
  );
  assert.equal(deals.rows.length, 0);
  assert.deepEqual(calls, ['lookup']);
});

test('a listing missing only price is listing_incomplete and spends no key', async () => {
  const calls: string[] = [];
  const { deps, deals } = chatDeps({
    listOnboardedRooftops: async () => [HONDA],
    lookupListingIdentity: async () => {
      calls.push('lookup');
      return {
        status: 'found',
        identity: { listingId: 'mc-no-price', marketcheckDealerId: '1038994' },
        vehicle: {
          year: 2021,
          make: 'Honda',
          model: 'Civic',
          trim: 'EX',
          miles: 14000,
          vin: '1HGCM82633A004352',
        },
      };
    },
  }, calls);

  await expectIncomplete(
    () => startDealerConversation('shopper-1', {
      listingId: 'mc-no-price',
      vehicle: { ...LYING_VEHICLE, price: 1, vin: 'JH4KA8260MC000000', thumbnailUrl: TRACKER },
    }, deps),
    calls,
  );
  assert.equal(deals.rows.length, 0);
});

test('a cache hit that returns no car facts is listing_incomplete and spends no key', async () => {
  const now = new Date('2026-10-27T19:00:00.000Z');
  let vehicleReads = 0;
  const rooftops: RooftopDirectory = {
    listOnboardedRooftops: async () => [HONDA],
    lookupListingIdentity: async () => ({
      status: 'found',
      identity: { listingId: 'mc-cache-empty', marketcheckDealerId: '1038994' },
    }),
    loadListingVehicle: async () => {
      vehicleReads += 1;
      return {};
    },
  };
  await resolveRooftopMatch({ listingId: 'mc-cache-empty' }, rooftops, { nowMs: now.getTime() });
  const book = credits(2);
  const deals = memoryDeals();
  await assert.rejects(
    () => startDealerConversation('shopper-empty', {
      listingId: 'mc-cache-empty',
      vehicle: { ...LYING_VEHICLE, price: 1, thumbnailUrl: TRACKER },
    }, {
      deals,
      lifecycle: createMemoryLifecycleRepository(),
      now,
      live: false,
      supabase: book as unknown as DealDeps['supabase'],
      rooftops,
    }),
    (error: unknown) => error instanceof ShopperDealError
      && error.status === 409
      && error.code === 'listing_incomplete',
  );
  assert.equal(vehicleReads, 1);
  assert.equal(book.spends.length, 0);
  assert.equal(deals.rows.length, 0);
});

test('a complete listing stores only the fetched price, VIN, and thumbnail', async () => {
  const calls: string[] = [];
  const fetched = {
    ...FETCHED_FACTS,
    thumbnailUrl: FETCHED_PHOTO,
  };
  const { deps, deals } = chatDeps({
    listOnboardedRooftops: async () => [HONDA],
    lookupListingIdentity: async () => {
      calls.push('lookup');
      return {
        status: 'found',
        identity: { listingId: 'mc-complete-facts', marketcheckDealerId: '1038994' },
        vehicle: fetched,
      };
    },
  }, calls);

  const started = await startDealerConversation('shopper-complete', {
    listingId: 'mc-complete-facts',
    vehicle: {
      ...LYING_VEHICLE,
      price: 1,
      vin: 'JH4KA8260MC000000',
      thumbnailUrl: TRACKER,
    },
  }, deps);

  assert.deepEqual(started.deal.vehicle, {
    year: 2021,
    make: 'Honda',
    model: 'Civic',
    trim: 'EX',
    price: 21950,
    miles: 14000,
    vin: '1HGCM82633A004352',
    thumbnailUrl: FETCHED_PHOTO,
  });
  assert.deepEqual(deals.rows[0]?.vehicle, started.deal.vehicle);
  const stored = JSON.stringify(deals.rows[0]?.vehicle);
  assert.equal(stored.includes(TRACKER), false);
  assert.equal(stored.includes('JH4KA8260MC000000'), false);
  assert.equal(started.deal.vehicle.price, 21950);
  assert.equal(calls[0], 'lookup');
  assert.equal(calls.indexOf('lookup') < calls.indexOf('consume_credit_atomic'), true);
});

test('MarketCheck listing facts map year, price, vin, and miles and drop the dealer name', () => {
  const facts = vehicleFactsFromMarketCheckListing({
    id: 'mc-raw',
    vin: '1hgcm82633a004352',
    price: 21950,
    msrp: 25000,
    miles: 14000,
    dom: 12,
    inventory_type: 'used',
    build: { year: 2021, make: 'Honda', model: 'Civic', trim: 'EX', body_type: 'Sedan' },
    dealer: {
      id: 1038994,
      website: 'https://www.hondacarsorockhill.com',
      city: 'Rock Hill',
      state: 'SC',
    },
    media: { primary_photo_url: 'https://cdn.example/civic.jpg' },
  });
  assert.deepEqual(facts, {
    year: 2021,
    make: 'Honda',
    model: 'Civic',
    trim: 'EX',
    price: 21950,
    msrp: 25000,
    miles: 14000,
    bodyType: 'Sedan',
    city: 'Rock Hill',
    state: 'SC',
    daysOnMarket: 12,
    vin: '1HGCM82633A004352',
    condition: 'used',
    thumbnailUrl: 'https://cdn.example/civic.jpg',
  });
  assert.equal(vehicleFactsFromMarketCheckListing(null), null);
  assert.equal(normalizeListingVehicle(null), null);
  assert.equal(normalizeListingVehicle({}), null);
  assert.equal(normalizeListingVehicle({ price: Number.NaN, vin: 'not-a-vin' }), null);
});

test('listings/network ignores listingUrl and both chat routes use the shared matcher', () => {
  const network = readFileSync(join(HERE, 'vdp-ctas.ts'), 'utf8');
  const deals = readFileSync(join(HERE, '../../app/api/consumer/deals/route.ts'), 'utf8');
  const keys = readFileSync(join(HERE, '../../app/api/consumer/keys/conversation/route.ts'), 'utf8');
  assert.match(network, /matchOnboardedRooftop\(looked\.identity, rooftops\)/);
  assert.equal(network.includes('mergeListingIdentity'), false);
  assert.match(network, /The client listing URL is not identity/);
  assert.match(deals, /startDealerConversation/);
  assert.match(keys, /startDealerConversation/);
});
