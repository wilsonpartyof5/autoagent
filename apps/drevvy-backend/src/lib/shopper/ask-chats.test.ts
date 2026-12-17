import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { PGlite } from '@electric-sql/pglite';

import { MemoryRateLimitStore, type RateLimitStore } from '@/lib/public-discover/rate-limit';

import {
  ASK_CHAT_DELETE_PER_MINUTE,
  ASK_CHAT_MINUTE_COPY,
  ASK_CHAT_READ_PER_MINUTE,
  ASK_CHAT_WRITE_PER_MINUTE,
  askChatLimitWindows,
  enforceAskChatLimit,
} from './ask-chat-rate-limit';
import { ShopperDealError } from './deals';
import {
  ASK_CHAT_ACCOUNT_CAP,
  ASK_CHAT_BODY_MAX_BYTES,
  ASK_CHAT_MESSAGE_MAX,
  ASK_CHAT_PAGE_DEFAULT,
  ASK_CHAT_PAGE_MAX,
  ASK_CHAT_TITLE_FALLBACK,
  askChatKeysetOrFilter,
  assertAskChatBodyBytes,
  compareAskChatsNewestFirst,
  deleteAskChat,
  handleDeleteAskChat,
  handleGetAskChats,
  handlePutAskChats,
  isBeyondAskChatCursor,
  listAskChats,
  parseAskChatCursor,
  putAskChats,
  type AskChatRepository,
  type AskChatRow,
} from './ask-chats';

const HERE = dirname(fileURLToPath(import.meta.url));
const EARLIER = '2026-12-15T18:00:00.000Z';
const LATER = '2026-12-15T19:00:00.000Z';
const NOW = new Date('2026-12-15T20:00:00.000Z');

function memoryRepo(): AskChatRepository & { rows: AskChatRow[] } {
  const rows: AskChatRow[] = [];
  return {
    rows,
    async list(userId, query) {
      const sorted = rows
        .filter((row) => row.userId === userId)
        .sort(compareAskChatsNewestFirst);
      const cursor = query.cursor;
      const filtered = cursor
        ? sorted.filter((row) => isBeyondAskChatCursor(row, cursor))
        : sorted;
      return filtered.slice(0, query.limit);
    },
    async find(userId, chatId) {
      return rows.find((row) => row.userId === userId && row.chatId === chatId) ?? null;
    },
    async count(userId) {
      return rows.filter((row) => row.userId === userId).length;
    },
    async save(row) {
      const index = rows.findIndex((item) => item.userId === row.userId && item.chatId === row.chatId);
      if (index >= 0) rows[index] = row;
      else rows.push(row);
      return row;
    },
  };
}

function closedRepo(): AskChatRepository {
  const fail = async () => {
    throw new Error('repository was called');
  };
  return { list: fail, find: fail, count: fail, save: fail };
}

function chat(overrides: Record<string, unknown> = {}) {
  return {
    id: 'chat-1',
    title: 'Hybrid SUVs',
    conversationId: 'conv-1',
    previousFilters: { make: 'Honda', maxPrice: 40000 },
    messages: [{ id: 'm1', role: 'user', text: 'Hybrid SUVs' }],
    updatedAt: EARLIER,
    modifiedAt: EARLIER,
    deletedAt: null,
    ...overrides,
  };
}

function deps(repo: AskChatRepository, userId = 'shopper-1') {
  return {
    repo,
    now: NOW,
    requireAuth: async () => ({ userId }),
    limits: {
      store: new MemoryRateLimitStore(),
      nowMs: NOW.getTime(),
      env: { NODE_ENV: 'test' } as NodeJS.ProcessEnv,
    },
  };
}

function putRequest(body: unknown, headers: Record<string, string> = {}) {
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  return new Request('https://api.drevvy.com/api/consumer/ask-chats', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', ...headers },
    body: payload,
  });
}

test('a newer stored chat wins, and an equal or newer upload replaces it', async () => {
  const repo = memoryRepo();
  repo.rows.push({
    userId: 'shopper-2',
    chatId: 'chat-1',
    title: 'Someone else',
    conversationId: null,
    previousFilters: null,
    messages: [],
    updatedAt: LATER,
    modifiedAt: LATER,
    deletedAt: null,
  });

  const first = await putAskChats('shopper-1', {
    chats: [chat({ title: 'Newest', modifiedAt: LATER, updatedAt: LATER })],
  }, { repo, now: NOW });
  assert.equal(first.chats.length, 1);
  assert.equal(first.chats[0]?.title, 'Newest');
  assert.equal(first.chats[0]?.id, 'chat-1');

  const stale = await putAskChats('shopper-1', {
    chats: [chat({ title: 'Older copy', modifiedAt: EARLIER })],
  }, { repo, now: NOW });
  assert.equal(stale.chats[0]?.title, 'Newest');
  assert.equal(stale.chats[0]?.modifiedAt, LATER);

  const sameTime = await putAskChats('shopper-1', {
    chats: [chat({ title: 'Same time', modifiedAt: LATER })],
  }, { repo, now: NOW });
  assert.equal(sameTime.chats[0]?.title, 'Same time');

  const withinBatch = await putAskChats('shopper-1', {
    chats: [
      chat({ id: 'chat-2', title: 'First', modifiedAt: LATER }),
      chat({ id: 'chat-2', title: 'Second', modifiedAt: EARLIER }),
    ],
  }, { repo, now: NOW });
  const chat2 = withinBatch.chats.find((item) => item.id === 'chat-2');
  assert.equal(chat2?.title, 'First');

  const listed = await listAskChats('shopper-1', { repo, now: NOW });
  assert.deepEqual(listed.chats.map((item) => item.id), ['chat-1', 'chat-2']);
  assert.equal(repo.rows.filter((row) => row.userId === 'shopper-2')[0]?.title, 'Someone else');
});

