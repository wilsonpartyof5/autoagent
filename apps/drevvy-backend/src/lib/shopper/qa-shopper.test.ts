import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  LISTING_IDENTITY_POSITIVE_TTL_MS,
  readListingIdentityCache,
  resetListingIdentityCacheForTests,
} from '@/lib/dealer/listing-rooftop-cache';
import { QA_ALLOWLIST_MATCHER_VERSION, VDP_MATCHER_VERSION, vdpUrlHash } from '@/lib/dealer/vdp-match';
import { deriveConversationStage } from '@/lib/dealer/live-store';
import { MemoryRateLimitStore } from '@/lib/public-discover/rate-limit';
import type { OnboardedRooftop, RooftopMatch } from '@/lib/dealer/rooftop-match';

import {
  acceptShopperDeal,
  answerOutcome,
  listShopperCars,
  setShopperDealHidden,
  type DealDeps,
} from './deal-actions';
import {
  ShopperDealConflict,
  ShopperDealError,
  shopperPrivateJson,
  type NewShopperDeal,
  type ShopperDealRepository,
  type ShopperDealRow,
} from './deals';
import { startDealerConversation } from './conversation';
import { createMemoryLifecycleRepository } from './lifecycle-store';
import { memoryOtdRequestRepository, requestOffNetworkOtd } from './otd-request';
import {
  applyQaShopperOverlay,
  qaAllowlistMatch,
  qaShopperDecision,
  qaShopperOtdResponse,
  readQaShopperConfig,
} from './qa-shopper';
import { postShopperThreadMessage, threadSupportsSystemLine } from './thread';
import { publicShopperNetwork, resolveVdpCtas } from './vdp-ctas';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '../../../../../');

const QA_ROOF = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const QA_USER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OTHER_USER = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const HONDA: OnboardedRooftop = {
  id: 'roof-honda',
  name: 'Honda Cars Of Rock Hill',
  marketcheckDealerId: '1038994',
  websiteUrl: 'https://www.hondacarsorockhill.com',
};
const VEHICLE = { year: 2024, make: 'Honda', model: 'CR-V', price: 32900 };
const CLIENT_VEHICLE = {
  year: 1999,
  make: 'Other',
  model: 'Car',
  price: 1,
  vin: 'JH4KA8260MC000000',
  thumbnailUrl: 'https://tracker.example/pixel.gif',
};
const LOOKUP_YMM = { year: 2021, make: 'Honda', model: 'Civic' };
const LOOKUP_PRICED = {
  year: 2021,
  make: 'Honda',
  model: 'Civic',
  price: 21950,
  vin: '1HGBH41JXMN109186',
  thumbnailUrl: 'https://cdn.example/civic.jpg',
};

function newDeal(listingId: string): NewShopperDeal {
  return {
    consumerUserId: QA_USER,
    listingId,
    status: 'interested',
    outreachLockedUntilPaid: true,
    vehicle: VEHICLE,
  };
}
const NOW = Date.parse('2026-12-01T16:00:00.000Z');

function qaEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    DREVVY_QA_GLASS_DESK: '1',
    DREVVY_QA_ROOFTOP_ID: QA_ROOF,
    DREVVY_QA_SHOPPER_IDS: QA_USER,
    ...extra,
  };
}

function hondaMatch(): Extract<RooftopMatch, { matched: true }> {
  return {
    matched: true,
    network: 'in_network',
    rooftop: HONDA,
    method: 'marketcheck_dealer_id',
    channel: 'in_app_message',
    shopperKnown: true,
    opener: 'A shopper wants your best itemized out-the-door',
  };
}

