import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { DealerAuthError } from './session';
import {
  GLOBAL_CONVERSATION_COLUMNS,
  GLOBAL_DEAL_COLUMNS,
  GLOBAL_DEALERSHIP_COLUMNS,
  GLOBAL_LIFECYCLE_COLUMNS,
  GLOBAL_MESSAGE_COLUMNS,
  handleListGlobalThreads,
  handleReadGlobalThread,
  projectGlobalThread,
  projectGlobalThreads,
  toGlobalSources,
  type GlobalConversationSource,
  type GlobalMessagingDeps,
  type GlobalThreadRead,
} from './global-messaging';

const HERE = dirname(fileURLToPath(import.meta.url));

const NORTH = '11111111-1111-4111-8111-111111111111';
const SOUTH = '22222222-2222-4222-8222-222222222222';
const SENTINELS = [
  'contact-sentinel',
  'phone-sentinel',
  'last-name-sentinel',
  'address-sentinel',
  'user-sentinel',
  'Sentinel',
];

const northRow = {
  deal_id: NORTH,
  rooftop_id: 'roof-north',
  shopper_first_name: 'Dana Sentinel',
  opener: 'Dana wants your best itemized out-the-door',
  created_at: '2026-10-01T15:00:00.000Z',
  first_reply_at: null,
  stated_price_cents: null,
  dealer_marked_sold_at: null,
  otd_itemized_at: null,
  email: 'contact-sentinel',
  phone: 'phone-sentinel',
  last_name: 'last-name-sentinel',
  address: 'address-sentinel',
  consumer_user_id: 'user-sentinel',
};

const southRow = {
  deal_id: SOUTH,
  rooftop_id: 'roof-south',
  shopper_first_name: 'Miles',
  opener: 'Miles wants your best itemized out-the-door',
  created_at: '2026-10-04T15:00:00.000Z',
  first_reply_at: '2026-10-05T15:00:00.000Z',
  stated_price_cents: null,
  dealer_marked_sold_at: null,
  otd_itemized_at: null,
};

function sources(): GlobalConversationSource[] {
  return toGlobalSources({
    conversations: [northRow, southRow],
    dealerships: [
      { id: 'roof-north', name: 'North Motors' },
      { id: 'roof-south', name: 'South Motors' },
    ],
    messages: [
      {
        id: 'msg-late',
        deal_id: NORTH,
        author: 'shopper',
        body: 'What is the out-the-door total?',
        sent_at: '2026-10-03T15:00:00.000Z',
      },
      {
        id: 'msg-early',
        deal_id: NORTH,
        author: 'salesperson',
        body: 'We can share numbers.',
        sent_at: '2026-10-02T15:00:00.000Z',
      },
      {
        id: 'msg-south',
        deal_id: SOUTH,
        author: 'salesperson',
        body: 'The written total is 24000.',
        sent_at: '2026-10-05T15:00:00.000Z',
      },
    ],
    deals: [
      { id: NORTH, status: 'open' },
      { id: SOUTH, status: 'open' },
    ],
    lifecycle: [],
  });
}

function assertPrivateNoStore(response: Response) {
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
}

function assertNoSentinels(value: unknown) {
  const json = JSON.stringify(value);
  for (const sentinel of SENTINELS) {
    assert.equal(json.includes(sentinel), false, sentinel);
  }
  assert.equal(json.includes('consumer_user_id'), false);
  assert.equal(json.includes('last_name'), false);
}

function countingDeps(overrides: Partial<GlobalMessagingDeps> & Pick<GlobalMessagingDeps, 'authorize'>): {
  deps: GlobalMessagingDeps;
  reads: { list: number; detail: number };
} {
  const reads = { list: 0, detail: 0 };
  return {
    reads,
    deps: {
      listThreads: async () => {
        reads.list += 1;
        const threads = projectGlobalThreads(sources());
        return { threads, capped: false };
      },
      readThread: async (dealId) => {
        reads.detail += 1;
        const source = sources().find((row) => row.dealId === dealId);
        if (!source) return { status: 'not_found' };
        return { status: 'ok', thread: projectGlobalThread(source) };
      },
      ...overrides,
    },
  };
}