test('ask chats reject a shopper who is not signed in', async () => {
  const repo = closedRepo();
  const handlers = deps(repo);
  delete (handlers as { requireAuth?: unknown }).requireAuth;
  const get = await handleGetAskChats(new Request('https://api.drevvy.com/api/consumer/ask-chats'), handlers);
  const put = await handlePutAskChats(putRequest({ chats: [] }), handlers);
  const deleted = await handleDeleteAskChat(
    new Request('https://api.drevvy.com/api/consumer/ask-chats/chat-1', { method: 'DELETE' }),
    'chat-1',
    handlers,
  );
  for (const response of [get, put, deleted]) {
    assert.equal(response.status, 401);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    const body = await response.json() as { success: boolean; error: { code: string } };
    assert.equal(body.success, false);
    assert.equal(body.error.code, 'unauthorized');
  }
});

test('one request accepts 30 chats and rejects 31', async () => {
  const repo = memoryRepo();
  const batch = (count: number) => Array.from({ length: count }, (_, index) => chat({
    id: `chat-${index}`,
    title: `Chat ${index}`,
  }));

  const tooMany = await handlePutAskChats(putRequest({ chats: batch(31) }), deps(repo));
  assert.equal(tooMany.status, 400);
  const rejected = await tooMany.json() as { success: boolean; error: { code: string; message: string } };
  assert.equal(rejected.success, false);
  assert.equal(rejected.error.code, 'too_many_chats');
  assert.equal(repo.rows.length, 0);

  const accepted = await handlePutAskChats(putRequest({ chats: batch(30) }), deps(repo));
  assert.equal(accepted.status, 200);
  const saved = await accepted.json() as { success: boolean; data: { chats: { id: string }[] } };
  assert.equal(saved.success, true);
  assert.equal(saved.data.chats.length, 30);
  assert.equal(repo.rows.length, 30);
});

test('a body larger than 1 MB is rejected before it is stored', async () => {
  assert.doesNotThrow(() => assertAskChatBodyBytes(ASK_CHAT_BODY_MAX_BYTES));
  assert.throws(
    () => assertAskChatBodyBytes(ASK_CHAT_BODY_MAX_BYTES + 1),
    (error: unknown) => error instanceof ShopperDealError && error.status === 413 && error.code === 'payload_too_large',
  );

  const repo = memoryRepo();
  const oversized = `${JSON.stringify({ chats: [] })} ${'x'.repeat(ASK_CHAT_BODY_MAX_BYTES)}`;
  const response = await handlePutAskChats(putRequest(oversized), deps(repo));
  assert.equal(response.status, 413);
  const body = await response.json() as { success: boolean; error: { code: string } };
  assert.equal(body.success, false);
  assert.equal(body.error.code, 'payload_too_large');
  assert.equal(repo.rows.length, 0);
});

test('delete leaves a tombstone, including for a chat that was not stored yet', async () => {
  const repo = memoryRepo();
  await putAskChats('shopper-1', {
    chats: [
      chat({ title: 'Keep me', messages: [{ id: 'm', role: 'user', text: 'Civic' }] }),
      chat({ id: 'chat-2', title: 'Second', modifiedAt: '2026-12-15T18:30:00.000Z' }),
    ],
  }, { repo, now: NOW });

  const removed = await deleteAskChat('shopper-1', 'chat-1', { repo, now: NOW });
  assert.deepEqual(removed, { id: 'chat-1' });
  const existing = repo.rows.find((row) => row.chatId === 'chat-1');
  assert.equal(existing?.deletedAt, NOW.toISOString());
  assert.equal(existing?.modifiedAt, NOW.toISOString());
  assert.equal(existing?.updatedAt, EARLIER);
  assert.equal(existing?.title, 'Keep me');
  assert.equal(existing?.messages[0]?.text, 'Civic');

  const missing = await handleDeleteAskChat(
    new Request('https://api.drevvy.com/api/consumer/ask-chats/chat-9', { method: 'DELETE' }),
    'chat-9',
    deps(repo),
  );
  assert.equal(missing.status, 200);
  const created = await missing.json() as { success: boolean; data: { id: string } };
  assert.deepEqual(created, { success: true, data: { id: 'chat-9' } });
  const tombstone = repo.rows.find((row) => row.chatId === 'chat-9');
  assert.equal(tombstone?.title, ASK_CHAT_TITLE_FALLBACK);
  assert.deepEqual(tombstone?.messages, []);
  assert.equal(tombstone?.deletedAt, NOW.toISOString());
  assert.equal(tombstone?.conversationId, null);

  const stale = await putAskChats('shopper-1', {
    chats: [chat({ title: 'Come back', deletedAt: null, modifiedAt: EARLIER })],
  }, { repo, now: NOW });
  const stillDeleted = stale.chats.find((item) => item.id === 'chat-1');
  assert.equal(stillDeleted?.deletedAt, NOW.toISOString());
  assert.equal(stillDeleted?.title, 'Keep me');

  const listed = await handleGetAskChats(
    new Request('https://api.drevvy.com/api/consumer/ask-chats'),
    deps(repo),
  );
  const body = await listed.json() as { success: boolean; data: { chats: { id: string; deletedAt: string | null }[] } };
  assert.equal(body.success, true);
  assert.deepEqual(body.data.chats.map((item) => item.id), ['chat-1', 'chat-9', 'chat-2']);
  assert.equal(body.data.chats.every((item) => item.id === 'chat-2' ? item.deletedAt === null : item.deletedAt !== null), true);
  assert.equal(repo.rows.length, 3);
});

