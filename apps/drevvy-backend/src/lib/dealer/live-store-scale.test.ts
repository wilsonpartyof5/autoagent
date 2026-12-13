import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import type { SupabaseClient } from '@supabase/supabase-js';

import { isDuplicateDealerReply } from './reply-guard';
import {
  boundedLiveReplyKey,
  commitLiveSold,
  DealerDeskQueryError,
  LIVE_REPLY_KEY_MAX,
  LIVE_REPLY_KEY_MAX_LENGTH,
  LIVE_REPLY_KEY_TTL_MS,
  MESSAGE_DETAIL_OPTIONS,
  MESSAGE_LEAD_BATCH,
  MESSAGE_LIST_OPTIONS,
  MESSAGE_LIST_ROW_CAP,
  MESSAGE_ROWS_PER_LEAD,
  POSTGREST_PAGE_SIZE,
  SELECT_CONCURRENCY,
  SELECT_IN_BATCH,
  liveReplyKeysFor,
  rememberLiveReplyKey,
  resetLiveReplyKeysForTests,
  selectInBatches,
} from './live-store';
import type { ConversationStage } from './types';

const HERE = dirname(fileURLToPath(import.meta.url));
const NOW = 1_700_000_000_000;
const DEAL = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const ROOF = '11111111-1111-4111-8111-111111111111';

type WarnSpy = { warnings: string[]; restore: () => void };

function spyWarn(): WarnSpy {
  const original = console.warn;
  const warnings: string[] = [];
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map((arg) => String(arg)).join(' '));
  };
  return {
    warnings,
    restore: () => {
      console.warn = original;
    },
  };
}

function truncationLogs(warnings: string[], table: string): Record<string, unknown>[] {
  return warnings.flatMap((line) => {
    if (!line.includes('dealer_desk_batch_truncated') || !line.includes(table)) return [];
    return [JSON.parse(line) as Record<string, unknown>];
  });
}

