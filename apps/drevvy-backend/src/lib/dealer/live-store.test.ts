import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import type { SupabaseClient } from '@supabase/supabase-js';

import { inNetworkOpener } from './rooftop-match';
import {
  analyticsForLiveBundle,
  assembleLiveAnalytics,
  assembleLiveConversation,
  assembleLiveInbox,
  DealerDeskQueryError,
  DESK_CONVERSATION_LIMIT,
  deriveConversationStage,
  deskVehicleFromSnapshot,
  SELECT_IN_BATCH,
  selectInBatches,
  shopperRefFromDealId,
  type LiveDeskBundle,
} from './live-store';

const HERE = dirname(fileURLToPath(import.meta.url));
const NOW = new Date('2026-10-28T15:00:00.000Z');
const DEAL_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

function walk(value: unknown, path: string): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => walk(item, `${path}[${index}]`));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      assert.equal(
        ['phone', 'email', 'address', 'vin', 'consumeruserid', 'city'].includes(key.toLowerCase()),
        false,
        key,
      );
      walk(child, `${path}.${key}`);
    }
    return;
  }
  if (typeof value === 'string') {
    assert.equal(value.includes('@'), false, path);
    assert.equal(/negotiat/i.test(value), false, path);
  }
}

const ROW = {
  deal_id: DEAL_ID,
  rooftop_id: '11111111-1111-4111-8111-111111111111',
  shopper_first_name: 'Dana Blake',
  opener: inNetworkOpener('Dana'),
  created_at: '2026-10-28T12:00:00.000Z',
  otd_warning_count: 0,
  otd_itemized_at: null,
  otd_removal_recommended_at: null,
  come_in_admin_flag: false,
  first_reply_at: null,
  stated_price_cents: null,
  written_otd_cents: null,
  dealer_marked_sold_at: null,
};

const DEAL = {
  id: DEAL_ID,
  listing_id: 'lst_rav4',
  status: 'interested',
  vehicle_snapshot: {
    year: 2024,
    make: 'Toyota',
    model: 'RAV4',
    trim: 'XLE',
    price: 33240,
    vin: 'JTMRWRFV0RD000001',
    city: 'Atlanta',
  },
  created_at: '2026-10-28T12:00:00.000Z',
};

test('desk vehicle and ref strip shopper and listing identity', () => {
  assert.equal(shopperRefFromDealId(DEAL_ID), '#AAAA');
  const desk = deskVehicleFromSnapshot(DEAL.vehicle_snapshot);
  assert.deepEqual(desk.vehicle, { year: 2024, make: 'Toyota', model: 'RAV4', trim: 'XLE' });
  assert.equal(desk.advertisedPriceCents, 3_324_000);
  assert.equal('vin' in desk.vehicle, false);
  assert.equal(JSON.stringify(desk).includes('Atlanta'), false);
  assert.equal(JSON.stringify(desk).includes('JTMR'), false);
});

test('stages follow reply, numbers, sold, and closed signals', () => {
  assert.equal(deriveConversationStage({}), 'new_request');
  assert.equal(deriveConversationStage({ firstReplyAt: NOW.toISOString() }), 'in_conversation');
  assert.equal(deriveConversationStage({ otdItemizedAt: NOW.toISOString() }), 'numbers_shared');
  assert.equal(deriveConversationStage({ bought: true }), 'car_sold');
  assert.equal(deriveConversationStage({ dealerMarkedSoldAt: NOW.toISOString() }), 'car_sold');
  assert.equal(deriveConversationStage({ endState: 'ended_no_response' }), 'no_reply');
  assert.equal(deriveConversationStage({ dealStatus: 'closed' }), 'closed');
});