test('stored titles and message text drop emails and bearer tokens', async () => {
  const repo = memoryRepo();
  const saved = await putAskChats('shopper-1', {
    chats: [
      chat({
        id: 'model-s',
        title: 'email me at shopper@example.com',
        messages: [
          { id: 'm', role: 'user', text: 'email me at shopper@example.com' },
          {
            id: 'a',
            role: 'assistant',
            text: 'Listed Bearer super-secret-token here',
            listings: [{ id: 'card-1', make: 'Honda' }],
            failure: { message: 'Email shopper@example.com', canRetry: true },
          },
        ],
      }),
      chat({
        id: 'token',
        title: 'Bearer super-secret-token',
        messages: [{ id: 't', role: 'user', text: 'Hello Bearer super-secret-token' }],
      }),
      chat({
        id: 'lines',
        title: 'Civic\nnotes',
        messages: [{
          id: 'reply',
          role: 'assistant',
          text: '  Here is the car.\nEmail shopper@example.com today.\nCode Bearer super-secret-token done.  ',
        }],
      }),
    ],
  }, { repo, now: NOW });

  const secret = saved.chats.find((item) => item.id === 'model-s');
  assert.equal(secret?.title, 'email me at');
  assert.equal(secret?.messages[0]?.text, 'email me at');
  assert.equal(secret?.messages[1]?.text, 'Listed here');
  assert.equal((secret?.messages[1]?.listings as { id: string }[])[0]?.id, 'card-1');
  assert.equal((secret?.messages[1]?.failure as { message: string }).message, 'Email');

  const token = saved.chats.find((item) => item.id === 'token');
  assert.equal(token?.title, ASK_CHAT_TITLE_FALLBACK);
  assert.equal(token?.messages[0]?.text, 'Hello');

  const lines = saved.chats.find((item) => item.id === 'lines');
  assert.equal(lines?.title, 'Civic notes');
  assert.equal(lines?.messages[0]?.text, 'Here is the car.\nEmail today.\nCode done.');

  const stored = JSON.stringify(repo.rows);
  assert.equal(stored.includes('shopper@example.com'), false);
  assert.equal(stored.includes('super-secret-token'), false);
  assert.equal(stored.toLowerCase().includes('bearer'), false);

  const again = await putAskChats('shopper-1', { chats: saved.chats }, { repo, now: NOW });
  const resaved = again.chats.find((item) => item.id === 'model-s');
  assert.equal(resaved?.title, 'email me at');
  assert.equal(resaved?.messages[1]?.text, 'Listed here');
});

test('messages must be an array and only the latest 80 are stored', async () => {
  const repo = memoryRepo();
  await assert.rejects(
    () => putAskChats('shopper-1', { chats: [chat({ messages: 'hello' })] }, { repo, now: NOW }),
    (error: unknown) => error instanceof ShopperDealError && error.code === 'invalid_messages',
  );
  assert.equal(repo.rows.length, 0);

  const messages = Array.from({ length: ASK_CHAT_MESSAGE_MAX + 1 }, (_, index) => ({
    id: `m-${index}`,
    role: 'user',
    text: `note ${index}`,
  }));
  const saved = await putAskChats('shopper-1', {
    chats: [chat({ messages })],
  }, { repo, now: NOW });
  assert.equal(saved.chats[0]?.messages.length, 80);
  assert.equal(saved.chats[0]?.messages[0]?.id, 'm-1');
  assert.equal(saved.chats[0]?.messages[79]?.id, 'm-80');
});

