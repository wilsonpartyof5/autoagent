import assert from 'node:assert/strict';
import test from 'node:test';

import type { SupabaseClient } from '@supabase/supabase-js';

import { MemoryRateLimitStore } from '@/lib/public-discover/rate-limit';

import { ShopperDealError } from './deals';
import { postShopperThreadMessage, readShopperThread, SHOPPER_THREAD_MESSAGE_LIMIT } from './thread';
import {
  SHOPPER_MESSAGE_DEAL_PER_MINUTE,
  SHOPPER_MESSAGE_MINUTE_COPY,
  SHOPPER_MESSAGE_USER_PER_MINUTE,
  SHOPPER_READ_PER_MINUTE,
  shopperMessageLimitWindows,
  shopperReadLimitWindow,
} from './thread-rate-limit';

const USER = '11111111-1111-4111-8111-111111111111';
const DEAL = '22222222-2222-4222-8222-222222222222';

type ThreadRow = Record<string, unknown> & { id?: string; sent_at?: string };

function messageRead(rows: ThreadRow[], seen?: { limit?: number; sentAscending?: boolean; idAscending?: boolean }) {
  const state = {
    sentAscending: null as boolean | null,
    idAscending: null as boolean | null,
    limit: Number.POSITIVE_INFINITY,
  };
  const builder = {
    order(column: string, options?: { ascending?: boolean }) {
      const ascending = options?.ascending !== false;
      if (column === 'sent_at') state.sentAscending = ascending;
      if (column === 'id') state.idAscending = ascending;
      return builder;
    },
    limit(count: number) {
      state.limit = count;
      return builder;
    },
    then(
      onFulfilled: (value: { data: ThreadRow[]; error: null }) => unknown,
      onRejected?: (error: unknown) => unknown,
    ) {
      if (seen) {
        seen.limit = state.limit;
        if (state.sentAscending != null) seen.sentAscending = state.sentAscending;
        if (state.idAscending != null) seen.idAscending = state.idAscending;
      }
      const sorted = [...rows].sort((left, right) => {
        const sent = String(left.sent_at).localeCompare(String(right.sent_at));
        if (sent !== 0) return state.sentAscending === false ? -sent : sent;
        const id = String(left.id).localeCompare(String(right.id));
        return state.idAscending === false ? -id : id;
      });
      return Promise.resolve({
        data: sorted.slice(0, state.limit).map((row) => ({ ...row })),
        error: null as null,
      }).then(onFulfilled, onRejected);
    },
  };
  return builder;
}

function messageWrite(row: ThreadRow) {
  const result = { data: row, error: null as null };
  const builder = {
    select() {
      return builder;
    },
    maybeSingle: async () => result,
    then(
      onFulfilled: (value: { data: ThreadRow[]; error: null }) => unknown,
      onRejected?: (error: unknown) => unknown,
    ) {
      return Promise.resolve({ data: [row], error: null as null }).then(onFulfilled, onRejected);
    },
  };
  return builder;
}

test('shopper thread round-trips on the message table and hides contact fields', async () => {
  const messages: Array<Record<string, unknown>> = [{
    id: 'opener-1',
    author: 'drevvy',
    kind: 'opener',
    body: 'Dana wants your best itemized out-the-door',
    sent_at: '2026-11-05T22:00:00.000Z',
  }];
  const client = {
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
                        deal_id: DEAL,
                        consumer_user_id: USER,
                        shopper_first_name: 'Dana Blake',
                        opener: 'Dana wants your best itemized out-the-door',
                        channel: 'in_app_message',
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
              return messageRead(messages);
            },
          };
        },
        insert(data: Record<string, unknown>) {
          assert.equal(table, 'shopper_dealer_messages');
          assert.equal(data.author, 'shopper');
          const row = { id: 'shopper-1', ...data };
          messages.push(row);
          return messageWrite(row);
        },
      };
    },
  };

  const posted = await postShopperThreadMessage(
    client as unknown as SupabaseClient,
    USER,
    DEAL,
    'Is the car still there?',
  );
  assert.equal(posted.shopperFirstName, 'Dana');
  assert.equal(posted.channel, 'in_app_message');
  assert.equal(posted.messages.some((message) => message.body === 'Is the car still there?'), true);
  assert.equal(JSON.stringify(posted).includes('Blake'), false);
  assert.equal(JSON.stringify(posted).includes('@'), false);

  messages.push({
    id: 'dealer-1',
    author: 'salesperson',
    kind: 'chat',
    body: 'Yes, it is here.',
    sent_at: '2026-11-05T22:05:00.000Z',
  });
  const read = await readShopperThread(client as unknown as SupabaseClient, USER, DEAL);
  assert.equal(read.messages.some((message) => message.author === 'salesperson' && message.body === 'Yes, it is here.'), true);
  assert.equal(Object.keys(read).some((key) => /phone|email|address|last/i.test(key)), false);
});