function memoryDeals(): ShopperDealRepository & { rows: ShopperDealRow[]; accepts: number; hides: number } {
  const rows: ShopperDealRow[] = [];
  const repo = {
    rows,
    accepts: 0,
    hides: 0,
    async findOpen(consumerUserId: string, listingId: string) {
      return rows.find((row) =>
        row.consumerUserId === consumerUserId
        && row.listingId === listingId
        && (row.status === 'interested' || row.status === 'negotiating'),
      ) ?? null;
    },
    async insert(deal: { consumerUserId: string; listingId: string; vehicle: unknown }) {
      const open = await this.findOpen(deal.consumerUserId, deal.listingId);
      if (open) throw new ShopperDealConflict();
      const now = '2026-12-01T16:00:00.000Z';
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
    async list(consumerUserId: string) {
      return rows.filter((row) => row.consumerUserId === consumerUserId);
    },
    async get(consumerUserId: string, dealId: string) {
      return rows.find((row) => row.consumerUserId === consumerUserId && row.id === dealId) ?? null;
    },
    async close(consumerUserId: string, dealId: string) {
      const row = rows.find((item) => item.consumerUserId === consumerUserId && item.id === dealId);
      if (!row) return null;
      row.status = 'closed';
      return row;
    },
    async discard() {
      return undefined;
    },
    async accept(consumerUserId: string, dealId: string) {
      repo.accepts += 1;
      const row = rows.find((item) => item.consumerUserId === consumerUserId && item.id === dealId);
      if (!row || row.status === 'closed') return null;
      row.status = 'accepted';
      return row;
    },
    async setHidden(consumerUserId: string, dealId: string, hiddenAt: string | null) {
      repo.hides += 1;
      const row = rows.find((item) => item.consumerUserId === consumerUserId && item.id === dealId);
      if (!row) return null;
      row.shopperHiddenAt = hiddenAt;
      return row;
    },
  };
  return repo;
}

function credits(balance: number) {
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
              maybeSingle: async () => ({ data: { first_name: 'Dana Blake' }, error: null }),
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
          select: () => ({
            eq: () => ({
              maybeSingle: async () => {
                const saved = conversations[conversations.length - 1];
                return {
                  data: saved ? {
                    rooftop_id: saved.rooftop_id,
                    match_method: saved.match_method,
                    opener: saved.opener,
                  } : null,
                  error: null,
                };
              },
            }),
          }),
        };
      }
      if (table === 'drevvy_vdp_matches') {
        return {
          insert: (data: Record<string, unknown>) => {
            vdpMatches.push(data);
            return {
              select: () => ({
                single: async () => ({ data: { id: 'vdp-1', ...data }, error: null }),
              }),
            };
          },
        };
      }
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: { ...row, user_id: QA_USER }, error: null }),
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

test('the QA override stays off unless every required value is valid', () => {
  assert.equal(readQaShopperConfig({ NODE_ENV: 'test' }), null);
  assert.equal(readQaShopperConfig({ NODE_ENV: 'test', DREVVY_QA_GLASS_DESK: 'true' }), null);
  assert.equal(readQaShopperConfig({ NODE_ENV: 'test', DREVVY_QA_GLASS_DESK: ' 1' }), null);
  assert.equal(readQaShopperConfig(qaEnv({ DREVVY_QA_ROOFTOP_ID: 'not-a-uuid' })), null);
  assert.equal(readQaShopperConfig(qaEnv({ DREVVY_QA_SHOPPER_IDS: '' })), null);
  assert.equal(readQaShopperConfig(qaEnv({ DREVVY_QA_SHOPPER_IDS: `${QA_USER},` })), null);
  assert.equal(readQaShopperConfig(qaEnv({ DREVVY_QA_SHOPPER_IDS: `${QA_USER},shopper` })), null);
  assert.equal(readQaShopperConfig(qaEnv({ DREVVY_QA_LISTING_IDS: 'bad id' })), null);
  assert.equal(readQaShopperConfig(qaEnv({ DREVVY_QA_LISTING_IDS: 'mc-ok,no' })), null);
  assert.equal(qaShopperDecision(QA_USER, 'mc-listing-1', { NODE_ENV: 'test' }), 'off');
  assert.equal(qaShopperDecision(QA_USER, 'mc-listing-1', qaEnv({ DREVVY_QA_LISTING_IDS: 'bad' })), 'off');
});

test('an allowlisted user is forced onto the QA rooftop and everyone else keeps the real match', () => {
  const real = hondaMatch();
  assert.equal(applyQaShopperOverlay(OTHER_USER, 'mc-listing-1', real, qaEnv()).rooftop?.id, HONDA.id);
  const allowed = applyQaShopperOverlay(QA_USER.toUpperCase(), 'mc-listing-1', real, qaEnv());
  assert.equal(allowed.matched, true);
  if (!allowed.matched) return;
  assert.equal(allowed.method, 'qa_allowlist');
  assert.equal(allowed.rooftop.id, QA_ROOF);
  assert.equal(allowed.rooftop.marketcheckDealerId, null);
  assert.equal(qaAllowlistMatch(QA_ROOF).channel, 'in_app_message');
});

test('listing ids narrow the override and a miss never keeps a real rooftop', () => {
  const env = qaEnv({ DREVVY_QA_LISTING_IDS: 'mc-listing-1,mc-listing-2' });
  assert.equal(qaShopperDecision(QA_USER, 'mc-listing-1', env), 'allow');
  assert.equal(qaShopperDecision(QA_USER, 'mc-other', env), 'block_real');
  const blocked = applyQaShopperOverlay(QA_USER, 'mc-other', hondaMatch(), env);
  assert.equal(blocked.matched, false);
  assert.equal(blocked.rooftop, null);
  const open = qaEnv({ DREVVY_QA_LISTING_IDS: '   ' });
  assert.equal(readQaShopperConfig(open)?.listingIds, null);
  assert.equal(qaShopperDecision(QA_USER, 'mc-any-1', open), 'allow');
});