test('ask chat routes and the migration stay on the shopper\'s own rows', () => {
  for (const route of [
    '../../app/api/consumer/ask-chats/route.ts',
    '../../app/api/consumer/ask-chats/[id]/route.ts',
  ]) {
    const source = readFileSync(join(HERE, route), 'utf8');
    assert.match(source, /requireShopperAuth/);
    assert.equal(source.includes('.delete('), false);
  }

  const store = readFileSync(join(HERE, 'ask-chat-store.ts'), 'utf8');
  assert.match(store, /askChatColumns/);
  assert.match(store, /user_id, chat_id, title, conversation_id, previous_filters, messages, updated_at, modified_at, deleted_at/);
  assert.match(store, /\.eq\('user_id', userId\)/);
  assert.equal(store.includes('.delete('), false);
  assert.equal(store.includes(".is('deleted_at'"), false);
  const listQuery = store.slice(store.indexOf('async list'), store.indexOf('async find'));
  assert.match(listQuery, /\.limit\(limit\)/);
  assert.match(listQuery, /askChatKeysetOrFilter/);
  assert.match(listQuery, /ASK_CHAT_PAGE_MAX \+ 1/);
  assert.equal(listQuery.includes('.limit(1000)'), false);
  assert.match(store, /count: 'exact'/);

  const sql = readFileSync(join(HERE, '../../../../../supabase/migrations/20261215230000_shopper_ask_chats.sql'), 'utf8');
  assert.match(sql, /NOT APPLIED/);
  assert.match(sql, /Shoppers read own ask chats/);
  assert.match(sql, /Shoppers insert own ask chats/);
  assert.match(sql, /Shoppers update own ask chats/);
  assert.match(sql, /with check/);
  assert.match(sql, /Shoppers delete own ask chats/);
  assert.match(sql, /\(select auth\.uid\(\)\) = user_id/);
  assert.match(sql, /primary key \(user_id, chat_id\)/);
  assert.match(sql, /user_id, modified_at desc/);
  assert.match(sql, /grant select, insert, update, delete on public\.shopper_ask_chats to authenticated/);
  assert.match(sql, /grant select, insert, update, delete on public\.shopper_ask_chats to service_role/);
  assert.equal(sql.includes('to anon'), false);
  assert.equal(sql.includes('saved_cars'), false);
});

const FUTURE = '9999-12-31T23:59:59.000Z';
const SHOPPER = '11111111-1111-4111-8111-111111111111';

function storedRow(
  userId: string,
  chatId: string,
  modifiedAt: string,
  extras: Partial<AskChatRow> = {},
): AskChatRow {
  return {
    userId,
    chatId,
    title: chatId,
    conversationId: null,
    previousFilters: null,
    messages: [],
    updatedAt: modifiedAt,
    modifiedAt,
    deletedAt: null,
    ...extras,
  };
}

test('client modifiedAt is capped at server time and cannot resurrect a delete', async () => {
  const repo = memoryRepo();
  const saved = await putAskChats('shopper-1', {
    chats: [chat({ id: 'clock', title: 'Live', modifiedAt: FUTURE, updatedAt: FUTURE })],
  }, { repo, now: NOW });
  const clock = saved.chats.find((item) => item.id === 'clock');
  assert.equal(clock?.modifiedAt, NOW.toISOString());
  assert.equal(clock?.updatedAt, NOW.toISOString());
  assert.equal(repo.rows.find((row) => row.chatId === 'clock')?.modifiedAt, NOW.toISOString());
  assert.equal(JSON.stringify(repo.rows).includes('9999'), false);

  await assert.rejects(
    () => putAskChats('shopper-1', {
      chats: [chat({ id: 'ancient', modifiedAt: '1999-01-01T00:00:00.000Z' })],
    }, { repo, now: NOW }),
    (error: unknown) => error instanceof ShopperDealError
      && error.status === 400
      && error.code === 'invalid_request',
  );
  assert.equal(repo.rows.some((row) => row.chatId === 'ancient'), false);

  await putAskChats('shopper-1', {
    chats: [chat({ title: 'Live', modifiedAt: EARLIER, updatedAt: EARLIER })],
  }, { repo, now: NOW });
  const removed = await putAskChats('shopper-1', {
    chats: [chat({ title: 'Gone', deletedAt: LATER, modifiedAt: LATER, updatedAt: LATER })],
  }, { repo, now: NOW });
  assert.equal(removed.chats.find((item) => item.id === 'chat-1')?.deletedAt, LATER);

  const resurrect = await putAskChats('shopper-1', {
    chats: [chat({
      title: 'Back',
      deletedAt: null,
      modifiedAt: FUTURE,
      updatedAt: FUTURE,
    })],
  }, { repo, now: NOW });
  const stillDeleted = resurrect.chats.find((item) => item.id === 'chat-1');
  assert.equal(stillDeleted?.title, 'Gone');
  assert.equal(stillDeleted?.deletedAt, LATER);
  const storedDeleted = repo.rows.find((row) => row.chatId === 'chat-1');
  assert.equal(storedDeleted?.title, 'Gone');
  assert.equal(storedDeleted?.deletedAt, LATER);

  repo.rows.push(storedRow('shopper-1', 'poison', FUTURE, { title: 'Poison' }));
  const older = await putAskChats('shopper-1', {
    chats: [chat({ id: 'poison', title: 'Older', modifiedAt: EARLIER })],
  }, { repo, now: NOW });
  assert.equal(older.chats.find((item) => item.id === 'poison')?.title, 'Poison');
  assert.equal(older.chats.find((item) => item.id === 'poison')?.modifiedAt, NOW.toISOString());
  assert.equal(repo.rows.find((row) => row.chatId === 'poison')?.modifiedAt, FUTURE);

  const current = await putAskChats('shopper-1', {
    chats: [chat({
      id: 'poison',
      title: 'Current',
      modifiedAt: NOW.toISOString(),
      updatedAt: NOW.toISOString(),
    })],
  }, { repo, now: NOW });
  assert.equal(current.chats.find((item) => item.id === 'poison')?.title, 'Current');
  assert.equal(repo.rows.find((row) => row.chatId === 'poison')?.modifiedAt, NOW.toISOString());
  assert.equal(repo.rows.find((row) => row.chatId === 'poison')?.deletedAt, null);
});