test('global thread projection keeps first name, dealership, preview, and ordered history', () => {
  const rows = sources();
  const north = projectGlobalThread(rows[0] as GlobalConversationSource);
  assert.equal(north.qa, false);
  assert.equal(north.shopperFirstName, 'Dana');
  assert.equal(north.dealershipName, 'North Motors');
  assert.equal(north.needsReply, true);
  assert.equal(north.stage, 'in_conversation');
  assert.deepEqual(north.messages.map((message) => message.id), ['msg-early', 'msg-late']);
  assert.equal(north.lastMessagePreview, 'What is the out-the-door total?');
  assert.equal(north.lastMessageAt, '2026-10-03T15:00:00.000Z');
  assertNoSentinels(north);

  const listed = projectGlobalThreads(rows);
  assert.deepEqual(listed.map((thread) => thread.dealershipName), ['South Motors', 'North Motors']);
  assert.deepEqual(listed.map((thread) => thread.shopperFirstName), ['Miles', 'Dana']);
  assert.equal(listed[0]?.needsReply, false);
  assert.equal(listed[1]?.needsReply, true);
  assertNoSentinels(listed);
});

test('qa_allowlist threads carry a QA field', () => {
  const [north] = toGlobalSources({
    conversations: [{ ...northRow, match_method: 'qa_allowlist' }],
    dealerships: [{ id: 'roof-north', name: 'North Motors' }],
    messages: [],
    deals: [{ id: NORTH, status: 'interested' }],
    lifecycle: [],
  });
  assert.ok(north);
  const thread = projectGlobalThread(north as GlobalConversationSource);
  assert.equal(thread.qa, true);
  assert.equal(thread.shopperFirstName, 'Dana');
  const desk = readFileSync(join(HERE, '../../components/dealer/global-messaging-desk.tsx'), 'utf8');
  assert.match(desk, /thread\.qa/);
  assert.match(desk, />QA</);
});

test('unauthenticated global messaging is 401 and reads no threads', async () => {
  const { deps, reads } = countingDeps({
    authorize: async () => {
      throw new DealerAuthError('Sign in is required.', 401, 'unauthorized');
    },
  });
  const request = new Request('https://desk.example/api/dealer/v1/global/threads');
  const listed = await handleListGlobalThreads(request, deps);
  assert.equal(listed.status, 401);
  assertPrivateNoStore(listed);
  const body = await listed.json() as { error: string };
  assert.equal(body.error, 'unauthorized');
  assert.equal(reads.list, 0);
  assert.equal(reads.detail, 0);

  const detail = await handleReadGlobalThread(request, NORTH, deps);
  assert.equal(detail.status, 401);
  assertPrivateNoStore(detail);
  assert.equal(reads.list, 0);
  assert.equal(reads.detail, 0);
});

test('a non-admin dealer gets 403 and no rows', async () => {
  const { deps, reads } = countingDeps({
    authorize: async () => {
      throw new DealerAuthError('Platform admin access is required.', 403, 'forbidden');
    },
  });
  const request = new Request('https://desk.example/api/dealer/v1/global/threads');
  const listed = await handleListGlobalThreads(request, deps);
  assert.equal(listed.status, 403);
  assertPrivateNoStore(listed);
  const body = await listed.json() as { error: string; threads?: unknown };
  assert.equal(body.error, 'forbidden');
  assert.equal(body.threads, undefined);
  assert.equal(reads.list, 0);

  const detail = await handleReadGlobalThread(request, NORTH, deps);
  assert.equal(detail.status, 403);
  assertPrivateNoStore(detail);
  const detailBody = await detail.json() as { thread?: unknown };
  assert.equal(detailBody.thread, undefined);
  assert.equal(reads.detail, 0);
});