test('live inbox is first-name-only and rooftop scoped', () => {
  const conversation = assembleLiveConversation(ROW, DEAL, [], [], null);
  assert.equal(conversation.shopperFirstName, 'Dana');
  assert.equal(conversation.shopperRef, '#AAAA');
  assert.equal(conversation.rooftopId, ROW.rooftop_id);
  assert.equal(conversation.stage, 'new_request');
  assert.equal(conversation.messages[0]?.kind, 'opener');
  assert.equal(conversation.messages[0]?.body, 'Dana wants your best itemized out-the-door');
  assert.equal(conversation.stockNumber, '—');
  assert.equal(JSON.stringify(conversation).includes('Blake'), false);
  assert.equal(JSON.stringify(conversation).includes('Atlanta'), false);
  assert.equal(JSON.stringify(conversation).includes('JTMR'), false);
  walk(conversation, 'conversation');

  const bundle: LiveDeskBundle = {
    conversations: [ROW],
    deals: [DEAL],
    messages: [],
    warnings: [],
    lifecycle: [],
  };
  const needs = assembleLiveInbox(bundle, 'needs_reply', NOW);
  assert.equal(needs.length, 1);
  assert.equal(needs[0]?.shopperFirstName, 'Dana');
  assert.equal(needs[0]?.needsReply, true);
  assert.equal(needs[0]?.lastMessageAt, ROW.created_at);
  assert.equal(needs[0]?.timeZone, 'America/New_York');
  const chatting = assembleLiveInbox({
    ...bundle,
    conversations: [{ ...ROW, first_reply_at: '2026-10-28T12:10:00.000Z' }],
    messages: [{
      id: 'm1',
      deal_id: DEAL_ID,
      author: 'salesperson',
      kind: 'chat',
      body: 'Yes, that RAV4 is here.',
      sent_at: '2026-10-28T12:10:00.000Z',
    }],
  }, 'in_chat', NOW);
  assert.equal(chatting[0]?.stage, 'in_conversation');
  assert.equal(chatting[0]?.needsReply, false);
  assert.equal(chatting[0]?.lastMessageAt, '2026-10-28T12:10:00.000Z');

  const zonedDeal = {
    ...DEAL,
    vehicle_snapshot: { ...DEAL.vehicle_snapshot, timeZone: 'America/Chicago' },
  };
  const zoned = assembleLiveConversation(ROW, zonedDeal, [], [], null);
  assert.equal(zoned.timeZone, 'America/Chicago');
  assert.equal(JSON.stringify(zoned).includes('Atlanta'), false);
  const zonedInbox = assembleLiveInbox({ ...bundle, deals: [zonedDeal] }, 'needs_reply', NOW);
  assert.equal(zonedInbox[0]?.timeZone, 'America/Chicago');
});

test('live analytics counts rooftop conversations in range, not sample cards', () => {
  const started = assembleLiveConversation(ROW, DEAL, [], [], null);
  const closed = assembleLiveConversation(
    { ...ROW, deal_id: 'bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee', dealer_marked_sold_at: '2026-10-27T12:00:00.000Z' },
    { ...DEAL, id: 'bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee' },
    [],
    [],
    { deal_id: 'bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee', end_state: 'sold', bought: true },
  );
  const numbered = assembleLiveConversation(
    {
      ...ROW,
      deal_id: 'cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      first_reply_at: '2026-10-28T12:16:00.000Z',
      otd_itemized_at: '2026-10-28T12:16:00.000Z',
      stated_price_cents: 3_300_000,
    },
    { ...DEAL, id: 'cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee' },
    [],
    [],
    null,
  );
  const summary = assembleLiveAnalytics([started, closed, numbered], '7d', NOW);
  assert.equal(summary.source, 'live');
  assert.equal(summary.conversationsStarted, 3);
  assert.equal(summary.conversationsClosed, 1);
  assert.equal(summary.numbersShared, 1);
  assert.equal(summary.replyRate, 1 / 3);
  assert.equal(summary.medianFirstReplyMinutes, 16);
});