test('each account stops at 500 rows, including a new tombstone', async () => {
  assert.equal(ASK_CHAT_ACCOUNT_CAP, 500);
  const repo = memoryRepo();
  for (let index = 0; index < ASK_CHAT_ACCOUNT_CAP - 1; index += 1) {
    repo.rows.push(storedRow('shopper-1', `c${String(index).padStart(4, '0')}`, EARLIER));
  }
  repo.rows.push(storedRow('shopper-2', 'other', EARLIER, { title: 'Other shopper' }));

  await assert.rejects(
    () => putAskChats('shopper-1', {
      chats: [
        chat({ id: 'one-more', title: 'One' }),
        chat({ id: 'two-more', title: 'Two' }),
      ],
    }, { repo, now: NOW }),
    (error: unknown) => error instanceof ShopperDealError && error.status === 409 && error.code === 'ask_chat_cap',
  );
  assert.equal(repo.rows.some((row) => row.chatId === 'one-more'), false);
  assert.equal(repo.rows.filter((row) => row.userId === 'shopper-1').length, ASK_CHAT_ACCOUNT_CAP - 1);

  const renamed = await putAskChats('shopper-1', {
    chats: [chat({ id: 'c0000', title: 'Renamed', modifiedAt: LATER, updatedAt: LATER })],
  }, { repo, now: NOW });
  assert.equal(renamed.chats.find((item) => item.id === 'c0000')?.title, 'Renamed');

  await putAskChats('shopper-1', {
    chats: [chat({ id: 'last-slot', title: 'Last' })],
  }, { repo, now: NOW });
  assert.equal(repo.rows.filter((row) => row.userId === 'shopper-1').length, ASK_CHAT_ACCOUNT_CAP);

  await assert.rejects(
    () => putAskChats('shopper-1', {
      chats: [chat({ id: 'past-cap', title: 'No' })],
    }, { repo, now: NOW }),
    (error: unknown) => error instanceof ShopperDealError && error.code === 'ask_chat_cap',
  );

  await deleteAskChat('shopper-1', 'c0000', { repo, now: NOW });
  const tombstone = repo.rows.find((row) => row.chatId === 'c0000');
  assert.equal(tombstone?.deletedAt, NOW.toISOString());
  assert.equal(repo.rows.filter((row) => row.userId === 'shopper-1').length, ASK_CHAT_ACCOUNT_CAP);

  await assert.rejects(
    () => deleteAskChat('shopper-1', 'brand-new', { repo, now: NOW }),
    (error: unknown) => error instanceof ShopperDealError && error.code === 'ask_chat_cap',
  );
  assert.equal(repo.rows.some((row) => row.chatId === 'brand-new'), false);
  assert.equal(repo.rows.find((row) => row.userId === 'shopper-2')?.title, 'Other shopper');

  const blocked = await handlePutAskChats(
    putRequest({ chats: [chat({ id: 'handler-new', title: 'No' })] }),
    deps(repo),
  );
  assert.equal(blocked.status, 409);
  assert.equal(blocked.headers.get('cache-control'), 'private, no-store');
  const body = await blocked.json() as { success: boolean; error: { code: string } };
  assert.equal(body.success, false);
  assert.equal(body.error.code, 'ask_chat_cap');
});