test('another shopper and a non-chat channel cannot use the live thread', async () => {
  function client(channel: string) {
    return {
      from(table: string) {
        if (table !== 'shopper_dealer_conversations') {
          throw new Error(`unexpected table ${table}`);
        }
        return {
          select(columns: string) {
            assert.equal(columns.includes('email'), false);
            assert.equal(columns.includes('phone'), false);
            assert.equal(columns.includes('last_name'), false);
            return {
              eq() {
                return {
                  async maybeSingle() {
                    return {
                      data: {
                        deal_id: DEAL,
                        consumer_user_id: USER,
                        shopper_first_name: 'Dana Blake',
                        opener: 'Dana wants your best itemized out-the-door',
                        channel,
                        email: 'dana@example.com',
                        phone: '555-010-1212',
                      },
                      error: null,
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

  await assert.rejects(
    () => readShopperThread(client('in_app_message') as unknown as SupabaseClient, 'someone-else', DEAL),
    (error: unknown) => error instanceof Error && 'code' in error && error.code === 'not_found',
  );
  await assert.rejects(
    () => readShopperThread(client('off_network') as unknown as SupabaseClient, USER, DEAL),
    (error: unknown) => error instanceof Error && 'code' in error && error.code === 'not_chat',
  );
});

const USER_B = '33333333-3333-4333-8333-333333333333';
const DEAL_B = '44444444-4444-4444-8444-444444444444';
const DEAL_C = '55555555-5555-4555-8555-555555555555';
const MINUTE = Date.parse('2026-11-22T15:00:00.000Z');

function messageClient(owner: string) {
  const inserts: Array<Record<string, unknown>> = [];
  let reads = 0;
  const messages: Array<Record<string, unknown>> = [];
  return {
    inserts,
    reads: () => reads,
    from(table: string) {
      reads += 1;
      if (table === 'shopper_dealer_conversations') {
        return {
          select() {
            return {
              eq() {
                return {
                  async maybeSingle() {
                    return {
                      data: {
                        deal_id: DEAL,
                        consumer_user_id: owner,
                        shopper_first_name: 'Dana Blake',
                        opener: 'Dana wants your best itemized out-the-door',
                        channel: 'in_app_message',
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
      if (table !== 'shopper_dealer_messages') throw new Error(`unexpected table ${table}`);
      return {
        select() {
          return {
            eq() {
              return messageRead(messages);
            },
          };
        },
        insert(data: Record<string, unknown>) {
          inserts.push(data);
          const row = { id: `m-${inserts.length}`, ...data };
          messages.push(row);
          return messageWrite(row);
        },
      };
    },
  };
}

function post(
  client: ReturnType<typeof messageClient>,
  userId: string,
  dealId: string,
  store: MemoryRateLimitStore,
  nowMs: number,
  text = 'Is the car still there?',
) {
  return postShopperThreadMessage(
    client as unknown as SupabaseClient,
    userId,
    dealId,
    text,
    new Date(nowMs),
    { store, nowMs },
  );
}

test('shopper message limits are per user and per deal and do not insert when blocked', async () => {
  assert.equal(SHOPPER_MESSAGE_USER_PER_MINUTE, 20);
  assert.equal(SHOPPER_MESSAGE_DEAL_PER_MINUTE, 10);
  for (const window of shopperMessageLimitWindows(USER, DEAL)) {
    assert.equal(window.bucket.length >= 8 && window.bucket.length <= 180, true);
    assert.equal(window.bucket.endsWith(':d'), false);
  }
  const userWindows = shopperMessageLimitWindows(USER, DEAL_B);
  assert.equal(userWindows[0]?.bucket, shopperMessageLimitWindows(USER, DEAL)[0]?.bucket);
  assert.notEqual(userWindows[1]?.bucket, shopperMessageLimitWindows(USER, DEAL)[1]?.bucket);
  assert.notEqual(shopperMessageLimitWindows(USER_B, DEAL)[0]?.bucket, userWindows[0]?.bucket);

  const dana = messageClient(USER);
  const other = messageClient(USER_B);
  const posted = await post(dana, USER, DEAL, new MemoryRateLimitStore(), MINUTE);
  assert.equal(posted.messages.some((message) => message.body === 'Is the car still there?'), true);
  await assert.rejects(
    () => post(dana, USER, DEAL, new MemoryRateLimitStore(), MINUTE, '   '),
    (error: unknown) => error instanceof ShopperDealError && error.code === 'empty_message',
  );

  const dealStore = new MemoryRateLimitStore();
  const dealDana = messageClient(USER);
  const dealOther = messageClient(USER_B);
  for (let i = 0; i < SHOPPER_MESSAGE_DEAL_PER_MINUTE; i += 1) {
    await post(dealDana, USER, DEAL, dealStore, MINUTE);
  }
  await assert.rejects(
    () => post(dealDana, USER, DEAL, dealStore, MINUTE),
    (error: unknown) => error instanceof ShopperDealError
      && error.status === 429
      && error.code === 'rate_limited'
      && error.message === SHOPPER_MESSAGE_MINUTE_COPY,
  );
  assert.equal(dealDana.inserts.length, SHOPPER_MESSAGE_DEAL_PER_MINUTE);
  await assert.rejects(
    () => post(dealOther, USER_B, DEAL, dealStore, MINUTE),
    (error: unknown) => error instanceof ShopperDealError && error.status === 429,
  );
  assert.equal(dealOther.inserts.length, 0);
  await post(dealDana, USER, DEAL_B, dealStore, MINUTE);
  assert.equal(dealDana.inserts.length, SHOPPER_MESSAGE_DEAL_PER_MINUTE + 1);

  const userStore = new MemoryRateLimitStore();
  const userDana = messageClient(USER);
  for (let i = 0; i < SHOPPER_MESSAGE_DEAL_PER_MINUTE; i += 1) {
    await post(userDana, USER, DEAL, userStore, MINUTE);
    await post(userDana, USER, DEAL_B, userStore, MINUTE);
  }
  await assert.rejects(
    () => post(userDana, USER, DEAL_C, userStore, MINUTE),
    (error: unknown) => error instanceof ShopperDealError && error.status === 429,
  );
  assert.equal(userDana.inserts.length, SHOPPER_MESSAGE_USER_PER_MINUTE);
  for (let i = 0; i < SHOPPER_MESSAGE_DEAL_PER_MINUTE; i += 1) {
    await post(other, USER_B, DEAL_C, userStore, MINUTE);
  }
  await post(other, USER_B, 'deal-other', userStore, MINUTE);
  assert.equal(other.inserts.length, SHOPPER_MESSAGE_DEAL_PER_MINUTE + 1);
});

test('a signed-in shopper message does not consult the old user day bucket', async () => {
  const windows = shopperMessageLimitWindows(USER, DEAL);
  assert.equal(windows.some((window) => window.bucket === `msg:u:${USER}:d` || window.bucket.endsWith(':d')), false);
  const hits: string[] = [];
  const dana = messageClient(USER);
  const posted = await postShopperThreadMessage(
    dana as unknown as SupabaseClient,
    USER,
    DEAL,
    'Is the car still there?',
    new Date(MINUTE),
    {
      nowMs: MINUTE,
      store: {
        async hit(bucket, windowStartMs, windowMs, limit) {
          hits.push(bucket);
          const denied = bucket.endsWith(':d');
          return {
            allowed: !denied,
            count: denied ? limit + 1 : 1,
            limit,
            remaining: denied ? 0 : limit - 1,
            resetAtMs: windowStartMs + windowMs,
          };
        },
      },
    },
  );
  assert.equal(posted.messages.some((message) => message.body === 'Is the car still there?'), true);
  assert.equal(hits.some((bucket) => bucket.endsWith(':d')), false);
  assert.equal(dana.inserts.length, 1);
});

test('reading a thread allows sixty polls a minute and then says to wait', async () => {
  assert.equal(SHOPPER_READ_PER_MINUTE, 60);
  const window = shopperReadLimitWindow(USER, 'messages');
  assert.equal(window.limit, 60);
  assert.equal(window.bucket.length >= 8 && window.bucket.length <= 180, true);
  assert.notEqual(shopperReadLimitWindow(USER, 'messages').bucket, shopperReadLimitWindow(USER, 'chips').bucket);

  const store = new MemoryRateLimitStore();
  const dana = messageClient(USER);
  const other = messageClient(USER_B);
  for (let i = 0; i < SHOPPER_READ_PER_MINUTE; i += 1) {
    const thread = await readShopperThread(dana as unknown as SupabaseClient, USER, DEAL, { store, nowMs: MINUTE });
    assert.equal(thread.id, DEAL);
  }
  const reads = dana.reads();
  await assert.rejects(
    () => readShopperThread(dana as unknown as SupabaseClient, USER, DEAL, { store, nowMs: MINUTE }),
    (error: unknown) => error instanceof ShopperDealError
      && error.status === 429
      && error.message === SHOPPER_MESSAGE_MINUTE_COPY,
  );
  assert.equal(dana.reads(), reads);
  const still = await readShopperThread(other as unknown as SupabaseClient, USER_B, DEAL, { store, nowMs: MINUTE });
  assert.equal(still.shopperFirstName, 'Dana');
});

test('shopper thread reads the newest 200 messages and returns them oldest first', async () => {
  assert.equal(SHOPPER_THREAD_MESSAGE_LIMIT, 200);
  const rows: ThreadRow[] = [];
  for (let index = 0; index < 205; index += 1) {
    rows.push({
      id: `m-${String(index).padStart(3, '0')}`,
      author: 'shopper',
      kind: 'chat',
      body: `note ${index}`,
      sent_at: new Date(Date.parse('2026-11-05T22:00:00.000Z') + index * 1000).toISOString(),
    });
  }
  rows.push({
    id: 'm-tie-b',
    author: 'salesperson',
    kind: 'chat',
    body: 'later id',
    sent_at: rows[204]?.sent_at,
  });
  rows.push({
    id: 'm-tie-a',
    author: 'drevvy',
    kind: 'chat',
    body: 'earlier id',
    sent_at: rows[204]?.sent_at,
  });
  const seen: { limit?: number; sentAscending?: boolean; idAscending?: boolean } = {};
  const client = {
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
                        deal_id: DEAL,
                        consumer_user_id: USER,
                        shopper_first_name: 'Dana',
                        opener: 'Dana wants your best itemized out-the-door',
                        channel: 'in_app_message',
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
          return { eq: () => messageRead(rows, seen) };
        },
      };
    },
  };

  const thread = await readShopperThread(client as unknown as SupabaseClient, USER, DEAL);
  assert.equal(seen.sentAscending, false);
  assert.equal(seen.idAscending, false);
  assert.equal(seen.limit, 200);
  assert.equal(thread.messages.length, 200);
  assert.equal(thread.messages[0]?.body, 'note 7');
  assert.equal(thread.messages[198]?.body, 'earlier id');
  assert.equal(thread.messages[199]?.body, 'later id');
  assert.equal(thread.messages.some((message) => message.body === 'note 0'), false);
  for (let index = 1; index < thread.messages.length; index += 1) {
    const previous = thread.messages[index - 1];
    const current = thread.messages[index];
    assert.ok(previous && current);
    const order = previous.sentAt.localeCompare(current.sentAt) || previous.id.localeCompare(current.id);
    assert.equal(order < 0, true);
  }
});

test('posting a shopper message returns the inserted row without a second thread read', async () => {
  const prior: ThreadRow[] = [{
    id: 'opener-1',
    author: 'drevvy',
    kind: 'opener',
    body: 'Dana wants your best itemized out-the-door',
    sent_at: '2026-11-05T22:00:00.000Z',
  }];
  let selects = 0;
  const client = {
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
                        deal_id: DEAL,
                        consumer_user_id: USER,
                        shopper_first_name: 'Dana Blake',
                        opener: 'Dana wants your best itemized out-the-door',
                        channel: 'in_app_message',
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
          selects += 1;
          return { eq: () => messageRead(prior) };
        },
        insert(data: Record<string, unknown>) {
          const row = { id: 'shopper-9', ...data };
          return messageWrite(row);
        },
      };
    },
  };

  const posted = await postShopperThreadMessage(
    client as unknown as SupabaseClient,
    USER,
    DEAL,
    'Is the car still there?',
    new Date('2026-11-05T22:01:00.000Z'),
  );
  assert.equal(selects, 1);
  assert.deepEqual(posted.messages.map((message) => message.id), ['opener-1', 'shopper-9']);
  assert.equal(posted.messages[1]?.body, 'Is the car still there?');
  assert.equal(posted.messages[1]?.author, 'shopper');
  assert.equal(posted.messages[1]?.kind, 'chat');
  assert.equal(posted.channel, 'in_app_message');
  assert.equal(posted.shopperFirstName, 'Dana');
});
