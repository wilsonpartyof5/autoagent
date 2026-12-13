import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import type { SupabaseClient } from '@supabase/supabase-js';
import { NextRequest } from 'next/server';

import { ConsumerAuthError } from '@/lib/consumer/auth';

import {
  KEY_HISTORY_COLUMNS,
  canonicalCreditTimestamp,
  handleGetKeyHistory,
  isBeyondKeysetCursor,
  keysetOrFilter,
  parseKeyHistoryCursor,
  toKeyHistoryItem,
  type KeyHistoryCursor,
  type KeyHistoryItem,
} from './key-history';

const HERE = dirname(fileURLToPath(import.meta.url));
const USER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const DEAL = '33333333-3333-4333-8333-333333333333';
const VDP = '44444444-4444-4444-8444-444444444444';

type HistoryRow = Record<string, unknown>;

type HistoryQuery = {
  table: string;
  columns: string;
  eq: Array<{ column: string; value: string }>;
  or: string[];
  orders: Array<{ column: string; ascending: boolean }>;
  limit: number | null;
};

function eventId(n: number): string {
  return `aaaaaaaa-aaaa-4aaa-8aaa-${n.toString(16).padStart(12, '0')}`;
}

function atMinute(minute: number): string {
  return `2024-05-03T12:${String(minute).padStart(2, '0')}:00.000000Z`;
}

function eventRow(overrides: HistoryRow): HistoryRow {
  return {
    id: eventId(1),
    user_id: USER,
    event_type: 'use',
    amount: 1,
    deal_id: null,
    listing_id: null,
    spend_kind: null,
    refund_reason: null,
    idempotency_key: 'use:legacy',
    created_at: atMinute(1),
    pack_price_cents: 4242,
    clawback_shortfall: 7,
    key_kind: 'market_intel',
    vdp_match_id: VDP,
    webhook_payload: { secret: 'whsec_do_not_leak' },
    ...overrides,
  };
}

function cursorToken(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

function authed(userId = USER) {
  return async () => ({ userId });
}

function memoryHistory(rows: HistoryRow[]) {
  const queries: HistoryQuery[] = [];
  const client = {
    from(table: string) {
      const state: HistoryQuery = {
        table,
        columns: '',
        eq: [],
        or: [],
        orders: [],
        limit: null,
      };
      const builder = {
        select(columns: string) {
          state.columns = columns;
          return builder;
        },
        eq(column: string, value: string) {
          state.eq.push({ column, value });
          return builder;
        },
        or(filter: string) {
          state.or.push(filter);
          return builder;
        },
        order(column: string, options: { ascending: boolean }) {
          state.orders.push({ column, ascending: options.ascending });
          return builder;
        },
        limit(count: number) {
          state.limit = count;
          return builder;
        },
        then(
          onfulfilled?: (value: { data: HistoryRow[]; error: null }) => unknown,
          onrejected?: (reason: unknown) => unknown,
        ) {
          queries.push(structuredClone(state));
          const data = applyHistoryQuery(rows, state);
          return Promise.resolve({ data, error: null }).then(onfulfilled, onrejected);
        },
      };
      return builder;
    },
  };
  return { client: client as unknown as SupabaseClient, queries };
}

function applyHistoryQuery(rows: HistoryRow[], state: HistoryQuery): HistoryRow[] {
  let matched = rows.filter(row => state.eq.every(filter => row[filter.column] === filter.value));
  for (const filter of state.or) {
    const cursor = cursorFromOrFilter(filter);
    matched = matched.filter(row => isBeyondKeysetCursor({
      createdAt: String(row.created_at),
      id: String(row.id),
    }, cursor));
  }
  matched = [...matched].sort((left, right) => compareRows(left, right, state.orders));
  if (state.limit != null) matched = matched.slice(0, state.limit);
  return matched;
}

function cursorFromOrFilter(filter: string): KeyHistoryCursor {
  const match = /^created_at\.lt\."([^"]+)",and\(created_at\.eq\."([^"]+)",id\.lt\.([0-9a-f-]{36})\)$/.exec(filter);
  assert.ok(match, filter);
  assert.equal(match[1], match[2]);
  return { createdAt: match[1]!, id: match[3]! };
}

