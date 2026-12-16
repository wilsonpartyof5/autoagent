import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { ShopperDealError } from './deals';
import {
  ASK_CHAT_BODY_MAX_BYTES,
  ASK_CHAT_MESSAGE_MAX,
  ASK_CHAT_TITLE_FALLBACK,
  assertAskChatBodyBytes,
  deleteAskChat,
  handleDeleteAskChat,
  handleGetAskChats,
  handlePutAskChats,
  listAskChats,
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
    async list(userId) {
      return rows.filter((row) => row.userId === userId);
    },
    async find(userId, chatId) {
      return rows.find((row) => row.userId === userId && row.chatId === chatId) ?? null;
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
  return { list: fail, find: fail, save: fail };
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