test('qa-shopper decides from the verified user, the env, and the listing id', () => {
  const source = readFileSync(join(HERE, 'qa-shopper.ts'), 'utf8');
  assert.equal(source.includes('listingUrl'), false);
  assert.match(source, /auth\.getUser/);
});

test('an allowlisted shopper opens the QA rooftop after the listing cache and does not write that result into it', async () => {
  resetListingIdentityCacheForTests();
  const deals = memoryDeals();
  const supabase = credits(2);
  let lookups = 0;
  const deps = {
    deals,
    lifecycle: createMemoryLifecycleRepository(),
    now: new Date(NOW),
    live: false,
    supabase: supabase as unknown as DealDeps['supabase'],
    qaEnv: qaEnv(),
    rooftops: {
      listOnboardedRooftops: async () => [HONDA],
      lookupListingIdentity: async (listingId: string) => {
        lookups += 1;
        return {
          status: 'found' as const,
          identity: {
            listingId,
            marketcheckDealerId: '999',
            dealerWebsite: 'https://off.example',
          },
          vehicle: LOOKUP_YMM,
        };
      },
    },
  };
  const started = await startDealerConversation(QA_USER, {
    listingId: 'mc-qa-cache',
    listingUrl: 'https://off.example/used/crv',
    userId: OTHER_USER,
    vehicle: CLIENT_VEHICLE,
  }, deps);
  assert.deepEqual(started.deal.vehicle, LOOKUP_YMM);
  assert.equal(JSON.stringify(started.deal.vehicle).includes('JH4KA8260MC000000'), false);
  assert.equal(JSON.stringify(started.deal.vehicle).includes('tracker.example'), false);
  assert.equal(started.match.method, 'qa_allowlist');
  assert.equal(started.match.rooftop.id, QA_ROOF);
  assert.equal(started.shopperFirstName, 'Dana');
  assert.equal(started.match.opener, 'Dana wants your best itemized out-the-door');
  assert.equal(started.credits.balance, 1);
  assert.equal(supabase.vdpMatches.length, 1);
  assert.equal(supabase.vdpMatches[0]?.listing_id, 'mc-qa-cache');
  assert.equal(supabase.vdpMatches[0]?.dealership_id, QA_ROOF);
  assert.equal(supabase.vdpMatches[0]?.match_method, 'dealer_map');
  assert.equal(supabase.vdpMatches[0]?.matcher_version, QA_ALLOWLIST_MATCHER_VERSION);
  assert.equal(supabase.vdpMatches[0]?.url_hash, vdpUrlHash(null, 'mc-qa-cache'));
  assert.equal(supabase.vdpMatches[0]?.url_domain, null);
  assert.equal(Object.prototype.hasOwnProperty.call(supabase.vdpMatches[0] ?? {}, 'network_status'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(supabase.vdpMatches[0] ?? {}, 'drevvy_dealer_id'), false);
  assert.equal(JSON.stringify(supabase.vdpMatches).includes('off.example'), false);
  assert.equal(supabase.spends.length, 1);
  assert.equal(supabase.spends[0]?.p_vdp_match_id, 'vdp-1');
  assert.equal(supabase.conversations[0]?.match_method, 'qa_allowlist');
  assert.equal(supabase.conversations[0]?.rooftop_id, QA_ROOF);
  assert.equal(supabase.conversations[0]?.shopper_first_name, 'Dana');

  const cached = readListingIdentityCache('mc-qa-cache', NOW + LISTING_IDENTITY_POSITIVE_TTL_MS + 60_000);
  assert.equal(cached?.kind, 'found');
  if (cached?.kind === 'found') {
    assert.equal(cached.identity.marketcheckDealerId, '999');
    assert.equal(JSON.stringify(cached).includes(QA_ROOF), false);
  }

  await assert.rejects(
    () => startDealerConversation(OTHER_USER, {
      listingId: 'mc-qa-cache',
      listingUrl: 'https://off.example/used/crv',
      vehicle: VEHICLE,
    }, { ...deps, qaEnv: qaEnv() }),
    (error: unknown) => error instanceof ShopperDealError && error.code === 'off_network',
  );
  assert.equal(lookups, 1);
  assert.equal(supabase.vdpMatches.length, 1);
  assert.equal(supabase.vdpMatches[0]?.matcher_version, QA_ALLOWLIST_MATCHER_VERSION);
  resetListingIdentityCacheForTests();
});

test('a QA shopper outside the listing list does not take a real rooftop, and the cache still serves that rooftop', async () => {
  resetListingIdentityCacheForTests();
  const deals = memoryDeals();
  const supabase = credits(2);
  let lookups = 0;
  const env = qaEnv({ DREVVY_QA_LISTING_IDS: 'mc-only-qa' });
  const deps = {
    deals,
    lifecycle: createMemoryLifecycleRepository(),
    now: new Date(NOW),
    live: false,
    supabase: supabase as unknown as DealDeps['supabase'],
    qaEnv: env,
    rooftops: {
      listOnboardedRooftops: async () => [HONDA],
      lookupListingIdentity: async (listingId: string) => {
        lookups += 1;
        return {
          status: 'found' as const,
          identity: { listingId, marketcheckDealerId: '1038994' },
          vehicle: LOOKUP_PRICED,
        };
      },
      loadListingVehicle: async () => LOOKUP_PRICED,
    },
  };
  await assert.rejects(
    () => startDealerConversation(QA_USER, { listingId: 'mc-real-1', vehicle: VEHICLE }, deps),
    (error: unknown) => error instanceof ShopperDealError && error.code === 'off_network',
  );
  assert.equal(supabase.conversations.length, 0);
  assert.equal(supabase.vdpMatches.length, 0);
  const cached = readListingIdentityCache('mc-real-1', NOW);
  assert.equal(cached?.kind, 'found');
  assert.equal(JSON.stringify(cached).includes(QA_ROOF), false);

  const real = await startDealerConversation(OTHER_USER, { listingId: 'mc-real-1', vehicle: CLIENT_VEHICLE }, deps);
  assert.equal(real.match.rooftop.id, HONDA.id);
  assert.equal(real.deal.vehicle.price, 21950);
  assert.equal(real.deal.vehicle.vin, '1HGBH41JXMN109186');
  assert.equal(real.match.method, 'marketcheck_dealer_id');
  assert.equal(lookups, 1);
  assert.equal(supabase.vdpMatches.length, 1);
  assert.equal(supabase.vdpMatches[0]?.dealership_id, HONDA.id);
  assert.equal(supabase.vdpMatches[0]?.matcher_version, VDP_MATCHER_VERSION);
  resetListingIdentityCacheForTests();
});

test('a malformed QA env leaves the real rooftop match in place', async () => {
  const deals = memoryDeals();
  const supabase = credits(1);
  const started = await startDealerConversation('shopper-1', {
    listingId: 'mc-listing-1',
    vehicle: CLIENT_VEHICLE,
  }, {
    deals,
    lifecycle: createMemoryLifecycleRepository(),
    now: new Date(NOW),
    live: false,
    supabase: supabase as unknown as DealDeps['supabase'],
    qaEnv: qaEnv({ DREVVY_QA_SHOPPER_IDS: 'not-a-uuid' }),
    rooftops: {
      listOnboardedRooftops: async () => [HONDA],
      loadListingIdentity: async () => ({ marketcheckDealerId: '1038994' }),
      loadListingVehicle: async () => LOOKUP_PRICED,
    },
  });
  assert.equal(started.match.rooftop.id, HONDA.id);
  assert.equal(started.match.method, 'marketcheck_dealer_id');
  assert.equal(started.deal.vehicle.price, 21950);
  assert.equal(JSON.stringify(started.deal.vehicle).includes('tracker.example'), false);
  assert.equal(supabase.vdpMatches.length, 1);
  assert.equal(supabase.vdpMatches[0]?.matcher_version, VDP_MATCHER_VERSION);
  assert.equal(supabase.vdpMatches[0]?.dealership_id, HONDA.id);
});

test('a QA chat stores fetched price, VIN, and thumbnail and ignores the client vehicle', async () => {
  const deals = memoryDeals();
  const supabase = credits(1);
  const started = await startDealerConversation(QA_USER, {
    listingId: 'mc-qa-facts',
    vehicle: CLIENT_VEHICLE,
  }, {
    deals,
    lifecycle: createMemoryLifecycleRepository(),
    now: new Date(NOW),
    live: false,
    supabase: supabase as unknown as DealDeps['supabase'],
    qaEnv: qaEnv(),
    rooftops: {
      listOnboardedRooftops: async () => [HONDA],
      lookupListingIdentity: async (listingId: string) => ({
        status: 'found' as const,
        identity: { listingId, marketcheckDealerId: '999' },
        vehicle: LOOKUP_PRICED,
      }),
    },
  });
  assert.equal(started.match.method, 'qa_allowlist');
  assert.equal(started.deal.vehicle.price, 21950);
  assert.equal(started.deal.vehicle.vin, '1HGBH41JXMN109186');
  assert.equal(started.deal.vehicle.thumbnailUrl, 'https://cdn.example/civic.jpg');
  assert.equal(JSON.stringify(started.deal.vehicle).includes('tracker.example'), false);
});

test('a QA chat without fetched year, make, and model is listing_incomplete before a key is spent', async () => {
  const supabase = credits(1);
  await assert.rejects(
    () => startDealerConversation(QA_USER, {
      listingId: 'mc-qa-empty',
      vehicle: CLIENT_VEHICLE,
    }, {
      deals: memoryDeals(),
      lifecycle: createMemoryLifecycleRepository(),
      now: new Date(NOW),
      live: false,
      supabase: supabase as unknown as DealDeps['supabase'],
      qaEnv: qaEnv(),
      rooftops: {
        listOnboardedRooftops: async () => [HONDA],
        lookupListingIdentity: async (listingId: string) => ({
          status: 'found' as const,
          identity: { listingId, marketcheckDealerId: '999' },
        }),
      },
    }),
    (error: unknown) => error instanceof ShopperDealError && error.code === 'listing_incomplete',
  );
  assert.equal(supabase.spends.length, 0);
  assert.equal(supabase.conversations.length, 0);
  assert.equal(supabase.vdpMatches.length, 0);
});

test('listings/network returns the in-network CTAs for an allowlisted shopper', async () => {
  const env = qaEnv();
  const lookup = await resolveVdpCtas({
    listingId: 'mc-qa-net',
    listingUrl: 'https://cars.example/vdp/1',
    userId: QA_USER,
  }, {
    listOnboardedRooftops: async () => [HONDA],
    lookupListingIdentity: async () => ({ status: 'unavailable', reason: 'not_found' }),
  }, { userId: QA_USER, env });
  assert.equal(lookup.state, 'in_network');
  assert.deepEqual(lookup.ctas.map((cta) => cta.kind), ['market_intel', 'dealer_conversation']);
  const pub = publicShopperNetwork(lookup);
  assert.equal(JSON.stringify(pub).includes(QA_ROOF), false);

  const narrowed = await resolveVdpCtas({ listingId: 'mc-real-9' }, {
    listOnboardedRooftops: async () => [HONDA],
    lookupListingIdentity: async () => ({
      status: 'found',
      identity: { listingId: 'mc-real-9', marketcheckDealerId: '1038994' },
    }),
  }, { userId: QA_USER, env: qaEnv({ DREVVY_QA_LISTING_IDS: 'mc-qa-net' }) });
  assert.equal(narrowed.state, 'off_network');
});

test('POST /api/consumer/otd-requests is 409 qa_shopper for an active QA shopper', async () => {
  const response = qaShopperOtdResponse(QA_USER, qaEnv());
  assert.ok(response);
  assert.equal(response?.status, 409);
  assert.deepEqual(await response?.json(), { error: 'qa_shopper' });
  assert.equal(qaShopperOtdResponse(OTHER_USER, qaEnv()), null);

  const repo = memoryOtdRequestRepository();
  await assert.rejects(
    () => requestOffNetworkOtd(QA_USER, {
      listingId: 'mc-listing-1',
      listingUrl: 'https://www.hondacarsorockhill.com/vdp/1',
      userId: OTHER_USER,
    }, {
      now: new Date(NOW),
      repo,
      qaEnv: qaEnv({ DREVVY_QA_LISTING_IDS: 'mc-only-qa' }),
      rooftops: {
        listOnboardedRooftops: async () => [HONDA],
        loadListingIdentity: async () => ({ marketcheckDealerId: '1038994' }),
      },
    }),
    (error: unknown) => error instanceof ShopperDealError && error.code === 'qa_shopper',
  );
  assert.equal(repo.rows.length, 0);
  const http = readFileSync(join(HERE, 'otd-http.ts'), 'utf8');
  const handler = http.slice(http.indexOf('export async function postConsumerOtdRequest'));
  assert.ok(handler.indexOf('qaShopperOtdResponse') < handler.indexOf('requestOffNetworkOtd'));
});

test('a bought outcome skips the close fee when the conversation is qa_allowlist', async () => {
  const fees: Array<Record<string, unknown>> = [];
  async function run(method: string) {
    fees.length = 0;
    const deals = memoryDeals();
    const inserted = await deals.insert(newDeal('mc-fee-1'));
    const supabase = {
      from: (table: string) => {
        if (table === 'dealer_close_fees') {
          return {
            insert: async (row: Record<string, unknown>) => {
              fees.push(row);
              return { error: null };
            },
          };
        }
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: { match_method: method, rooftop_id: QA_ROOF }, error: null }),
            }),
          }),
        };
      },
      rpc: async () => ({ data: [{ refunded: false, already_refunded: false, new_balance: 1 }], error: null }),
    };
    await answerOutcome(QA_USER, inserted.id, { bought: true, finalPrice: 30000 }, {
      deals,
      lifecycle: createMemoryLifecycleRepository(),
      now: new Date(NOW),
      live: false,
      supabase: supabase as unknown as DealDeps['supabase'],
    });
  }
  await run('qa_allowlist');
  assert.equal(fees.length, 0);
  await run('marketcheck_dealer_id');
  assert.equal(fees.length, 1);
  assert.equal(fees[0]?.amount_cents, 30000);
});