function compareRows(left: HistoryRow, right: HistoryRow, orders: HistoryQuery['orders']): number {
  for (const order of orders) {
    const av = sortValue(order.column, left[order.column]);
    const bv = sortValue(order.column, right[order.column]);
    let cmp = av < bv ? -1 : av > bv ? 1 : 0;
    if (!order.ascending) cmp = -cmp;
    if (cmp !== 0) return cmp;
  }
  return 0;
}

function sortValue(column: string, value: unknown): string {
  if (column === 'created_at') {
    const canonical = canonicalCreditTimestamp(String(value));
    assert.ok(canonical, `bad timestamp ${String(value)}`);
    return canonical;
  }
  if (column === 'id') return String(value).toLowerCase();
  return String(value);
}

function historyUrl(query = ''): string {
  return `https://shop.example/api/consumer/keys/history${query}`;
}

async function getHistory(
  query: string,
  rows: HistoryRow[],
  userId = USER,
) {
  const store = memoryHistory(rows);
  const response = await handleGetKeyHistory(new Request(historyUrl(query)), {
    requireAuth: authed(userId),
    supabase: () => store.client,
  });
  return { response, queries: store.queries };
}

function assertPrivate(response: Response) {
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
}

test('canonical timestamps keep keyset order across offsets', () => {
  assert.equal(
    canonicalCreditTimestamp('2024-06-01T05:30:00+05:30'),
    '2024-06-01T00:00:00.000000Z',
  );
  assert.equal(
    canonicalCreditTimestamp('2024-01-01T00:00:00.123456+00:00'),
    '2024-01-01T00:00:00.123456Z',
  );
  assert.equal(
    canonicalCreditTimestamp('2024-01-01T00:00:00.5Z'),
    '2024-01-01T00:00:00.500000Z',
  );
  assert.equal(canonicalCreditTimestamp('2024-02-29T00:00:00Z'), '2024-02-29T00:00:00.000000Z');
  assert.equal(canonicalCreditTimestamp('2023-02-29T00:00:00Z'), null);
  assert.equal(canonicalCreditTimestamp('2024-13-01T00:00:00Z'), null);
  assert.equal(
    isBeyondKeysetCursor(
      { createdAt: '2024-05-03T12:00:00+00:00', id: eventId(1) },
      { createdAt: '2024-05-03T12:00:00.000000Z', id: eventId(2) },
    ),
    true,
  );
  assert.equal(
    isBeyondKeysetCursor(
      { createdAt: '2024-05-03T12:00:00.000000Z', id: eventId(2) },
      { createdAt: '2024-05-03T12:00:00.000000Z', id: eventId(2) },
    ),
    false,
  );
});

test('GET /api/consumer/keys/history rejects a missing session', async () => {
  const { GET } = await import('@/app/api/consumer/keys/history/route');
  const response = await GET(new NextRequest(historyUrl('?limit=nope&userId=' + OTHER)));
  assert.equal(response.status, 401);
  assertPrivate(response);
  const body = await response.json() as { error?: { code?: string } };
  assert.equal(body.error?.code, 'unauthorized');

  const denied = await handleGetKeyHistory(
    new Request(historyUrl('?limit=0&userId=' + OTHER)),
    {
      requireAuth: async () => {
        throw new ConsumerAuthError('Sign in is required.', 401, 'unauthorized');
      },
      supabase: () => {
        throw new Error('unauthenticated history must not query');
      },
    },
  );
  assert.equal(denied.status, 401);
  assertPrivate(denied);
  const deniedBody = await denied.json() as { success?: boolean; error?: { code?: string } };
  assert.equal(deniedBody.success, false);
  assert.equal(deniedBody.error?.code, 'unauthorized');
});