test('list pages keep every chat, including rows past 1000', async () => {
  assert.equal(ASK_CHAT_PAGE_DEFAULT, 100);
  assert.equal(ASK_CHAT_PAGE_MAX, 100);
  const repo = memoryRepo();
  const base = Date.parse('2026-06-01T00:00:00.000Z');
  const total = 1001;
  for (let index = 0; index < total; index += 1) {
    repo.rows.push(storedRow(
      'shopper-1',
      `c${String(index).padStart(4, '0')}`,
      new Date(base + index * 1000).toISOString(),
    ));
  }
  const oldest = '2026-01-01T00:00:00.000Z';
  repo.rows.push(storedRow('shopper-1', 'tie-a', oldest));
  repo.rows.push(storedRow('shopper-1', 'tie-m', oldest));
  repo.rows.push(storedRow('shopper-1', 'tie-z', oldest));

  const seen: string[] = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    const page = await listAskChats('shopper-1', { repo, now: NOW }, {
      limit: 100,
      cursor: cursor ? parseAskChatCursor(cursor) : null,
    });
    assert.ok(page.chats.length <= 100);
    assert.equal(page.hasMore, page.nextCursor != null);
    seen.push(...page.chats.map((item) => item.id));
    cursor = page.nextCursor;
    pages += 1;
    assert.ok(pages < 20);
  } while (cursor);

  assert.equal(seen.length, total + 3);
  assert.equal(new Set(seen).size, seen.length);
  assert.equal(seen[0], 'c1000');
  assert.equal(seen.at(-1), 'tie-z');
  assert.deepEqual(seen.slice(-3), ['tie-a', 'tie-m', 'tie-z']);

  const first = await handleGetAskChats(
    new Request('https://api.drevvy.com/api/consumer/ask-chats?limit=1'),
    deps(repo),
  );
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('cache-control'), 'private, no-store');
  const payload = await first.json() as {
    success: boolean;
    data: { chats: { id: string }[]; nextCursor: string; hasMore: boolean };
  };
  assert.equal(payload.success, true);
  assert.equal(payload.data.chats.length, 1);
  assert.equal(payload.data.chats[0]?.id, 'c1000');
  assert.equal(payload.data.hasMore, true);
  const second = await handleGetAskChats(
    new Request(`https://api.drevvy.com/api/consumer/ask-chats?limit=1&cursor=${payload.data.nextCursor}`),
    deps(repo),
  );
  const next = await second.json() as { data: { chats: { id: string }[] } };
  assert.equal(next.data.chats[0]?.id, 'c0999');

  const invalid = await handleGetAskChats(
    new Request('https://api.drevvy.com/api/consumer/ask-chats?limit=101'),
    deps(closedRepo()),
  );
  assert.equal(invalid.status, 400);
  assert.equal(invalid.headers.get('cache-control'), 'private, no-store');
});

test('a poisoned future modifiedAt still pages to the older chat', async () => {
  const repo = memoryRepo();
  repo.rows.push(storedRow('shopper-1', 'future', FUTURE, { title: 'Future' }));
  repo.rows.push(storedRow('shopper-1', 'older', LATER, { title: 'Older' }));
  const page = await listAskChats('shopper-1', { repo, now: NOW }, { limit: 1 });
  assert.equal(page.chats[0]?.id, 'future');
  assert.equal(page.chats[0]?.modifiedAt, NOW.toISOString());
  assert.equal(page.hasMore, true);
  const next = await listAskChats('shopper-1', { repo, now: NOW }, {
    limit: 1,
    cursor: parseAskChatCursor(page.nextCursor),
  });
  assert.equal(next.chats[0]?.id, 'older');
  assert.equal(next.hasMore, false);
  assert.equal(repo.rows[0]?.modifiedAt, FUTURE);
});

test('the page filter selects older rows and the next chat id on a tie', () => {
  const cursor = { modifiedAt: LATER, id: 'm' };
  const filter = askChatKeysetOrFilter(cursor);
  assert.match(filter, /modified_at\.lt\./);
  assert.match(filter, /modified_at\.eq\./);
  assert.match(filter, /chat_id\.gt\./);
  assert.equal(filter.includes('chat_id.lt'), false);
  assert.match(filter, /"m"/);
  const rows = [
    { modifiedAt: NOW.toISOString(), chatId: 'a' },
    { modifiedAt: LATER, chatId: 'a' },
    { modifiedAt: LATER, chatId: 'm' },
    { modifiedAt: LATER, chatId: 'z' },
    { modifiedAt: EARLIER, chatId: 'b' },
  ];
  assert.deepEqual(
    rows.filter((row) => isBeyondAskChatCursor(row, cursor)).map((row) => row.chatId),
    ['z', 'b'],
  );
});