test('accept sets status accepted, is idempotent, and writes no fee', async () => {
  assert.equal(threadSupportsSystemLine(), false);
  const deals = memoryDeals();
  const inserted = await deals.insert(newDeal('mc-accept-1'));
  const tables: string[] = [];
  const supabase = {
    from: (table: string) => {
      tables.push(table);
      throw new Error(`accept touched ${table}`);
    },
  };
  const deps: DealDeps = {
    deals,
    lifecycle: createMemoryLifecycleRepository(),
    now: new Date(NOW),
    live: false,
    supabase: supabase as unknown as DealDeps['supabase'],
  };
  const first = await acceptShopperDeal(QA_USER, inserted.id, deps);
  const second = await acceptShopperDeal(QA_USER, inserted.id, deps);
  assert.equal(first.status, 'accepted');
  assert.equal(second.status, 'accepted');
  assert.equal(deals.accepts, 1);
  assert.equal(tables.length, 0);
  await assert.rejects(
    () => acceptShopperDeal(OTHER_USER, inserted.id, deps),
    (error: unknown) => error instanceof ShopperDealError && error.code === 'not_found',
  );
  const closed = await deals.insert(newDeal('mc-accept-2'));
  await deals.close(QA_USER, closed.id);
  await assert.rejects(
    () => acceptShopperDeal(QA_USER, closed.id, deps),
    (error: unknown) => error instanceof ShopperDealError && error.code === 'deal_closed',
  );
  const route = readFileSync(join(HERE, '../../app/api/consumer/deals/[id]/accept/route.ts'), 'utf8');
  const executable = route.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.match(route, /requireShopperAuth/);
  assert.match(route, /acceptShopperDeal/);
  assert.equal(executable.includes('dealer_close_fees'), false);
  assert.equal(executable.includes('consume_credit_atomic'), false);
  assert.equal(executable.includes('recordDealerCloseFee'), false);
});