test('empty key history is an empty page', async () => {
  const { response, queries } = await getHistory('', []);
  assert.equal(response.status, 200);
  assertPrivate(response);
  assert.deepEqual(await response.json(), {
    items: [],
    nextCursor: null,
    hasMore: false,
  });
  assert.equal(queries.length, 1);
  assert.equal(queries[0]?.table, 'shopper_credit_events');
  assert.equal(queries[0]?.columns, KEY_HISTORY_COLUMNS);
  assert.equal(queries[0]?.columns.includes('pack_price'), false);
  assert.equal(queries[0]?.columns.includes('clawback'), false);
  assert.equal(queries[0]?.columns.includes('key_kind'), false);
  assert.equal(queries[0]?.columns.includes('vdp_match'), false);
  assert.deepEqual(queries[0]?.eq, [{ column: 'user_id', value: USER }]);
  assert.deepEqual(queries[0]?.or, []);
  assert.deepEqual(queries[0]?.orders, [
    { column: 'created_at', ascending: false },
    { column: 'id', ascending: false },
  ]);
  assert.equal(queries[0]?.limit, 26);

  const one = await getHistory('?limit=1', []);
  assert.equal(one.response.status, 200);
  assert.equal(one.queries[0]?.limit, 2);
  const fifty = await getHistory('?limit=50', []);
  assert.equal(fifty.response.status, 200);
  assert.equal(fifty.queries[0]?.limit, 51);
});

test('history maps ledger columns and hides other shoppers', async () => {
  const rows = [
    eventRow({
      id: eventId(10),
      created_at: atMinute(10),
      event_type: 'refund',
      amount: 10,
      idempotency_key: 'purchase_reversal:txn_10',
    }),
    eventRow({
      id: eventId(9),
      created_at: atMinute(9),
      event_type: 'refund',
      amount: 1,
      deal_id: DEAL,
      refund_reason: 'sold',
      idempotency_key: `refund:${DEAL}`,
    }),
    eventRow({
      id: eventId(8),
      created_at: atMinute(8),
      event_type: 'use',
      amount: 1,
      spend_kind: 'market_save',
      listing_id: 'mc-listing-1',
      idempotency_key: 'use:market_save:mc-listing-1',
    }),
    eventRow({
      id: eventId(7),
      created_at: atMinute(7),
      event_type: 'use',
      amount: 1,
      spend_kind: 'dealer_conversation',
      deal_id: DEAL,
      listing_id: 'mc-other',
      idempotency_key: `use:dealer_conversation:${DEAL}`,
    }),
    eventRow({
      id: eventId(6),
      created_at: '2024-05-03T12:06:00+00:00',
      event_type: 'use',
      amount: 1,
      deal_id: DEAL.toUpperCase(),
      idempotency_key: `use:${DEAL}`,
    }),
    eventRow({
      id: eventId(5),
      created_at: atMinute(5),
      event_type: 'use',
      amount: 1,
      spend_kind: 'not_a_kind',
      refund_reason: 'hacked',
      idempotency_key: 'use:legacy-kind',
    }),
    eventRow({
      id: eventId(4),
      created_at: atMinute(4),
      event_type: 'starter_grant',
      amount: 3,
      idempotency_key: 'starter_grant',
    }),
    eventRow({
      id: eventId(3),
      created_at: atMinute(3),
      event_type: 'purchase',
      amount: 5,
      idempotency_key: 'purchase:txn_5',
    }),
    eventRow({
      id: eventId(2),
      created_at: atMinute(2),
      event_type: 'refund',
      amount: 1,
      deal_id: DEAL,
      idempotency_key: `refund:${DEAL}`,
    }),
    eventRow({
      id: eventId(99),
      user_id: OTHER,
      created_at: atMinute(59),
      event_type: 'purchase',
      amount: 25,
      idempotency_key: 'purchase:other-shopper',
    }),
  ];

  const { response, queries } = await getHistory(`?limit=50&userId=${OTHER}`, rows);
  assert.equal(response.status, 200);
  assertPrivate(response);
  const body = await response.json() as {
    items: KeyHistoryItem[];
    nextCursor: string | null;
    hasMore: boolean;
  };
  assert.deepEqual(body, {
    items: [
      item(eventId(10), 'refund', -10, 'purchase_reversal', 'txn_10', atMinute(10)),
      item(eventId(9), 'refund', 1, 'sold', DEAL, atMinute(9)),
      item(eventId(8), 'use', -1, 'market_save', 'mc-listing-1', atMinute(8)),
      item(eventId(7), 'use', -1, 'dealer_conversation', DEAL, atMinute(7)),
      item(eventId(6), 'use', -1, 'use', DEAL, atMinute(6)),
      item(eventId(5), 'use', -1, 'use', null, atMinute(5)),
      item(eventId(4), 'starter_grant', 3, 'starter_grant', null, atMinute(4)),
      item(eventId(3), 'purchase', 5, 'purchase', 'txn_5', atMinute(3)),
      item(eventId(2), 'refund', 1, 'refund', DEAL, atMinute(2)),
    ],
    nextCursor: null,
    hasMore: false,
  });
  assert.deepEqual(queries[0]?.eq, [{ column: 'user_id', value: USER }]);
  assert.equal(queries[0]?.limit, 51);
  const encoded = JSON.stringify(body);
  assert.equal(encoded.includes(OTHER), false);
  assert.equal(encoded.includes(VDP), false);
  assert.equal(encoded.includes('4242'), false);
  assert.equal(encoded.includes('hacked'), false);
  assert.equal(encoded.includes('not_a_kind'), false);
  assert.equal(encoded.includes('whsec_do_not_leak'), false);
  assert.equal(encoded.includes('purchase_reversal:txn_10'), false);
  assert.equal(encoded.includes('webhook_payload'), false);
  assert.equal(encoded.includes('idempotency_key'), false);
  assert.equal(encoded.includes(USER), false);
  for (const historyItem of body.items) {
    assert.equal(historyItem.balanceAfter, null);
    assert.deepEqual(Object.keys(historyItem), [
      'id',
      'type',
      'delta',
      'balanceAfter',
      'reason',
      'referenceId',
      'createdAt',
    ]);
  }
});

