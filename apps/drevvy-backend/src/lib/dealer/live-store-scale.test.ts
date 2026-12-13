import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import type { SupabaseClient } from '@supabase/supabase-js';

import { isDuplicateDealerReply } from './reply-guard';
import {
  commitLiveSold,
  DealerDeskQueryError,
  LIVE_REPLY_KEY_MAX,
  LIVE_REPLY_KEY_TTL_MS,
  MESSAGE_BATCH_OPTIONS,
  MESSAGE_LEAD_BATCH,
  MESSAGE_ROWS_PER_LEAD,
  POSTGREST_PAGE_SIZE,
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
  assert.equal(MESSAGE_BATCH_OPTIONS.batchSize, 1);
  assert.equal(MESSAGE_BATCH_OPTIONS.pageSize, POSTGREST_PAGE_SIZE);
  assert.equal(MESSAGE_BATCH_OPTIONS.maxRowsPerBatch, MESSAGE_ROWS_PER_LEAD);
  assert.deepEqual(MESSAGE_BATCH_OPTIONS.orderBy, [
    { column: 'sent_at', ascending: false },
    { column: 'id', ascending: false },
  ]);

  const store = readFileSync(join(HERE, 'live-store.ts'), 'utf8');
  const messagesCall = store.slice(
    store.indexOf("selectInBatches<MessageRow>("),
    store.indexOf("selectInBatches<WarningRow>"),
  );
  assert.match(messagesCall, /shopper_dealer_messages/);
  assert.match(messagesCall, /MESSAGE_BATCH_OPTIONS/);
  const global = readFileSync(join(HERE, 'global-messaging.ts'), 'utf8');
  assert.match(global, /selectInBatches<MessageRow>\([\s\S]*MESSAGE_BATCH_OPTIONS/);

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
      MESSAGE_BATCH_OPTIONS,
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
  } finally {
    resetLiveReplyKeysForTests();
  }
});

type FeeRow = {
  deal_id: string;
  rooftop_id: string | null;
  amount_cents: number;
  reason: string;
  status: string;
  created_at: string;
};

function soldClient(state: {
  soldAt: string | null;
  fees: Set<string>;
  inserts: FeeRow[];
  updateError?: { message: string; code?: string } | null;
  insertError?: { message: string; code?: string } | null;
  matchMethod?: string | null;
}) {
  return {
    from(table: string) {
      if (table === 'shopper_dealer_conversations') {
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
          select(columns: string) {
            assert.equal(columns, 'match_method');
            return {
              eq(column: string, value: string) {
                assert.equal(column, 'deal_id');
                assert.equal(value, DEAL);
                return {
                  maybeSingle: async () => ({
                    data: { match_method: state.matchMethod ?? 'vdp' },
                    error: null,
                  }),
                };
              },
            };
          },
        };
      }
      if (table === 'dealer_close_fees') {
        return {
          insert: async (row: FeeRow) => {
            state.inserts.push(row);
            if (state.insertError) return { error: state.insertError };
            if (state.fees.has(row.deal_id)) {
              return { error: { code: '23505', message: 'duplicate key value violates unique constraint' } };
            }
            state.fees.add(row.deal_id);
            return { error: null };
          },
        };
      }
      throw new Error(`unexpected table ${table}`);
    },
  };
}

function openDeal(stage: ConversationStage = 'in_conversation') {
  return { id: DEAL, stage, rooftopId: ROOF };
}

