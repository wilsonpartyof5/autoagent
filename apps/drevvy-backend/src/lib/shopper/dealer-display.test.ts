import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import type { SupabaseClient } from '@supabase/supabase-js';

import { MemoryRateLimitStore } from '@/lib/public-discover/rate-limit';

import { addShopperCar, getShopperCar, listShopperCars, type DealDeps } from './deal-actions';
import {
  CONVERSATION_LINK_COLUMNS,
  DEALERSHIP_BATCH_COLUMNS,
  DEALERSHIP_NAME_COLUMN,
  DEALERSHIP_PUBLIC_COLUMNS,
  OWNED_DEAL_DEALER_CAP,
  dealerFromRooftopRow,
  loadOwnedDealDealers,
  loadRooftopPublicDealer,
  revealShopperDealer,
} from './dealer-display';
import {
  ShopperDealConflict,
  type NewShopperDeal,
  type ShopperDealRepository,
  type ShopperDealRow,
} from './deals';
import { createMemoryLifecycleRepository } from './lifecycle-store';
import { readShopperThread } from './thread';

const USER = 'shopper-1';
const OTHER = 'shopper-2';
const ROOF = 'roof-honda';
const PHONE = '803-555-0199';
const EMAIL = 'desk@honda.example';
const MARKETCHECK = '1038994';
const WEBSITE = 'https://www.hondacarsorockhill.com';
const SALESPERSON = 'Pat Secret';
const NOTES = 'internal rooftop note';
const STREET = '123 Secret Street';

const ROOFTOP_ROW = {
  id: ROOF,
  name: 'Honda Cars Of Rock Hill',
  city: 'Rock Hill',
  state: 'SC',
  phone: PHONE,
  email: EMAIL,
  marketcheck_dealer_id: MARKETCHECK,
  marketcheck_website_url: WEBSITE,
  website: WEBSITE,
  salesperson: SALESPERSON,
  notes: NOTES,
  street: STREET,
  logo_url: 'https://cdn.example/logo.png',
  marketcheck_zip: '29730',
};

const VEHICLE = { year: 2024, make: 'Honda', model: 'CR-V', price: 32900 };

type QueryCall = {
  table: string;
  columns: string;
  filters: Array<[string, unknown]>;
  inFilters: Array<[string, readonly unknown[]]>;
  limit: number | null;
  single: boolean;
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
    async insert(deal: NewShopperDeal) {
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
    async list(consumerUserId) {
      return rows.filter((row) => row.consumerUserId === consumerUserId);
    },
    async get(consumerUserId, dealId) {
      return rows.find((row) => row.consumerUserId === consumerUserId && row.id === dealId) ?? null;
    },
    async close() {
      return null;
    },
    async discard() {
      return undefined;
    },
  };
}

function seedDeal(repo: ReturnType<typeof memoryDeals>, consumerUserId: string, listingId: string, id = randomUUID()): ShopperDealRow {
  const now = '2026-12-01T16:00:00.000Z';
  const row: ShopperDealRow = {
    id,
    consumerUserId,
    listingId,
    status: 'interested',
    outreachLockedUntilPaid: true,
    vehicle: VEHICLE,
    createdAt: now,
    updatedAt: now,
  };
  repo.rows.push(row);
  return row;
}

type Conversation = {
  deal_id: string;
  consumer_user_id: string;
  rooftop_id: string;
  channel?: string;
  shopper_first_name?: string | null;
  opener?: string | null;
};