test('keyset pages do not skip or repeat rows, including timestamp ties', async () => {
  const tied = atMinute(20);
  const rows = [
    eventRow({ id: eventId(3), created_at: tied, event_type: 'use', amount: 1, idempotency_key: 'use:3' }),
    eventRow({ id: eventId(1), created_at: tied, event_type: 'purchase', amount: 5, idempotency_key: 'purchase:txn_tie' }),
    eventRow({ id: eventId(2), created_at: tied, event_type: 'starter_grant', amount: 3, idempotency_key: 'starter_grant' }),
    eventRow({ id: eventId(4), created_at: atMinute(10), event_type: 'use', amount: 1, listing_id: 'mc-old', spend_kind: 'market_save', idempotency_key: 'use:market_save:mc-old' }),
    eventRow({ id: eventId(8), user_id: OTHER, created_at: atMinute(30), event_type: 'purchase', amount: 25, idempotency_key: 'purchase:other' }),
  ];

  const seen: string[] = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    const query = cursor ? `?limit=2&cursor=${encodeURIComponent(cursor)}&userId=${OTHER}` : '?limit=2&userId=' + OTHER;
    const { response, queries } = await getHistory(query, rows);
    assert.equal(response.status, 200);
    assertPrivate(response);
    const body = await response.json() as {
      items: KeyHistoryItem[];
      nextCursor: string | null;
      hasMore: boolean;
    };
    assert.deepEqual(queries[0]?.eq, [{ column: 'user_id', value: USER }]);
    assert.equal(queries[0]?.limit, 3);
    if (cursor) {
      assert.deepEqual(queries[0]?.or, [keysetOrFilter(parseKeyHistoryCursor(cursor)!)]);
    } else {
      assert.deepEqual(queries[0]?.or, []);
    }
    if (body.hasMore) {
      assert.equal(body.items.length, 2);
      assert.deepEqual(parseKeyHistoryCursor(body.nextCursor), {
        createdAt: body.items[1]?.createdAt,
        id: body.items[1]?.id,
      });
    } else {
      assert.equal(body.nextCursor, null);
    }
    for (const historyItem of body.items) seen.push(historyItem.id);
    cursor = body.nextCursor;
    pages += 1;
    assert.ok(pages < 5);
    if (!body.hasMore) {
      assert.equal(body.nextCursor, null);
      cursor = null;
    }
  } while (cursor);

  assert.deepEqual(seen, [eventId(3), eventId(2), eventId(1), eventId(4)]);
  assert.equal(pages, 2);
});