test('ask chat reads and writes are rate limited before the chat is stored', async () => {
  assert.equal(ASK_CHAT_READ_PER_MINUTE, 60);
  assert.equal(ASK_CHAT_WRITE_PER_MINUTE, 30);
  assert.equal(ASK_CHAT_DELETE_PER_MINUTE, 30);
  const read = askChatLimitWindows('shopper-1', 'read');
  const write = askChatLimitWindows('shopper-1', 'write');
  const remove = askChatLimitWindows('shopper-1', 'delete');
  for (const windows of [read, write, remove]) {
    assert.equal(windows.length, 1);
    assert.equal(windows[0]?.windowMs, 60_000);
    assert.equal(windows[0]?.bucket.endsWith(':m'), true);
    assert.equal(windows.some((window) => window.bucket.endsWith(':d')), false);
    for (const window of windows) {
      assert.equal(window.bucket.length >= 8 && window.bucket.length <= 180, true);
      assert.equal(window.bucket.includes('shopper-1'), false);
    }
  }
  assert.notEqual(read[0]?.bucket, write[0]?.bucket);
  assert.notEqual(write[0]?.bucket, remove[0]?.bucket);
  assert.notEqual(read[0]?.bucket, askChatLimitWindows('shopper-2', 'read')[0]?.bucket);

  const repo = memoryRepo();
  const store = new MemoryRateLimitStore();
  const handlers = deps(repo);
  handlers.limits.store = store;
  for (let index = 0; index < ASK_CHAT_WRITE_PER_MINUTE; index += 1) {
    const response = await handlePutAskChats(
      putRequest({ chats: [chat({ title: `save ${index}` })] }),
      handlers,
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
  }
  const blocked = await handlePutAskChats(
    putRequest({ chats: [chat({ title: 'too fast' })] }),
    handlers,
  );
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get('cache-control'), 'private, no-store');
  const body = await blocked.json() as { success: boolean; error: { code: string; message: string } };
  assert.equal(body.error.code, 'rate_limited');
  assert.equal(body.error.message, ASK_CHAT_MINUTE_COPY);
  assert.equal(repo.rows[0]?.title, `save ${ASK_CHAT_WRITE_PER_MINUTE - 1}`);

  const dayStore = new MemoryRateLimitStore();
  const nowMs = Date.parse('2026-12-15T12:00:00.000Z');
  const dayHits: string[] = [];
  const denyingDay: RateLimitStore = {
    async hit(bucket, windowStartMs, windowMs, limit) {
      dayHits.push(bucket);
      const denied = bucket.endsWith(':d');
      return {
        allowed: !denied,
        count: denied ? limit + 1 : 1,
        limit,
        remaining: denied ? 0 : limit - 1,
        resetAtMs: windowStartMs + windowMs,
      };
    },
  };
  await enforceAskChatLimit({
    userId: 'shopper-day',
    kind: 'write',
    nowMs,
    store: denyingDay,
    env: { NODE_ENV: 'test' },
  });
  assert.equal(dayHits.some((bucket) => bucket.endsWith(':d')), false);
  await enforceAskChatLimit({
    userId: 'shopper-day',
    kind: 'write',
    nowMs: nowMs + 60_000,
    store: dayStore,
    env: { NODE_ENV: 'test' },
  });

  const failing: RateLimitStore = {
    async hit() {
      throw new Error('down');
    },
  };
  const paused = await handleGetAskChats(new Request('https://api.drevvy.com/api/consumer/ask-chats'), {
    repo: closedRepo(),
    now: NOW,
    requireAuth: async () => ({ userId: 'shopper-1' }),
    limits: { store: failing, nowMs: NOW.getTime(), env: { NODE_ENV: 'production' } },
  });
  assert.equal(paused.status, 503);
  assert.equal(paused.headers.get('cache-control'), 'private, no-store');
  const pausedBody = await paused.json() as { error: { code: string } };
  assert.equal(pausedBody.error.code, 'rate_limit_unavailable');
});