function client(options: {
  conversations?: Conversation[];
  rooftop?: Record<string, unknown> | null;
  missingCityState?: boolean;
  ignoreOwnerFilter?: boolean;
  balance?: number;
  messages?: Array<Record<string, unknown>>;
}) {
  const calls: QueryCall[] = [];
  const conversations = options.conversations ?? [];
  const balance = options.balance ?? 5;
  const supabase = {
    calls,
    from(table: string) {
      if (table === 'shopper_dealer_messages') {
        const result = { data: options.messages ?? [], error: null as null };
        return {
          select() {
            return this;
          },
          eq() {
            return Promise.resolve(result);
          },
        };
      }
      const filters: Array<[string, unknown]> = [];
      const inFilters: Array<[string, readonly unknown[]]> = [];
      let columns = '';
      let limit: number | null = null;
      const run = (single: boolean) => {
        const call: QueryCall = {
          table,
          columns,
          filters: filters.map((pair) => [pair[0], pair[1]] as [string, unknown]),
          inFilters: inFilters.map((pair) => [pair[0], [...pair[1]]] as [string, readonly unknown[]]),
          limit,
          single,
        };
        calls.push(call);
        const filter = (column: string) => call.filters.find((pair) => pair[0] === column)?.[1];
        const inFilter = (column: string) => call.inFilters.find((pair) => pair[0] === column)?.[1];
        if (table === 'shopper_credits') {
          return {
            data: single ? {
              user_id: filter('user_id'),
              balance,
              lifetime_purchased: balance,
              lifetime_used: 0,
              lifetime_refunded: 0,
            } : [],
            error: null,
          };
        }
        if (table === 'shopper_dealer_conversations') {
          const dealId = filter('deal_id');
          const dealIds = inFilter('deal_id');
          const owner = filter('consumer_user_id');
          let rows = conversations.filter((item) => {
            if (dealId != null && item.deal_id !== dealId) return false;
            if (dealIds && !dealIds.includes(item.deal_id)) return false;
            if (options.ignoreOwnerFilter || owner == null) return true;
            return item.consumer_user_id === owner;
          });
          if (limit != null) rows = rows.slice(0, limit);
          return { data: single ? rows[0] ?? null : rows, error: null };
        }
        if (table === 'dealerships') {
          const wide = columns === DEALERSHIP_PUBLIC_COLUMNS || columns === DEALERSHIP_BATCH_COLUMNS;
          if (options.missingCityState && wide) {
            return { data: null, error: { code: '42703', message: 'column dealerships.city does not exist' } };
          }
          const ids = new Set<unknown>([filter('id'), ...(inFilter('id') ?? [])]);
          const matches = options.rooftop && ids.has(options.rooftop.id) ? [options.rooftop] : [];
          const projected = matches.map((row) => {
            if (columns === DEALERSHIP_NAME_COLUMN || columns === 'id, name') {
              return { id: row.id, name: row.name };
            }
            return row;
          });
          return { data: single ? projected[0] ?? null : projected, error: null };
        }
        return { data: single ? null : [], error: null };
      };
      const builder = {
        select(cols: string) {
          columns = cols;
          return builder;
        },
        eq(column: string, value: unknown) {
          filters.push([column, value]);
          return builder;
        },
        in(column: string, values: readonly unknown[]) {
          inFilters.push([column, values]);
          return builder;
        },
        limit(value: number) {
          limit = value;
          return builder;
        },
        maybeSingle() {
          return Promise.resolve(run(true));
        },
        then(
          onFulfilled: (value: { data: unknown; error: { code?: string; message?: string } | null }) => unknown,
          onRejected?: (reason: unknown) => unknown,
        ) {
          return Promise.resolve(run(false)).then(onFulfilled, onRejected);
        },
      };
      return builder;
    },
    async rpc(fnName: string) {
      if (fnName !== 'consume_credit_atomic') return { data: null, error: { message: 'unknown' } };
      return { data: [{ consumed: true, already_consumed: false, balance: balance - 1 }], error: null };
    },
  };
  return supabase;
}

function deps(repo: ReturnType<typeof memoryDeals>, supabase: ReturnType<typeof client>): DealDeps {
  return {
    deals: repo,
    lifecycle: createMemoryLifecycleRepository(),
    now: new Date('2026-12-01T16:00:00.000Z'),
    live: false,
    supabase: supabase as unknown as DealDeps['supabase'],
  };
}

const DEALER_KEYS = ['name', 'city', 'state'];
const LEAKS = [PHONE, EMAIL, MARKETCHECK, WEBSITE, SALESPERSON, NOTES, STREET, ROOF];

function assertPublicDealer(dealer: unknown, expected: { name: string; city: string | null; state: string | null }) {
  assert.deepEqual(dealer, expected);
  assert.deepEqual(Object.keys(dealer as object), DEALER_KEYS);
  const encoded = JSON.stringify(dealer);
  for (const leak of LEAKS) assert.equal(encoded.includes(leak), false, leak);
}