test('default limit is 25 and the next page continues after the cursor', async () => {
  const rows = Array.from({ length: 30 }, (_, index) => eventRow({
    id: eventId(index + 1),
    created_at: `2024-04-01T00:00:${String(index).padStart(2, '0')}.000000Z`,
    event_type: 'purchase',
    amount: 1,
    idempotency_key: `purchase:txn_${index}`,
  }));
  const first = await getHistory('', rows);
  assert.equal(first.response.status, 200);
  assertPrivate(first.response);
  const firstBody = await first.response.json() as {
    items: KeyHistoryItem[];
    nextCursor: string | null;
    hasMore: boolean;
  };
  assert.equal(firstBody.items.length, 25);
  assert.equal(firstBody.hasMore, true);
  assert.equal(first.queries[0]?.limit, 26);
  assert.deepEqual(firstBody.items.map(historyItem => historyItem.id),
    Array.from({ length: 25 }, (_, index) => eventId(30 - index)));

  const second = await getHistory(`?cursor=${encodeURIComponent(firstBody.nextCursor!)}`, rows);
  const secondBody = await second.response.json() as {
    items: KeyHistoryItem[];
    nextCursor: string | null;
    hasMore: boolean;
  };
  assert.equal(second.response.status, 200);
  assertPrivate(second.response);
  assert.equal(secondBody.hasMore, false);
  assert.equal(secondBody.nextCursor, null);
  assert.deepEqual(secondBody.items.map(historyItem => historyItem.id),
    [eventId(5), eventId(4), eventId(3), eventId(2), eventId(1)]);
  const overlap = firstBody.items.filter(historyItem =>
    secondBody.items.some(older => older.id === historyItem.id));
  assert.deepEqual(overlap, []);
});

test('an offset cursor is canonicalized before it is queried', async () => {
  const rows = [
    eventRow({
      id: eventId(1),
      created_at: '2024-06-01T00:00:00+00:00',
      event_type: 'purchase',
      amount: 1,
      idempotency_key: 'purchase:txn_offset',
    }),
  ];
  const cursor = cursorToken({
    createdAt: '2024-06-01T05:30:00+05:30',
    id: eventId(2),
  });
  const { response, queries } = await getHistory(`?cursor=${encodeURIComponent(cursor)}`, rows);
  assert.equal(response.status, 200);
  const body = await response.json() as { items: KeyHistoryItem[]; hasMore: boolean };
  assert.equal(body.items.length, 1);
  assert.equal(body.items[0]?.createdAt, '2024-06-01T00:00:00.000000Z');
  assert.equal(queries[0]?.or.length, 1);
  assert.equal(queries[0]?.or[0]?.includes('+05:30'), false);
  assert.equal(queries[0]?.or[0]?.includes(eventId(2)), true);
  assert.match(queries[0]?.or[0] ?? '', /2024-06-01T00:00:00\.000000Z/);
});

test('invalid limits and cursors are 400 and do not query', async () => {
  const limits = ['0', '-1', '51', '1.5', 'abc', '1e2', '01', '', '25 ', 'NaN', '0x10', '+25', '25.0'];
  for (const limit of limits) {
    const { response, queries } = await getHistory(`?limit=${encodeURIComponent(limit)}`, [
      eventRow({}),
    ]);
    assert.equal(response.status, 400, limit);
    assertPrivate(response);
    const body = await response.json() as { success?: boolean; error?: { code?: string; message?: string } };
    assert.equal(body.success, false);
    assert.equal(body.error?.code, 'invalid_limit', limit);
    assert.equal(body.error?.message, 'limit must be an integer from 1 to 50.');
    assert.equal(queries.length, 0, limit);
  }

  const cursors = [
    '',
    'not a cursor',
    '@@@@',
    cursorToken([]),
    cursorToken({ createdAt: atMinute(1) }),
    cursorToken({ createdAt: atMinute(1), id: eventId(1), userId: OTHER }),
    cursorToken({ createdAt: 'yesterday', id: eventId(1) }),
    cursorToken({ createdAt: '2024-02-31T00:00:00.000000Z', id: eventId(1) }),
    cursorToken({ createdAt: atMinute(1), id: 'not-a-uuid' }),
    cursorToken('nope'),
    cursorToken({
      createdAt: `2024-01-01T00:00:00.000000Z",user_id.eq.${OTHER}`,
      id: eventId(1),
    }),
    `${cursorToken({ createdAt: atMinute(1), id: eventId(1) })}=`,
  ];
  for (const cursor of cursors) {
    const { response, queries } = await getHistory(
      `?cursor=${encodeURIComponent(cursor)}`,
      [eventRow({})],
    );
    assert.equal(response.status, 400, cursor);
    assertPrivate(response);
    const body = await response.json() as { error?: { code?: string }; items?: unknown };
    assert.equal(body.error?.code, 'invalid_cursor');
    assert.equal(body.items, undefined);
    assert.equal(queries.length, 0);
  }
});