test('composer routes persist through live store helpers, not mock.ts', () => {
  const messages = readFileSync(join(HERE, '../../app/api/dealer/v1/leads/[leadId]/messages/route.ts'), 'utf8');
  const numbers = readFileSync(join(HERE, '../../app/api/dealer/v1/leads/[leadId]/numbers/route.ts'), 'utf8');
  const inbox = readFileSync(join(HERE, '../../app/api/dealer/v1/inbox/route.ts'), 'utf8');
  const analytics = readFileSync(join(HERE, '../../app/api/dealer/v1/analytics/route.ts'), 'utf8');
  const actions = readFileSync(join(HERE, '../../app/dealer/actions.ts'), 'utf8');
  assert.match(messages, /postLiveMessage/);
  assert.match(numbers, /shareLiveNumbers/);
  assert.match(inbox, /listLiveInbox/);
  assert.match(analytics, /liveAnalytics/);
  assert.match(actions, /postLiveMessage/);
  assert.match(actions, /requireDealerPageSession/);

  const store = readFileSync(join(HERE, 'live-store.ts'), 'utf8');
  const desk = readFileSync(join(HERE, 'desk-data.ts'), 'utf8');
  assert.equal(SELECT_IN_BATCH, 100);
  assert.equal(DESK_CONVERSATION_LIMIT, 500);
  assert.match(store, /\.order\('created_at', \{ ascending: false \}\)\s*\.limit\(DESK_CONVERSATION_LIMIT\)/);
  const deskAnalytics = desk.slice(desk.indexOf('export async function loadDeskAnalytics'));
  assert.match(deskAnalytics, /loadLiveDeskBundle\(/);
  assert.match(deskAnalytics, /analyticsForLiveBundle\(/);
  assert.equal(deskAnalytics.includes('liveAnalytics('), false);
});

test('one live bundle feeds every analytics range', () => {
  const bundle: LiveDeskBundle = {
    conversations: [ROW],
    deals: [DEAL],
    messages: [],
    warnings: [],
    lifecycle: [],
  };
  const summaries = analyticsForLiveBundle(bundle, ['7d', '30d', '90d'], NOW);
  assert.deepEqual(summaries.map((summary) => summary.range), ['7d', '30d', '90d']);
  assert.ok(summaries.every((summary) => summary.conversationsStarted === 1));
  assert.equal(summaries[0]?.source, 'live');
});

test('selectInBatches runs id filters in parallel batches and throws on a database error', async () => {
  const ids = Array.from({ length: SELECT_IN_BATCH * 2 + 5 }, (_, index) => `deal-${index}`);
  const seen: string[][] = [];
  let started = 0;
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const supabase = {
    from(table: string) {
      assert.equal(table, 'shopper_deals');
      return {
        select(columns: string) {
          assert.equal(columns, 'id');
          return {
            in(column: string, batch: string[]) {
              assert.equal(column, 'id');
              seen.push(batch);
              started += 1;
              return gate.then(() => ({
                data: batch.map((id) => ({ id })),
                error: null,
              }));
            },
          };
        },
      };
    },
  };

  const pending = selectInBatches<{ id: string }>(
    supabase as unknown as SupabaseClient,
    'shopper_deals',
    'id',
    'id',
    [...ids, ids[0] ?? ''],
  );
  assert.equal(started, 3);
  assert.deepEqual(seen.map((batch) => batch.length), [SELECT_IN_BATCH, SELECT_IN_BATCH, 5]);
  release();
  const rows = await pending;
  assert.equal(rows.length, ids.length);

  const empty = await selectInBatches(
    { from() { throw new Error('should not query'); } } as unknown as SupabaseClient,
    'shopper_deals',
    'id',
    'id',
    [],
  );
  assert.deepEqual(empty, []);

  const failing = {
    from() {
      return {
        select() {
          return {
            in() {
              return Promise.resolve({ data: null, error: { message: 'relation does not exist' } });
            },
          };
        },
      };
    },
  };
  await assert.rejects(
    () => selectInBatches(failing as unknown as SupabaseClient, 'shopper_deals', 'id', 'id', ['deal-1']),
    (error: unknown) => error instanceof DealerDeskQueryError && error.message === 'relation does not exist',
  );
});

function queryErrorClient(error: { message: string; code?: string }) {
  return {
    from() {
      return {
        select() {
          return {
            in() {
              return Promise.resolve({ data: null, error });
            },
          };
        },
      };
    },
  };
}

test('a missing shopper_deal_lifecycle relation is empty and other failures still throw', async () => {
  const store = readFileSync(join(HERE, 'live-store.ts'), 'utf8');
  assert.equal(store.split('allowMissingRelation: true').length - 1, 1);
  assert.match(store, /'shopper_deal_lifecycle'[\s\S]{0,240}allowMissingRelation: true/);

  const missing = [
    { message: 'relation "public.shopper_deal_lifecycle" does not exist', code: '42P01' },
    { message: "Could not find the table 'public.shopper_deal_lifecycle' in the schema cache", code: 'PGRST205' },
    { message: 'relation does not exist' },
    { message: 'schema cache miss for shopper_deal_lifecycle' },
  ];
  for (const error of missing) {
    const rows = await selectInBatches(
      queryErrorClient(error) as unknown as SupabaseClient,
      'shopper_deal_lifecycle',
      'deal_id, end_state, bought',
      'deal_id',
      ['deal-1'],
      { allowMissingRelation: true },
    );
    assert.deepEqual(rows, [], error.message);
  }

  await assert.rejects(
    () => selectInBatches(
      queryErrorClient({ message: 'connection refused', code: '08006' }) as unknown as SupabaseClient,
      'shopper_deal_lifecycle',
      'deal_id, end_state, bought',
      'deal_id',
      ['deal-1'],
      { allowMissingRelation: true },
    ),
    (error: unknown) => error instanceof DealerDeskQueryError && error.message === 'connection refused',
  );

  for (const table of ['shopper_deals', 'shopper_dealer_messages', 'dealer_otd_warnings'] as const) {
    await assert.rejects(
      () => selectInBatches(
        queryErrorClient({ message: 'relation does not exist', code: '42P01' }) as unknown as SupabaseClient,
        table,
        'id',
        'id',
        ['deal-1'],
      ),
      (error: unknown) => error instanceof DealerDeskQueryError && error.message === 'relation does not exist',
      table,
    );
  }
});