test('PATCH hidden drops the deal from the shopper list and leaves the desk stage alone', async () => {
  const deals = memoryDeals();
  const inserted = await deals.insert(newDeal('mc-hide-1'));
  let notices = 0;
  const deps: DealDeps = {
    deals,
    lifecycle: createMemoryLifecycleRepository(),
    now: new Date(NOW),
    live: false,
    notify: async () => {
      notices += 1;
    },
    supabase: {
      from: () => ({
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: { balance: 1, lifetime_purchased: 1, lifetime_used: 0, lifetime_refunded: 0 }, error: null }),
          }),
        }),
      }),
    } as unknown as DealDeps['supabase'],
  };
  const before = deriveConversationStage({ dealStatus: inserted.status });
  const hidden = await setShopperDealHidden(QA_USER, inserted.id, true, deps);
  assert.equal(hidden.hidden, true);
  assert.equal(hidden.status, 'interested');
  assert.equal(deriveConversationStage({ dealStatus: hidden.status }), before);
  assert.equal(before, 'new_request');
  const listed = await listShopperCars(QA_USER, deps);
  assert.equal(listed.deals.length, 0);
  const included = await listShopperCars(QA_USER, deps, { includeHidden: true });
  assert.equal(included.deals.length, 1);
  const shown = await setShopperDealHidden(QA_USER, inserted.id, false, deps);
  assert.equal(shown.hidden, false);
  assert.equal(shown.status, 'interested');
  assert.equal((await listShopperCars(QA_USER, deps)).deals.length, 1);
  assert.equal(notices, 0);
  await assert.rejects(
    () => setShopperDealHidden(OTHER_USER, inserted.id, true, deps),
    (error: unknown) => error instanceof ShopperDealError && error.code === 'not_found',
  );

  const desk = readFileSync(join(HERE, '../dealer/live-store.ts'), 'utf8');
  assert.equal(desk.includes('shopper_hidden_at'), false);
  const dealRoute = readFileSync(join(HERE, '../../app/api/consumer/deals/[id]/route.ts'), 'utf8');
  assert.match(dealRoute, /setShopperDealHidden/);
  assert.match(dealRoute, /removeShopperCar/);
  const listRoute = readFileSync(join(HERE, '../../app/api/consumer/deals/route.ts'), 'utf8');
  assert.match(listRoute, /includeHidden/);
});