test('markLiveSold claims sold once and treats 23505 as an idempotent success', async () => {
  const store = readFileSync(join(HERE, 'live-store.ts'), 'utf8');
  const sold = store.slice(store.indexOf('export async function markLiveSold'), store.indexOf('export function parseInboxFilter'));
  assert.match(sold, /commitLiveSold\(/);
  assert.match(store, /\.is\('dealer_marked_sold_at', null\)/);
  assert.match(store, /error\.code === '23505'/);

  const originalError = console.error;
  console.error = () => undefined;
  try {
    const firstState = { soldAt: null as string | null, fees: new Set<string>(), inserts: [] as FeeRow[] };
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
    assert.equal(firstState.fees.size, 1);
    assert.equal(firstState.inserts.length, 2);
    assert.equal(firstState.inserts[0]?.amount_cents, 30_000);
    assert.equal(firstState.inserts[0]?.reason, 'shopper_confirmed_purchase');
    assert.equal(firstState.inserts[0]?.status, 'due');
    assert.equal(firstState.inserts[0]?.rooftop_id, ROOF);
    assert.equal('email' in (firstState.inserts[0] ?? {}), false);

    const duplicate = {
      soldAt: null as string | null,
      fees: new Set<string>([DEAL]),
      inserts: [] as FeeRow[],
    };
    const duplicateResult = await commitLiveSold(
      soldClient(duplicate) as unknown as SupabaseClient,
      openDeal(),
      at,
    );
    assert.equal(duplicateResult.ok, true);
    assert.equal(duplicate.fees.size, 1);
    assert.equal(duplicate.inserts.length, 1);

    const uniqueUpdate = {
      soldAt: null as string | null,
      fees: new Set<string>(),
      inserts: [] as FeeRow[],
      updateError: { code: '23505', message: 'duplicate key value violates unique constraint "dealer_close_fees_pkey"' },
    };
    const uniqueResult = await commitLiveSold(
      soldClient(uniqueUpdate) as unknown as SupabaseClient,
      openDeal(),
      at,
    );
    assert.equal(uniqueResult.ok, true);
    assert.equal(uniqueUpdate.soldAt, null);
    assert.equal(uniqueUpdate.fees.size, 1);

    const qa = {
      soldAt: null as string | null,
      fees: new Set<string>(),
      inserts: [] as FeeRow[],
      matchMethod: 'qa_allowlist',
    };
    const qaResult = await commitLiveSold(soldClient(qa) as unknown as SupabaseClient, openDeal(), at);
    assert.equal(qaResult.ok, true);
    assert.equal(qa.soldAt, at.toISOString());
    assert.equal(qa.inserts.length, 0);

    const closedCalls: string[] = [];
    const closed = await commitLiveSold({
      from(table: string) {
        closedCalls.push(table);
        throw new Error(`closed path touched ${table}`);
      },
    } as unknown as SupabaseClient, openDeal('closed'), at);
    assert.deepEqual(closed, { ok: false, error: 'conversation_closed' });
    assert.deepEqual(closedCalls, []);
    const noReply = await commitLiveSold({
      from() {
        throw new Error('no-reply path should not write');
      },
    } as unknown as SupabaseClient, openDeal('no_reply'), at);
    assert.deepEqual(noReply, { ok: false, error: 'conversation_closed' });

    const brokenUpdate = {
      soldAt: null as string | null,
      fees: new Set<string>(),
      inserts: [] as FeeRow[],
      updateError: { code: '08006', message: 'connection refused' },
    };
    await assert.rejects(
      () => commitLiveSold(soldClient(brokenUpdate) as unknown as SupabaseClient, openDeal(), at),
      (error: unknown) => error instanceof DealerDeskQueryError
        && error.message === 'Could not mark the conversation sold.',
    );
    assert.equal(brokenUpdate.inserts.length, 0);
    assert.equal(brokenUpdate.fees.size, 0);

    const brokenFee = {
      soldAt: null as string | null,
      fees: new Set<string>(),
      inserts: [] as FeeRow[],
      insertError: { code: '42501', message: 'permission denied for dealer_close_fees' },
    };
    await assert.rejects(
      () => commitLiveSold(soldClient(brokenFee) as unknown as SupabaseClient, openDeal(), at),
      (error: unknown) => error instanceof DealerDeskQueryError
        && error.message === 'Could not record the close fee.',
    );
    assert.equal(brokenFee.soldAt, at.toISOString());
    assert.equal(brokenFee.fees.size, 0);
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