test('selectInBatches pages newest messages per lead and warns only on a full cap', async () => {
  assert.equal(MESSAGE_LEAD_BATCH, 1);
  assert.equal(MESSAGE_DETAIL_OPTIONS.batchSize, 1);
  assert.equal(MESSAGE_DETAIL_OPTIONS.pageSize, POSTGREST_PAGE_SIZE);
  assert.equal(MESSAGE_DETAIL_OPTIONS.maxRowsPerBatch, MESSAGE_ROWS_PER_LEAD);
  assert.deepEqual(MESSAGE_DETAIL_OPTIONS.orderBy, [
    { column: 'sent_at', ascending: false },
    { column: 'id', ascending: false },
  ]);
  assert.equal(MESSAGE_LIST_OPTIONS.batchSize, SELECT_IN_BATCH);
  assert.equal(MESSAGE_LIST_OPTIONS.maxRowsPerBatch, MESSAGE_LIST_ROW_CAP);
  assert.equal(SELECT_CONCURRENCY, 8);

  const store = readFileSync(join(HERE, 'live-store.ts'), 'utf8');
  const messagesCall = store.slice(
    store.indexOf("selectInBatches<MessageRow>("),
    store.indexOf("selectInBatches<WarningRow>"),
  );
  assert.match(messagesCall, /shopper_dealer_messages/);
  assert.match(messagesCall, /messageDepth === 'detail' \? MESSAGE_DETAIL_OPTIONS : MESSAGE_LIST_OPTIONS/);
  assert.equal(messagesCall.includes('MESSAGE_BATCH_OPTIONS'), false);
  const global = readFileSync(join(HERE, 'global-messaging.ts'), 'utf8');
  assert.match(global, /selectInBatches<MessageRow>\([\s\S]*MESSAGE_LIST_OPTIONS/);
  assert.equal(global.includes('MESSAGE_DETAIL_OPTIONS'), false);
  assert.equal(global.includes('MESSAGE_BATCH_OPTIONS'), false);
  const leadRoute = readFileSync(join(HERE, '../../app/api/dealer/v1/leads/[leadId]/route.ts'), 'utf8');
  assert.match(leadRoute, /presentLiveConversation\(session, leadId, new Date\(\), 'detail'\)/);

  type Row = { id: string; deal_id: string; body: string };
  const leadA = Array.from({ length: 2_500 }, (_, index) => ({
    id: `a-${index}`,
    deal_id: 'lead-a',
    body: 'secret-body lead@example.com',
  }));
  const leadB: Row[] = [{ id: 'b-only', deal_id: 'lead-b', body: 'keep-me' }];
  const rowsByLead = new Map<string, Row[]>([
    ['lead-a', leadA],
    ['lead-b', leadB],
  ]);
  const calls: { batch: string[]; orders: string[]; range: [number, number] }[] = [];
  const client = {
    from(table: string) {
      assert.equal(table, 'shopper_dealer_messages');
      return {
        select() {
          return {
            in(_column: string, batch: string[]) {
              const orders: string[] = [];
              const builder = {
                order(column: string, options: { ascending: boolean }) {
                  orders.push(`${column}:${options.ascending ? 'asc' : 'desc'}`);
                  return builder;
                },
                range(from: number, to: number) {
                  calls.push({ batch: [...batch], orders: [...orders], range: [from, to] });
                  const all = rowsByLead.get(batch[0] ?? '') ?? [];
                  return Promise.resolve({ data: all.slice(from, to + 1), error: null });
                },
              };
              return builder;
            },
          };
        },
      };
    },
  };

  const spy = spyWarn();
  try {
    const rows = await selectInBatches<Row>(
      client as unknown as SupabaseClient,
      'shopper_dealer_messages',
      'id, deal_id, body',
      'deal_id',
      ['lead-a', 'lead-b', 'lead-a'],
      MESSAGE_DETAIL_OPTIONS,
    );
    const keptA = rows.filter((row) => row.deal_id === 'lead-a');
    const keptB = rows.filter((row) => row.deal_id === 'lead-b');
    assert.equal(keptA.length, MESSAGE_ROWS_PER_LEAD);
    assert.equal(keptA[0]?.id, 'a-0');
    assert.equal(keptA.at(-1)?.id, `a-${MESSAGE_ROWS_PER_LEAD - 1}`);
    assert.equal(keptA.some((row) => row.id === 'a-2499'), false);
    assert.equal(keptB.length, 1);
    assert.equal(keptB[0]?.id, 'b-only');

    const aCalls = calls.filter((call) => call.batch[0] === 'lead-a');
    const bCalls = calls.filter((call) => call.batch[0] === 'lead-b');
    assert.deepEqual(aCalls.map((call) => call.range), [[0, 999], [1_000, 1_999]]);
    assert.deepEqual(bCalls.map((call) => call.range), [[0, 999]]);
    for (const call of calls) {
      assert.deepEqual(call.orders, ['sent_at:desc', 'id:desc']);
      assert.equal(call.batch.length, 1);
    }

    const logs = truncationLogs(spy.warnings, 'shopper_dealer_messages');
    assert.equal(logs.length, 1);
    assert.deepEqual(Object.keys(logs[0] ?? {}).sort(), [
      'batchSize',
      'event',
      'pageSize',
      'rowsReturned',
      'table',
    ]);
    assert.equal(logs[0]?.batchSize, 1);
    assert.equal(logs[0]?.pageSize, POSTGREST_PAGE_SIZE);
    assert.equal(logs[0]?.rowsReturned, MESSAGE_ROWS_PER_LEAD);
    const encoded = JSON.stringify(logs[0]);
    assert.equal(encoded.includes('@'), false);
    assert.equal(encoded.includes('secret-body'), false);
    assert.equal(encoded.includes('lead-a'), false);
    assert.equal(encoded.includes('keep-me'), false);
  } finally {
    spy.restore();
  }
});

test('an unordered batch that fills the PostgREST cap logs a truncation warning', async () => {
  const rows = Array.from({ length: POSTGREST_PAGE_SIZE }, (_, index) => ({
    id: `row-${index}`,
    body: 'hidden-body shopper@example.com',
  }));
  const client = {
    from() {
      return {
        select() {
          return {
            in(_column: string, batch: string[]) {
              assert.equal(batch.length, 2);
              return Promise.resolve({ data: rows, error: null });
            },
          };
        },
      };
    },
  };
  const spy = spyWarn();
  try {
    const loaded = await selectInBatches<{ id: string }>(
      client as unknown as SupabaseClient,
      'desk_scale_probe',
      'id',
      'id',
      ['id-1', 'id-2'],
    );
    assert.equal(loaded.length, POSTGREST_PAGE_SIZE);
    const logs = truncationLogs(spy.warnings, 'desk_scale_probe');
    assert.equal(logs.length, 1);
    assert.equal(logs[0]?.batchSize, 2);
    assert.equal(logs[0]?.rowsReturned, POSTGREST_PAGE_SIZE);
    assert.equal(JSON.stringify(logs[0]).includes('shopper@'), false);
    assert.equal(JSON.stringify(logs[0]).includes('hidden-body'), false);
  } finally {
    spy.restore();
  }
});

test('selectInBatches keeps at most 8 queries in flight', async () => {
  let started = 0;
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const client = {
    from() {
      return {
        select() {
          return {
            in() {
              started += 1;
              return gate.then(() => ({ data: [], error: null }));
            },
          };
        },
      };
    },
  };
  const ids = Array.from({ length: SELECT_CONCURRENCY + 1 }, (_, index) => `id-${index}`);
  const pending = selectInBatches(
    client as unknown as SupabaseClient,
    'shopper_deals',
    'id',
    'id',
    ids,
    { batchSize: 1 },
  );
  assert.equal(started, SELECT_CONCURRENCY);
  release();
  const rows = await pending;
  assert.equal(started, ids.length);
  assert.equal(rows.length, 0);
});

test('list message chunks stay on one newest-first page and log a full cap', async () => {
  const rows = Array.from({ length: MESSAGE_LIST_ROW_CAP }, (_, index) => ({
    id: `m-${index}`,
    deal_id: 'lead-a',
    body: 'preview-body shopper@example.com',
  }));
  const calls: { batch: string[]; range: [number, number] }[] = [];
  const client = {
    from() {
      return {
        select() {
          return {
            in(_column: string, batch: string[]) {
              const builder = {
                order() {
                  return builder;
                },
                range(from: number, to: number) {
                  calls.push({ batch: [...batch], range: [from, to] });
                  return Promise.resolve({
                    data: batch[0] === 'lead-0' ? rows.slice(from, to + 1) : [{ id: 'one', deal_id: batch[0], body: 'last' }],
                    error: null,
                  });
                },
              };
              return builder;
            },
          };
        },
      };
    },
  };
  const ids = Array.from({ length: SELECT_IN_BATCH + 1 }, (_, index) => `lead-${index}`);
  const spy = spyWarn();
  try {
    const loaded = await selectInBatches(
      client as unknown as SupabaseClient,
      'shopper_dealer_messages',
      'id, deal_id, body',
      'deal_id',
      ids,
      MESSAGE_LIST_OPTIONS,
    );
    assert.equal(calls.length, 2);
    assert.equal(calls[0]?.batch.length, SELECT_IN_BATCH);
    assert.equal(calls[1]?.batch.length, 1);
    assert.deepEqual(calls[0]?.range, [0, POSTGREST_PAGE_SIZE - 1]);
    assert.equal(loaded.length, MESSAGE_LIST_ROW_CAP + 1);
    const logs = truncationLogs(spy.warnings, 'shopper_dealer_messages');
    assert.equal(logs.length, 1);
    assert.equal(logs[0]?.batchSize, SELECT_IN_BATCH);
    assert.equal(logs[0]?.rowsReturned, MESSAGE_LIST_ROW_CAP);
    const encoded = JSON.stringify(logs[0]);
    assert.equal(encoded.includes('@'), false);
    assert.equal(encoded.includes('preview-body'), false);
    assert.equal(encoded.includes('lead-0'), false);
  } finally {
    spy.restore();
  }
});

test('liveReplyKeys expire on read and write and evict the oldest past the cap', () => {
  resetLiveReplyKeysForTests();
  try {
    assert.equal(LIVE_REPLY_KEY_MAX, 5_000);
    assert.equal(LIVE_REPLY_KEY_TTL_MS, 24 * 60 * 60 * 1000);

    rememberLiveReplyKey('conv-1', 'key-1', NOW);
    rememberLiveReplyKey('conv-1', '   ', NOW);
    const fresh = liveReplyKeysFor('conv-1', NOW + LIVE_REPLY_KEY_TTL_MS - 1);
    assert.equal(fresh.has('key-1'), true);
    assert.equal(fresh.has(''), false);
    assert.equal(isDuplicateDealerReply(
      [{ author: 'salesperson', body: 'A different sentence.' }],
      'Not the stored body.',
      'key-1',
      fresh,
    ), true);

    const expired = liveReplyKeysFor('conv-1', NOW + LIVE_REPLY_KEY_TTL_MS);
    assert.equal(expired.has('key-1'), false);
    assert.equal(isDuplicateDealerReply(
      [{ author: 'salesperson', body: 'Yes, it is here.' }],
      'Yes, it is here.',
      'key-1',
      expired,
    ), true);
    assert.equal(isDuplicateDealerReply(
      [{ author: 'salesperson', body: 'Yes, it is here.' }],
      'A later different reply.',
      'key-1',
      expired,
    ), false);

    rememberLiveReplyKey('conv-2', 'stale', NOW);
    rememberLiveReplyKey('conv-2', 'fresh', NOW + LIVE_REPLY_KEY_TTL_MS);
    const afterWrite = liveReplyKeysFor('conv-2', NOW + LIVE_REPLY_KEY_TTL_MS);
    assert.equal(afterWrite.has('stale'), false);
    assert.equal(afterWrite.has('fresh'), true);

    resetLiveReplyKeysForTests();
    for (let index = 0; index < LIVE_REPLY_KEY_MAX; index += 1) {
      rememberLiveReplyKey('conv-cap', `k-${index}`, NOW);
    }
    rememberLiveReplyKey('conv-cap', 'k-0', NOW);
    rememberLiveReplyKey('conv-cap', 'k-extra', NOW);
    const capped = liveReplyKeysFor('conv-cap', NOW);
    assert.equal(capped.size, LIVE_REPLY_KEY_MAX);
    assert.equal(capped.has('k-0'), true);
    assert.equal(capped.has('k-1'), false);
    assert.equal(capped.has('k-extra'), true);
    assert.equal(capped.has(`k-${LIVE_REPLY_KEY_MAX - 1}`), true);

    const maxKey = 'k'.repeat(LIVE_REPLY_KEY_MAX_LENGTH);
    const oversized = 'k'.repeat(LIVE_REPLY_KEY_MAX_LENGTH + 1);
    assert.equal(boundedLiveReplyKey(maxKey), maxKey);
    assert.equal(boundedLiveReplyKey(`  ${maxKey}  `), maxKey);
    assert.equal(boundedLiveReplyKey(oversized), null);
    assert.equal(boundedLiveReplyKey('   '), null);
    rememberLiveReplyKey('conv-len', maxKey, NOW);
    rememberLiveReplyKey('conv-len', oversized, NOW);
    const bounded = liveReplyKeysFor('conv-len', NOW);
    assert.equal(bounded.has(maxKey), true);
    assert.equal(bounded.has(oversized), false);
    assert.equal([...bounded].every((key) => key.length <= LIVE_REPLY_KEY_MAX_LENGTH), true);
  } finally {
    resetLiveReplyKeysForTests();
  }
});

function soldClient(state: {
  soldAt: string | null;
  tables: string[];
  updateError?: { message: string; code?: string } | null;
}) {
  return {
    from(table: string) {
      state.tables.push(table);
      if (table !== 'shopper_dealer_conversations') {
        throw new Error(`mark-sold must not write ${table}`);
      }
      return {
        update(patch: { dealer_marked_sold_at?: string }) {
          return {
            eq(column: string, value: string) {
              assert.equal(column, 'deal_id');
              assert.equal(value, DEAL);
              return {
                is(filter: string, expected: null) {
                  assert.equal(filter, 'dealer_marked_sold_at');
                  assert.equal(expected, null);
                  return {
                    select: async (columns: string) => {
                      assert.equal(columns, 'deal_id');
                      if (state.updateError) return { data: null, error: state.updateError };
                      if (state.soldAt) return { data: [], error: null };
                      state.soldAt = patch.dealer_marked_sold_at ?? null;
                      return { data: [{ deal_id: DEAL }], error: null };
                    },
                  };
                },
              };
            },
          };
        },
      };
    },
  };
}

function openDeal(stage: ConversationStage = 'in_conversation') {
  return { id: DEAL, stage, rooftopId: ROOF };
}

test('markLiveSold claims sold once and treats 23505 as an idempotent success', async () => {
  const store = readFileSync(join(HERE, 'live-store.ts'), 'utf8');
  const sold = store.slice(store.indexOf('export async function commitLiveSold'), store.indexOf('export function parseInboxFilter'));
  assert.match(sold, /commitLiveSold\(/);
  assert.match(sold, /ownerGmOnRooftop\(session, conversation\.rooftopId\)/);
  assert.match(sold, /!isOpenStage\(conversation\.stage\) && conversation\.stage !== 'car_sold'/);
  assert.equal(sold.includes('ensureSoldCloseFee'), false);
  assert.equal(sold.includes('dealer_close_fees'), false);
  assert.equal(sold.includes("conversation.stage !== 'sold'"), false);
  assert.match(store, /\.is\('dealer_marked_sold_at', null\)/);
  assert.match(store, /error\.code === '23505'/);

  const originalError = console.error;
  console.error = () => undefined;
  try {
    const firstState = { soldAt: null as string | null, tables: [] as string[] };
    const firstClient = soldClient(firstState);
    const at = new Date('2026-10-28T18:00:00.000Z');
    const later = new Date('2026-10-28T18:05:00.000Z');
    const claimed = await commitLiveSold(firstClient as unknown as SupabaseClient, openDeal(), at);
    const retried = await commitLiveSold(
      firstClient as unknown as SupabaseClient,
      openDeal('car_sold'),
      later,
    );
    assert.deepEqual(claimed, { ok: true, data: undefined });
    assert.deepEqual(retried, { ok: true, data: undefined });
    assert.equal(firstState.soldAt, at.toISOString());
    assert.deepEqual(firstState.tables, ['shopper_dealer_conversations', 'shopper_dealer_conversations']);

    const already = { soldAt: at.toISOString(), tables: [] as string[] };
    const alreadyResult = await commitLiveSold(
      soldClient(already) as unknown as SupabaseClient,
      openDeal('car_sold'),
      later,
    );
    assert.equal(alreadyResult.ok, true);
    assert.equal(already.soldAt, at.toISOString());
    assert.deepEqual(already.tables, ['shopper_dealer_conversations']);

    const uniqueUpdate = {
      soldAt: null as string | null,
      tables: [] as string[],
      updateError: { code: '23505', message: 'duplicate key value violates unique constraint' },
    };
    const uniqueResult = await commitLiveSold(
      soldClient(uniqueUpdate) as unknown as SupabaseClient,
      openDeal(),
      at,
    );
    assert.equal(uniqueResult.ok, true);
    assert.equal(uniqueUpdate.soldAt, null);
    assert.deepEqual(uniqueUpdate.tables, ['shopper_dealer_conversations']);

    for (const stage of ['closed', 'no_reply'] as const) {
      const calls: string[] = [];
      const rejected = await commitLiveSold({
        from(table: string) {
          calls.push(table);
          throw new Error(`${stage} path touched ${table}`);
        },
      } as unknown as SupabaseClient, openDeal(stage), at);
      assert.deepEqual(rejected, { ok: false, error: 'conversation_closed' });
      assert.deepEqual(calls, []);
    }

    const future = await commitLiveSold({
      from(table: string) {
        throw new Error(`future stage touched ${table}`);
      },
    } as unknown as SupabaseClient, openDeal('future_hold' as ConversationStage), at);
    assert.deepEqual(future, { ok: false, error: 'conversation_closed' });

    const openNumbers = { soldAt: null as string | null, tables: [] as string[] };
    const numbers = await commitLiveSold(
      soldClient(openNumbers) as unknown as SupabaseClient,
      openDeal('numbers_shared'),
      at,
    );
    assert.equal(numbers.ok, true);
    assert.equal(openNumbers.soldAt, at.toISOString());

    const brokenUpdate = {
      soldAt: null as string | null,
      tables: [] as string[],
      updateError: { code: '08006', message: 'connection refused' },
    };
    await assert.rejects(
      () => commitLiveSold(soldClient(brokenUpdate) as unknown as SupabaseClient, openDeal(), at),
      (error: unknown) => error instanceof DealerDeskQueryError
        && error.message === 'Could not mark the conversation sold.',
    );
    assert.deepEqual(brokenUpdate.tables, ['shopper_dealer_conversations']);
  } finally {
    console.error = originalError;
  }
});

test('message and numbers writes pass fresh: true like billing and sold', () => {
  const files = [
    '../../app/api/dealer/v1/leads/[leadId]/messages/route.ts',
    '../../app/api/dealer/v1/leads/[leadId]/numbers/route.ts',
    '../../app/api/dealer/v1/leads/[leadId]/sold/route.ts',
    '../../app/api/dealer/v1/billing/route.ts',
  ];
  for (const file of files) {
    const source = readFileSync(join(HERE, file), 'utf8');
    assert.match(source, /withDealerApi\(/, file);
    assert.match(source, /\{\s*fresh:\s*true\s*\}/, file);
    const call = source.slice(source.lastIndexOf('withDealerApi('));
    assert.match(call, /\{\s*fresh:\s*true\s*\}/, file);
  }
});