test('an allowlisted shopper does not rewrite a real conversation, and the close fee still applies', async () => {
  const deals = memoryDeals();
  const inserted = await deals.insert(newDeal('mc-real-thread'));
  const writes: Array<Record<string, unknown>> = [];
  const fees: Array<Record<string, unknown>> = [];
  const spends: unknown[] = [];
  const existing = {
    rooftop_id: HONDA.id,
    match_method: 'marketcheck_dealer_id',
    opener: 'Dana wants your best itemized out-the-door',
  };
  let lookups = 0;
  const supabase = {
    from: (table: string) => {
      if (table === 'shopper_dealer_conversations') {
        return {
          upsert: async (data: Record<string, unknown>) => {
            writes.push(data);
            return { error: null };
          },
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: { ...existing }, error: null }),
            }),
          }),
        };
      }
      if (table === 'dealer_close_fees') {
        return {
          insert: async (row: Record<string, unknown>) => {
            fees.push(row);
            return { error: null };
          },
        };
      }
      if (table === 'consumer_profiles') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: { first_name: 'Dana Blake' }, error: null }),
            }),
          }),
        };
      }
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({
              data: { balance: 2, lifetime_purchased: 2, lifetime_used: 0, lifetime_refunded: 0, user_id: QA_USER },
              error: null,
            }),
          }),
        }),
      };
    },
    rpc: async (fnName: string, params: unknown) => {
      spends.push({ fnName, params });
      return { data: [{ refunded: false, already_refunded: false, new_balance: 2 }], error: null };
    },
  };
  const deps = {
    deals,
    lifecycle: createMemoryLifecycleRepository(),
    now: new Date(NOW),
    live: false,
    supabase: supabase as unknown as DealDeps['supabase'],
    qaEnv: qaEnv(),
    rooftops: {
      listOnboardedRooftops: async () => [HONDA],
      lookupListingIdentity: async () => {
        lookups += 1;
        return { status: 'found' as const, identity: { listingId: 'mc-real-thread', marketcheckDealerId: '1038994' } };
      },
    },
  };
  await assert.rejects(
    () => startDealerConversation(QA_USER, { listingId: 'mc-real-thread', vehicle: VEHICLE }, deps),
    (error: unknown) => error instanceof ShopperDealError && error.code === 'qa_shopper_has_real_thread',
  );
  assert.equal(writes.length, 0);
  assert.equal(spends.length, 0);
  assert.equal(lookups, 0);
  assert.equal(existing.match_method, 'marketcheck_dealer_id');

  await answerOutcome(QA_USER, inserted.id, { bought: true, finalPrice: 30000 }, deps);
  assert.equal(fees.length, 1);
  assert.equal(fees[0]?.amount_cents, 30000);
  assert.equal(existing.match_method, 'marketcheck_dealer_id');
});