test('the ask-chat guard migration caps rows, keeps tombstones, and revokes extra grants', async () => {
  const sql = readFileSync(
    join(HERE, '../../../../../supabase/migrations/20261216170000_shopper_ask_chats_hardening.sql'),
    'utf8',
  );
  const applied = readFileSync(
    join(HERE, '../../../../../supabase/migrations/20261215230000_shopper_ask_chats.sql'),
    'utf8',
  );
  assert.match(sql, /NOT APPLIED/);
  assert.match(sql, /Do not run this file/);
  assert.match(sql, /ASK_CHAT_ACCOUNT_CAP = 500/);
  assert.match(sql, /if existing_count >= 500 then/);
  assert.match(sql, /shopper ask chat cap reached/);
  assert.match(sql, /deleted shopper ask chat cannot be restored/);
  assert.match(sql, /shopper ask chat timestamp is not valid/);
  assert.match(sql, /timestamptz '2024-01-01T00:00:00Z'/);
  assert.match(sql, /revoke truncate, references, trigger on public\.shopper_ask_chats from authenticated/);
  assert.match(sql, /set search_path = ''/);
  assert.equal(/security definer/i.test(sql), false);
  assert.match(applied, /grant select, insert, update, delete on public\.shopper_ask_chats to authenticated/);
  assert.equal(applied.includes('shopper_ask_chats_guard'), false);

  const db = new PGlite();
  await db.exec(`
    create role anon nologin;
    create role authenticated nologin;
    create role service_role nologin;
    create schema if not exists auth;
    create table auth.users (id uuid primary key);
    create or replace function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;
  `);
  await db.exec(applied);
  await db.exec(`
    grant truncate, references, trigger on public.shopper_ask_chats to authenticated;
  `);
  await db.exec(sql);

  const privilege = async (name: string) => {
    const result = await db.query<{ allowed: boolean }>(
      `select has_table_privilege('authenticated', 'public.shopper_ask_chats', $1) as allowed`,
      [name],
    );
    return result.rows[0]?.allowed;
  };
  assert.equal(await privilege('SELECT'), true);
  assert.equal(await privilege('INSERT'), true);
  assert.equal(await privilege('UPDATE'), true);
  assert.equal(await privilege('DELETE'), true);
  assert.equal(await privilege('TRUNCATE'), false);
  assert.equal(await privilege('REFERENCES'), false);
  assert.equal(await privilege('TRIGGER'), false);

  await db.query(`insert into auth.users (id) values ($1)`, [SHOPPER]);
  await db.exec(`
    insert into public.shopper_ask_chats (
      user_id, chat_id, title, messages, updated_at, modified_at
    )
    select
      '${SHOPPER}',
      'chat-' || g::text,
      'Chat',
      '[]'::jsonb,
      timestamptz '2026-12-15T18:00:00Z',
      timestamptz '2026-12-15T18:00:00Z'
    from generate_series(1, 500) as g
  `);
  const full = await db.query<{ count: number }>(
    `select count(*)::int as count from public.shopper_ask_chats where user_id = $1`,
    [SHOPPER],
  );
  assert.equal(full.rows[0]?.count, 500);

  await assert.rejects(
    () => db.query(
      `insert into public.shopper_ask_chats (
        user_id, chat_id, title, messages, updated_at, modified_at
      ) values ($1, 'chat-501', 'Chat', '[]'::jsonb, timestamptz '2026-12-15T18:00:00Z', timestamptz '2026-12-15T18:00:00Z')`,
      [SHOPPER],
    ),
    (error: unknown) => error instanceof Error && error.message.includes('shopper ask chat cap reached'),
  );

  await db.query(
    `update public.shopper_ask_chats
     set title = 'Renamed', modified_at = timestamptz '2026-12-15T19:00:00Z'
     where user_id = $1 and chat_id = 'chat-1'`,
    [SHOPPER],
  );
  const renamed = await db.query<{ title: string }>(
    `select title from public.shopper_ask_chats where user_id = $1 and chat_id = 'chat-1'`,
    [SHOPPER],
  );
  assert.equal(renamed.rows[0]?.title, 'Renamed');

  const clamped = await db.query<{ modified_at: string; updated_at: string }>(
    `insert into public.shopper_ask_chats (
      user_id, chat_id, title, messages, updated_at, modified_at
    ) values (
      $1, 'chat-1', 'Future', '[]'::jsonb,
      timestamptz '9999-12-31T23:59:59Z',
      timestamptz '9999-12-31T23:59:59Z'
    )
    on conflict (user_id, chat_id) do update
    set title = excluded.title,
        updated_at = excluded.updated_at,
        modified_at = excluded.modified_at
    returning modified_at::text, updated_at::text`,
    [SHOPPER],
  );
  assert.equal(String(clamped.rows[0]?.modified_at).includes('9999'), false);
  assert.equal(String(clamped.rows[0]?.updated_at).includes('9999'), false);

  await assert.rejects(
    () => db.query(
      `update public.shopper_ask_chats
       set modified_at = timestamptz '1999-01-01T00:00:00Z'
       where user_id = $1 and chat_id = 'chat-2'`,
      [SHOPPER],
    ),
    (error: unknown) => error instanceof Error && error.message.includes('shopper ask chat timestamp is not valid'),
  );

  await db.query(
    `update public.shopper_ask_chats
     set title = 'Kept', deleted_at = timestamptz '2026-12-15T20:00:00Z',
         modified_at = timestamptz '2026-12-15T20:00:00Z'
     where user_id = $1 and chat_id = 'chat-2'`,
    [SHOPPER],
  );
  await assert.rejects(
    () => db.query(
      `update public.shopper_ask_chats
       set title = 'Back', deleted_at = null, modified_at = timestamptz '9999-12-31T23:59:59Z'
       where user_id = $1 and chat_id = 'chat-2'`,
      [SHOPPER],
    ),
    (error: unknown) => error instanceof Error && error.message.includes('deleted shopper ask chat cannot be restored'),
  );
  await db.query(
    `update public.shopper_ask_chats
     set title = 'Changed',
         deleted_at = timestamptz '2026-12-15T21:00:00Z',
         modified_at = timestamptz '9999-12-31T23:59:59Z'
     where user_id = $1 and chat_id = 'chat-2'`,
    [SHOPPER],
  );
  const kept = await db.query<{ title: string; deleted_at: string | null; modified_at: string }>(
    `select title, deleted_at::text, modified_at::text
     from public.shopper_ask_chats where user_id = $1 and chat_id = 'chat-2'`,
    [SHOPPER],
  );
  assert.equal(kept.rows[0]?.title, 'Kept');
  assert.equal(kept.rows[0]?.deleted_at == null, false);
  assert.equal(String(kept.rows[0]?.modified_at).includes('9999'), false);
  const after = await db.query<{ count: number }>(
    `select count(*)::int as count from public.shopper_ask_chats where user_id = $1`,
    [SHOPPER],
  );
  assert.equal(Number(after.rows[0]?.count), 500);
});