test('a platform admin sees threads from more than one dealership', async () => {
  const { deps, reads } = countingDeps({
    authorize: async () => ({ userId: 'fixture-admin' }),
  });
  const request = new Request('https://desk.example/api/dealer/v1/global/threads');
  const listed = await handleListGlobalThreads(request, deps);
  assert.equal(listed.status, 200);
  assertPrivateNoStore(listed);
  const body = await listed.json() as {
    source: string;
    threads: Array<{ dealershipName: string; shopperFirstName: string }>;
  };
  assert.equal(body.source, 'live');
  assert.deepEqual(body.threads.map((thread) => thread.dealershipName), ['South Motors', 'North Motors']);
  assert.deepEqual(body.threads.map((thread) => thread.shopperFirstName), ['Miles', 'Dana']);
  assertNoSentinels(body);
  assert.equal(reads.list, 1);

  const detail = await handleReadGlobalThread(request, NORTH, deps);
  assert.equal(detail.status, 200);
  assertPrivateNoStore(detail);
  const thread = await detail.json() as {
    thread: { messages: Array<{ id: string; body: string }>; shopperFirstName: string };
  };
  assert.equal(thread.thread.shopperFirstName, 'Dana');
  assert.deepEqual(thread.thread.messages.map((message) => message.id), ['msg-early', 'msg-late']);
  assertNoSentinels(thread);
  assert.equal(reads.detail, 1);
});

test('global messaging selects no shopper contact columns and checks admin before the read', () => {
  const columns = [
    GLOBAL_CONVERSATION_COLUMNS,
    GLOBAL_MESSAGE_COLUMNS,
    GLOBAL_DEALERSHIP_COLUMNS,
    GLOBAL_DEAL_COLUMNS,
    GLOBAL_LIFECYCLE_COLUMNS,
  ].join('\n');
  for (const forbidden of ['email', 'phone', 'address', 'last_name', 'consumer_user_id', 'zip']) {
    assert.equal(columns.includes(forbidden), false, forbidden);
  }

  const source = readFileSync(join(HERE, 'global-messaging.ts'), 'utf8');
  const listHandler = source.slice(
    source.indexOf('export async function handleListGlobalThreads'),
    source.indexOf('export async function handleReadGlobalThread'),
  );
  assert.ok(listHandler.indexOf('authorize') >= 0);
  assert.ok(listHandler.indexOf('authorize') < listHandler.indexOf('listThreads'));
  const pageLoader = source.slice(source.indexOf('export async function loadGlobalThreadListForCurrentAdmin'));
  assert.ok(pageLoader.indexOf('requirePlatformAdminApi') < pageLoader.indexOf('readGlobalThreadSummaries'));
  assert.match(source, /platform_role/);
  assert.match(source, /private, no-store/);
  assert.equal(source.includes('ADMIN_EMAILS'), false);

  const listRoute = readFileSync(join(HERE, '../../app/api/dealer/v1/global/threads/route.ts'), 'utf8');
  const detailRoute = readFileSync(join(HERE, '../../app/api/dealer/v1/global/threads/[dealId]/route.ts'), 'utf8');
  for (const route of [listRoute, detailRoute]) {
    assert.equal(route.includes('withDealerApi'), false);
    assert.equal(route.includes('dealerPreviewEnabled'), false);
    assert.equal(route.includes('export async function POST'), false);
    assert.equal(route.includes('ADMIN_EMAILS'), false);
  }

  const shell = readFileSync(join(HERE, '../../components/dealer/dealer-shell.tsx'), 'utf8');
  assert.match(shell, /platformAdmin/);
  assert.match(shell, /Global messaging/);
  assert.match(shell, /adminOnly/);

  const callback = readFileSync(join(HERE, '../../app/dealer/auth/callback/route.ts'), 'utf8');
  assert.match(callback, /userIsPlatformAdmin/);
  assert.match(callback, /rooftops.length === 0 && !platformAdmin/);
  const denied = callback.slice(callback.indexOf('rooftops.length === 0 && !platformAdmin'));
  assert.match(denied, /signOut/);

  const ask = readFileSync(join(HERE, '../shopper/ask.ts'), 'utf8');
  assert.match(ask, /dealer_account/);
  assert.match(ask, /user_dealerships/);
});

test('an invalid thread id is not found only after the admin check', async () => {
  const { deps, reads } = countingDeps({
    authorize: async () => ({ userId: 'fixture-admin' }),
    readThread: async (): Promise<GlobalThreadRead> => {
      reads.detail += 1;
      return { status: 'not_found' };
    },
  });
  const missing = await handleReadGlobalThread(
    new Request('https://desk.example/api/dealer/v1/global/threads/not-a-deal'),
    'not-a-deal',
    deps,
  );
  assert.equal(missing.status, 404);
  assertPrivateNoStore(missing);
  assert.equal(reads.detail, 0);
});