test('an active QA shopper cannot post on a real rooftop thread', async () => {
  const inserts: Array<Record<string, unknown>> = [];
  const messages: Array<Record<string, unknown>> = [];
  function client(method: string) {
    return {
      from(table: string) {
        if (table === 'shopper_dealer_conversations') {
          return {
            select() {
              return {
                eq() {
                  return {
                    async maybeSingle() {
                      return {
                        data: {
                          deal_id: '22222222-2222-4222-8222-222222222222',
                          consumer_user_id: QA_USER,
                          shopper_first_name: 'Dana Blake',
                          opener: 'Dana wants your best itemized out-the-door',
                          channel: 'in_app_message',
                          match_method: method,
                        },
                        error: null,
                      };
                    },
                  };
                },
              };
            },
          };
        }
        return {
          select() {
            return {
              eq() {
                const builder = {
                  order() { return builder; },
                  limit() { return builder; },
                  then(
                    onFulfilled: (value: { data: Array<Record<string, unknown>>; error: null }) => unknown,
                    onRejected?: (error: unknown) => unknown,
                  ) {
                    return Promise.resolve({
                      data: messages.map((row) => ({ ...row })),
                      error: null as null,
                    }).then(onFulfilled, onRejected);
                  },
                };
                return builder;
              },
            };
          },
          insert(data: Record<string, unknown>) {
            inserts.push(data);
            const row = { id: 'shopper-1', ...data };
            messages.push(row);
            const result = { data: row, error: null as null };
            const builder = {
              select() { return builder; },
              maybeSingle: async () => result,
            };
            return builder;
          },
        };
      },
    };
  }
  await assert.rejects(
    () => postShopperThreadMessage(
      client('marketcheck_dealer_id') as never,
      QA_USER,
      '22222222-2222-4222-8222-222222222222',
      'Is the car still there?',
      new Date(NOW),
      { env: qaEnv(), store: new MemoryRateLimitStore() },
    ),
    (error: unknown) => error instanceof ShopperDealError && error.code === 'qa_shopper_real_thread',
  );
  assert.equal(inserts.length, 0);
  assert.equal(messages.length, 0);

  const posted = await postShopperThreadMessage(
    client('qa_allowlist') as never,
    QA_USER,
    '22222222-2222-4222-8222-222222222222',
    'Is the car still there?',
    new Date(NOW),
    { env: qaEnv(), store: new MemoryRateLimitStore() },
  );
  assert.equal(posted.messages.some((message) => message.body === 'Is the car still there?'), true);
  assert.equal(inserts.length, 1);
  assert.equal(inserts[0]?.author, 'shopper');
});