test('a foreign or unreadable ledger row fails closed', async () => {
  const foreign = await handleGetKeyHistory(new Request(historyUrl()), {
    requireAuth: authed(),
    supabase: () => ({
      from() {
        const builder = {
          select() { return builder; },
          eq() { return builder; },
          or() { return builder; },
          order() { return builder; },
          limit() { return builder; },
          then(onfulfilled?: (value: unknown) => unknown, onrejected?: (reason: unknown) => unknown) {
            return Promise.resolve({
              data: [eventRow({ user_id: OTHER, idempotency_key: 'purchase:foreign' })],
              error: null,
            }).then(onfulfilled, onrejected);
          },
        };
        return builder;
      },
    }) as unknown as SupabaseClient,
  });
  assert.equal(foreign.status, 500);
  assertPrivate(foreign);
  const foreignBody = await foreign.json() as { error?: { code?: string; message?: string } };
  assert.equal(foreignBody.error?.code, 'key_history_unavailable');
  assert.equal(JSON.stringify(foreignBody).includes(OTHER), false);

  const broken = await handleGetKeyHistory(new Request(historyUrl()), {
    requireAuth: authed(),
    supabase: () => ({
      from() {
        const builder = {
          select() { return builder; },
          eq() { return builder; },
          order() { return builder; },
          limit() { return builder; },
          then(onfulfilled?: (value: unknown) => unknown, onrejected?: (reason: unknown) => unknown) {
            return Promise.resolve({
              data: null,
              error: { message: 'relation shopper_credit_events is private sk_live_secret' },
            }).then(onfulfilled, onrejected);
          },
        };
        return builder;
      },
    }) as unknown as SupabaseClient,
  });
  assert.equal(broken.status, 500);
  assertPrivate(broken);
  const brokenBody = await broken.json() as { error?: { message?: string } };
  assert.equal(JSON.stringify(brokenBody).includes('sk_live_secret'), false);
  assert.equal(JSON.stringify(brokenBody).includes('shopper_credit_events'), false);

  assert.throws(
    () => toKeyHistoryItem(eventRow({ amount: 0 }), USER),
    (error: unknown) => error instanceof Error && error.name === 'KeyHistoryError',
  );
  const upper = toKeyHistoryItem(eventRow({
    id: eventId(1).toUpperCase(),
    user_id: USER.toUpperCase(),
    event_type: 'purchase',
    amount: 1,
    idempotency_key: 'purchase:Txn_Upper',
    created_at: '2024-01-02T00:00:00Z',
  }), USER);
  assert.equal(upper.id, eventId(1));
  assert.equal(upper.delta, 1);
  assert.equal(upper.referenceId, 'Txn_Upper');
  assert.equal(upper.balanceAfter, null);
});

test('the history route requires consumer auth and does not accept a user id', () => {
  const route = readFileSync(join(HERE, '../../app/api/consumer/keys/history/route.ts'), 'utf8');
  const handler = readFileSync(join(HERE, 'key-history.ts'), 'utf8');
  assert.match(route, /requireConsumerAuth/);
  assert.match(route, /handleGetKeyHistory/);
  assert.match(route, /createAdminClient/);
  assert.equal(route.includes('searchParams'), false);
  assert.equal(/searchParams\.get\(\s*['"]userId['"]\s*\)/.test(route), false);
  assert.equal(/searchParams\.get\(\s*['"]userId['"]\s*\)/.test(handler), false);
  assert.match(handler, /shopper_credit_events/);
  assert.match(handler, /created_at DESC, id DESC/);
  assert.match(handler, /balanceAfter: null/);
});

function item(
  id: string,
  type: string,
  delta: number,
  reason: string,
  referenceId: string | null,
  createdAt: string,
): KeyHistoryItem {
  return {
    id,
    type,
    delta,
    balanceAfter: null,
    reason,
    referenceId,
    createdAt,
  };
}