test('a rooftop row keeps only name, city, and state', () => {
  assert.deepEqual(dealerFromRooftopRow(ROOFTOP_ROW), {
    name: 'Honda Cars Of Rock Hill',
    city: 'Rock Hill',
    state: 'SC',
  });
  assert.deepEqual(Object.keys(dealerFromRooftopRow(ROOFTOP_ROW) ?? {}), DEALER_KEYS);
  assert.equal(dealerFromRooftopRow({ name: '  ', city: 'Rock Hill', phone: PHONE }), null);
  assert.equal(dealerFromRooftopRow(null), null);
  assert.equal(DEALERSHIP_PUBLIC_COLUMNS.includes('phone'), false);
  assert.equal(DEALERSHIP_PUBLIC_COLUMNS.includes('email'), false);
  assert.equal(DEALERSHIP_PUBLIC_COLUMNS.includes('marketcheck'), false);
  assert.equal(DEALERSHIP_PUBLIC_COLUMNS.includes('website'), false);
  assert.equal(DEALERSHIP_NAME_COLUMN, 'name');
});

test('in-network deals expose the public rooftop and off-network deals stay null', async () => {
  const repo = memoryDeals();
  const inNetwork = seedDeal(repo, USER, 'mc-in-network');
  const offNetwork = seedDeal(repo, USER, 'mc-off-network');
  const supabase = client({
    conversations: [{ deal_id: inNetwork.id, consumer_user_id: USER, rooftop_id: ROOF }],
    rooftop: ROOFTOP_ROW,
  });
  const box = deps(repo, supabase);

  const listed = await listShopperCars(USER, box);
  const listedIn = listed.deals.find((deal) => deal.id === inNetwork.id);
  const listedOff = listed.deals.find((deal) => deal.id === offNetwork.id);
  assertPublicDealer(listedIn?.dealer, { name: 'Honda Cars Of Rock Hill', city: 'Rock Hill', state: 'SC' });
  assert.equal(listedOff?.dealer, null);

  const opened = await getShopperCar(USER, inNetwork.id, box);
  assertPublicDealer(opened.dealer, { name: 'Honda Cars Of Rock Hill', city: 'Rock Hill', state: 'SC' });
  const openedOff = await getShopperCar(USER, offNetwork.id, box);
  assert.equal(openedOff.dealer, null);

  const selects = supabase.calls.filter((call) => call.table === 'dealerships').map((call) => call.columns);
  assert.equal(selects.every((columns) => columns === DEALERSHIP_BATCH_COLUMNS), true);
  const links = supabase.calls.filter((call) => call.table === 'shopper_dealer_conversations');
  assert.equal(links.length, 3);
  assert.equal(links.every((call) => call.single === false), true);
  assert.equal(links.every((call) => call.columns === CONVERSATION_LINK_COLUMNS), true);
  assert.equal(links.every((call) => call.limit === OWNED_DEAL_DEALER_CAP), true);
  assert.equal(links.every((call) => call.filters.some((pair) => pair[0] === 'consumer_user_id' && pair[1] === USER)), true);
  assert.equal(links.every((call) => call.inFilters.some((pair) => pair[0] === 'deal_id')), true);
  const listedIds = links[0]?.inFilters.find((pair) => pair[0] === 'deal_id')?.[1] ?? [];
  assert.deepEqual([...listedIds].sort(), [inNetwork.id, offNetwork.id].sort());
});

test('another shopper conversation does not reveal a rooftop', async () => {
  const repo = memoryDeals();
  const deal = seedDeal(repo, USER, 'mc-foreign');
  const supabase = client({
    conversations: [{ deal_id: deal.id, consumer_user_id: OTHER, rooftop_id: ROOF }],
    rooftop: ROOFTOP_ROW,
    ignoreOwnerFilter: true,
  });
  const opened = await getShopperCar(USER, deal.id, deps(repo, supabase));
  assert.equal(opened.dealer, null);
  assert.equal(supabase.calls.some((call) => call.table === 'dealerships'), false);
  assert.equal(
    supabase.calls.some((call) => call.filters.some((pair) => pair[0] === 'consumer_user_id' && pair[1] === USER)),
    true,
  );
});