test('accept, hide, and deal reads are private and not stored', async () => {
  const ok = shopperPrivateJson({ success: true });
  assert.equal(ok.headers.get('cache-control'), 'private, no-store');
  const { GET: listDeals } = await import('@/app/api/consumer/deals/route');
  const { GET: readDeal, PATCH: hideDeal } = await import('@/app/api/consumer/deals/[id]/route');
  const { POST: acceptDeal } = await import('@/app/api/consumer/deals/[id]/accept/route');
  const list = await listDeals(new Request('https://shop.example/api/consumer/deals') as never);
  const one = await readDeal(new Request('https://shop.example/api/consumer/deals/x') as never, { params: Promise.resolve({ id: 'x' }) });
  const hidden = await hideDeal(new Request('https://shop.example/api/consumer/deals/x', { method: 'PATCH' }) as never, { params: Promise.resolve({ id: 'x' }) });
  const accepted = await acceptDeal(new Request('https://shop.example/api/consumer/deals/x/accept', { method: 'POST' }) as never, { params: Promise.resolve({ id: 'x' }) });
  for (const response of [list, one, hidden, accepted]) {
    assert.equal(response.status, 401);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
  }
  const listSource = readFileSync(join(HERE, '../../app/api/consumer/deals/route.ts'), 'utf8');
  const dealSource = readFileSync(join(HERE, '../../app/api/consumer/deals/[id]/route.ts'), 'utf8');
  const acceptSource = readFileSync(join(HERE, '../../app/api/consumer/deals/[id]/accept/route.ts'), 'utf8');
  assert.match(listSource, /shopperPrivateJson\(\{ success: true, data: result\.deals/);
  assert.match(dealSource, /shopperPrivateJson\(\{ success: true, data \}\)/);
  assert.match(dealSource, /shopperPrivateJson\(\{ success: true, data: result \}\)/);
  assert.match(acceptSource, /shopperPrivateJson\(\{ success: true, data: deal \}\)/);
});

test('the SQL files are manual, idempotent, and still allow the existing match methods', () => {
  const matchSql = readFileSync(join(REPO, 'supabase/held/qa_allowlist_match_method.sql'), 'utf8');
  const hideSql = readFileSync(join(REPO, 'supabase/held/shopper_deal_hidden_at.sql'), 'utf8');
  for (const sql of [matchSql, hideSql]) {
    assert.match(sql, /HELD\. NOT APPLIED\. Do not move into supabase\/migrations\./);
    assert.match(sql, /DO NOT APPLY until Security and DW approve/);
    assert.match(sql, /Pre-check/);
    assert.match(sql, /Verify/);
    assert.match(sql, /Rollback/);
  }
  const migrations = readdirSync(join(REPO, 'supabase/migrations'));
  assert.equal(migrations.some((name) => name.includes('qa_allowlist') || name.includes('shopper_hidden')), false);
  assert.equal(existsSync(join(REPO, 'supabase/migrations/20261201193000_qa_allowlist_match_method.sql')), false);
  assert.equal(existsSync(join(REPO, 'supabase/migrations/20261201193100_shopper_deal_hidden_at.sql')), false);
  for (const method of ['marketcheck_dealer_id', 'listing_url', 'dealer_domain', 'qa_allowlist']) {
    assert.match(matchSql, new RegExp(method));
  }
  assert.match(matchSql, /drop constraint if exists shopper_dealer_conversations_match_method_check/);
  const executable = matchSql.replace(/--.*$/gm, '');
  const begin = executable.indexOf('begin;');
  const drop = executable.indexOf('drop constraint if exists shopper_dealer_conversations_match_method_check');
  const commit = executable.indexOf('commit;');
  assert.ok(begin >= 0 && begin < drop && drop < commit);
  assert.match(hideSql, /shopper_hidden_at timestamptz/);
  assert.match(hideSql, /add column if not exists/);
  const workflow = readFileSync(join(REPO, '.github/workflows/ci.yml'), 'utf8');
  assert.equal(workflow.includes('supabase db'), false);
  assert.equal(workflow.includes('20261201193000'), false);
  assert.equal(workflow.includes('20261201193100'), false);
});