test('a missing city and state column still returns the public name', async () => {
  const supabase = client({ rooftop: ROOFTOP_ROW, missingCityState: true });
  const dealer = await loadRooftopPublicDealer(supabase as unknown as SupabaseClient, ROOF);
  assertPublicDealer(dealer, { name: 'Honda Cars Of Rock Hill', city: null, state: null });
  const selects = supabase.calls.filter((call) => call.table === 'dealerships').map((call) => call.columns);
  assert.deepEqual(selects, [DEALERSHIP_PUBLIC_COLUMNS, DEALERSHIP_NAME_COLUMN]);
});

test('an unreadable rooftop is null', async () => {
  const owned = await loadOwnedDealDealers(client({
    conversations: [{ deal_id: 'deal-1', consumer_user_id: USER, rooftop_id: 'missing-roof' }],
    rooftop: ROOFTOP_ROW,
  }) as unknown as SupabaseClient, USER, ['deal-1', 'deal-off']);
  assert.equal(owned.get('deal-1'), null);
  assert.equal(owned.get('deal-off'), null);
});

test('a passed rooftop id is not a dealer unless this shopper owns the conversation', async () => {
  const repo = memoryDeals();
  const unbound = client({ conversations: [], rooftop: ROOFTOP_ROW });
  const started = await addShopperCar(USER, {
    listingId: 'mc-start-1',
    vehicle: VEHICLE,
    rooftopId: ROOF,
  }, deps(repo, unbound));
  assert.equal(started.deal.dealer, null);
  assert.equal(unbound.calls.some((call) => call.table === 'dealerships'), false);
  assert.equal(JSON.stringify(started.deal).includes(ROOF), false);

  const ownedDeal = seedDeal(repo, USER, 'mc-owned');
  const owned = client({
    conversations: [{ deal_id: ownedDeal.id, consumer_user_id: USER, rooftop_id: ROOF }],
    rooftop: ROOFTOP_ROW,
  });
  const resumed = await addShopperCar(USER, {
    listingId: 'mc-owned',
    vehicle: VEHICLE,
    rooftopId: 'other-roof',
  }, deps(repo, owned));
  assertPublicDealer(resumed.deal.dealer, {
    name: 'Honda Cars Of Rock Hill',
    city: 'Rock Hill',
    state: 'SC',
  });
  const dealerIds = owned.calls
    .filter((call) => call.table === 'dealerships')
    .flatMap((call) => call.inFilters.filter((pair) => pair[0] === 'id').flatMap((pair) => pair[1]));
  assert.deepEqual(dealerIds, [ROOF]);
  assert.equal(dealerIds.includes('other-roof'), false);

  const threadClient = client({
    conversations: [{
      deal_id: started.deal.id,
      consumer_user_id: USER,
      rooftop_id: ROOF,
      channel: 'in_app_message',
      shopper_first_name: 'Dana',
      opener: 'Dana wants your best itemized out-the-door',
    }],
    rooftop: ROOFTOP_ROW,
    messages: [{
      id: 'msg-1',
      author: 'salesperson',
      kind: 'chat',
      body: 'It is here.',
      sent_at: '2026-12-01T16:05:00.000Z',
    }],
  });
  const thread = await readShopperThread(
    threadClient as unknown as SupabaseClient,
    USER,
    started.deal.id,
    { store: new MemoryRateLimitStore(), nowMs: Date.parse('2026-12-01T16:05:00.000Z') },
  );
  assertPublicDealer(thread.dealer, { name: 'Honda Cars Of Rock Hill', city: 'Rock Hill', state: 'SC' });
  assert.equal(JSON.stringify(thread).includes(PHONE), false);
  assert.equal(JSON.stringify(thread).includes(EMAIL), false);
  assert.equal(JSON.stringify(thread).includes(ROOF), false);
  assert.equal(threadClient.calls.some((call) => call.table === 'dealerships' && call.columns === DEALERSHIP_PUBLIC_COLUMNS), true);
  const link = threadClient.calls.find((call) => call.table === 'shopper_dealer_conversations');
  assert.equal(link?.columns.includes('rooftop_id'), true);
  assert.equal(link?.columns.includes('email'), false);
  assert.equal(link?.columns.includes('phone'), false);
});

test('owned dealer reads use one capped query', async () => {
  const ids = Array.from({ length: OWNED_DEAL_DEALER_CAP + 1 }, (_, index) => `deal-${index}`);
  const supabase = client({
    conversations: ids.map((id) => ({ deal_id: id, consumer_user_id: USER, rooftop_id: ROOF })),
    rooftop: ROOFTOP_ROW,
  });
  const owned = await loadOwnedDealDealers(supabase as unknown as SupabaseClient, USER, ids);
  assertPublicDealer(owned.get('deal-0'), { name: 'Honda Cars Of Rock Hill', city: 'Rock Hill', state: 'SC' });
  assert.equal(owned.get(`deal-${OWNED_DEAL_DEALER_CAP - 1}`)?.name, 'Honda Cars Of Rock Hill');
  assert.equal(owned.get(`deal-${OWNED_DEAL_DEALER_CAP}`), null);
  const links = supabase.calls.filter((call) => call.table === 'shopper_dealer_conversations');
  assert.equal(links.length, 1);
  assert.equal(links[0]?.limit, OWNED_DEAL_DEALER_CAP);
  assert.deepEqual(links[0]?.inFilters.find((pair) => pair[0] === 'deal_id')?.[1], ids.slice(0, OWNED_DEAL_DEALER_CAP));
  assert.equal(links[0]?.filters.some((pair) => pair[0] === 'consumer_user_id' && pair[1] === USER), true);
  const roofs = supabase.calls.filter((call) => call.table === 'dealerships');
  assert.equal(roofs.length, 1);
  assert.equal(roofs[0]?.columns, DEALERSHIP_BATCH_COLUMNS);
  assert.equal(roofs[0]?.single, false);
});

test('the reveal helper still returns a known label before any timing gate', () => {
  const display = { name: 'Honda Cars Of Rock Hill', city: 'Rock Hill', state: 'SC' };
  assert.deepEqual(
    revealShopperDealer(display, { dealerRevealed: false, offerForwardedAt: null }),
    display,
  );
  assert.deepEqual(
    revealShopperDealer(display, { dealerRevealed: true, offerForwardedAt: '2026-12-01T00:00:00.000Z' }),
    display,
  );
  assert.equal(revealShopperDealer(null, { dealerRevealed: true, offerForwardedAt: '2026-12-01T00:00:00.000Z' }), null);
  const here = dirname(fileURLToPath(import.meta.url));
  const source = readFileSync(join(here, 'dealer-display.ts'), 'utf8');
  const fn = source.slice(
    source.indexOf('export function revealShopperDealer'),
    source.indexOf('export function dealerFromRooftopRow'),
  );
  assert.equal(fn.includes('dealerRevealed'), false);
  assert.equal(fn.includes('offerForwardedAt'), false);
  const actions = readFileSync(join(here, 'deal-actions.ts'), 'utf8');
  const presented = actions.slice(
    actions.indexOf('async function presentedWithDealer'),
    actions.indexOf('async function presentedWithDealers'),
  );
  assert.equal(presented.includes('loadRooftopPublicDealer'), false);
  assert.match(presented, /loadOwnedDealDealers/);
  assert.match(presented, /revealShopperDealer/);
  const conversation = readFileSync(join(here, 'conversation.ts'), 'utf8');
  assert.match(conversation, /\.eq\('deal_id', dealId\)\s*\.eq\('consumer_user_id', userId\)/);
});

test('consumer deal routes stay private and do not add a migration', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const route of [
    '../../app/api/consumer/deals/route.ts',
    '../../app/api/consumer/deals/[id]/route.ts',
    '../../app/api/consumer/deals/[id]/messages/route.ts',
    '../../app/api/consumer/deals/[id]/outcome/route.ts',
    '../../app/api/consumer/deals/[id]/offer-forwarded/route.ts',
    '../../app/api/consumer/keys/conversation/route.ts',
  ]) {
    const source = readFileSync(join(here, route), 'utf8');
    assert.match(source, /export const dynamic = 'force-dynamic'/);
    assert.match(source, /shopperPrivateJson/);
    assert.equal(source.includes('max-age'), false);
  }
  const display = readFileSync(join(here, 'dealer-display.ts'), 'utf8');
  assert.equal(/create policy|grant select|enable row level security/i.test(display), false);
});
