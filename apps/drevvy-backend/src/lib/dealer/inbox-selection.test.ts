import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

import {
  deskFilterHref,
  deskStateAfterStageChange,
  deskThreadRows,
  filterAfterThreadOpen,
  inboxHref,
  inboxTabCount,
  mergeInboxItems,
  nextInboxSelection,
  readConversationDetail,
  threadHref,
  visibleConversationId,
} from './inbox-selection';
import type { ConversationDetail, ConversationStage, InboxItem } from './types';

test('opening a different row drops the thread that was on screen', () => {
  const next = nextInboxSelection({
    openId: 'deal-b',
    currentId: 'deal-a',
    previewId: 'deal-a',
  });
  assert.equal(next.activeId, 'deal-b');
  assert.equal(next.visibleId, null);
  assert.equal(visibleConversationId(next.activeId, 'deal-a'), null);
});

test('opening the preview keeps that thread and still targets its lead URL', () => {
  const next = nextInboxSelection({
    openId: 'deal-a',
    currentId: 'deal-a',
    previewId: 'deal-a',
  });
  assert.deepEqual(next, { activeId: 'deal-a', visibleId: 'deal-a' });
  assert.equal(visibleConversationId('deal-a', 'deal-a'), 'deal-a');
  assert.equal(threadHref('deal-a'), '/dealer/leads/deal-a');
});

test('a tab click writes filter on the current path and keeps other params', () => {
  assert.equal(
    deskFilterHref({
      pathname: '/dealer/inbox',
      search: '',
      filter: 'needs_reply',
    }),
    '/dealer/inbox?filter=needs_reply'
  );
  assert.equal(
    deskFilterHref({
      pathname: '/dealer/inbox',
      search: '?roof=lakeside',
      filter: 'in_chat',
    }),
    '/dealer/inbox?roof=lakeside&filter=in_chat'
  );
  assert.equal(
    deskFilterHref({
      pathname: '/dealer/leads/deal-a',
      search: '?filter=needs_reply&roof=lakeside',
      filter: 'all',
    }),
    '/dealer/leads/deal-a?filter=all&roof=lakeside'
  );
  assert.equal(
    deskFilterHref({
      pathname: '/dealer/leads/deal%2Fa',
      search: '?filter=in_chat',
      filter: 'needs_reply',
    }),
    '/dealer/leads/deal%2Fa?filter=needs_reply'
  );
  assert.equal(
    deskFilterHref({
      pathname: '/dealer/leads/deal-a',
      search: '?filter=all',
      filter: 'nope',
    }),
    '/dealer/leads/deal-a?filter=all'
  );
});

test('a lead with no filter uses the same bucket rule as the inbox', () => {
  const waiting = { needsReply: true, stage: 'in_conversation' as const };
  const chatting = { needsReply: false, stage: 'in_conversation' as const };
  const closed = { needsReply: false, stage: 'closed' as const };
  assert.equal(filterAfterThreadOpen(null, null), 'needs_reply');
  assert.equal(filterAfterThreadOpen(null, waiting), 'needs_reply');
  assert.equal(filterAfterThreadOpen(null, chatting), 'in_chat');
  assert.equal(filterAfterThreadOpen(null, closed), 'all');
  assert.equal(filterAfterThreadOpen('needs_reply', chatting), 'needs_reply');
  assert.equal(filterAfterThreadOpen('all', waiting), 'all');
});

test('All stays selected when a thread from another bucket is opened', () => {
  const needsReply = { needsReply: true, stage: 'new_request' as const };
  const inChat = { needsReply: false, stage: 'in_conversation' as const };
  assert.equal(filterAfterThreadOpen('all', needsReply), 'all');
  assert.equal(filterAfterThreadOpen('all', inChat), 'all');
  assert.equal(threadHref('deal-b', 'all'), '/dealer/leads/deal-b?filter=all');
  assert.equal(inboxHref('all'), '/dealer/inbox?filter=all');
  assert.equal(filterAfterThreadOpen('in_chat', needsReply), 'in_chat');
  assert.equal(filterAfterThreadOpen(null, needsReply), 'needs_reply');
  assert.equal(filterAfterThreadOpen(undefined, inChat), 'in_chat');
  assert.equal(filterAfterThreadOpen('nope', needsReply), 'needs_reply');

  const desk = readFileSync(
    join(HERE, '../../components/dealer/inbox-desk.tsx'),
    'utf8'
  );
  const lead = readFileSync(
    join(HERE, '../../app/dealer/(desk)/leads/[id]/page.tsx'),
    'utf8'
  );
  assert.match(desk, /filterAfterThreadOpen\(initialFilter/);
  assert.match(desk, /threadHref\(id, filter\)/);
  assert.match(desk, /threadHref\(item\.id, filter\)/);
  assert.match(desk, /cache: 'no-store'/);
  assert.match(desk, /className="thread-label"/);
  assert.match(desk, /className="thread-meta"/);
  assert.match(desk, /<ActivityStamp iso=\{item\.lastMessageAt\} timeZone=\{item\.timeZone\} \/>/);
  assert.match(desk, /<SlaText sla=\{item\.sla\} \/>/);
  assert.match(lead, /deskFilterFromQuery/);
  assert.match(lead, /initialFilter=/);
});

function row(
  partial: Pick<InboxItem, 'id' | 'openedAt'> & Partial<InboxItem>
): InboxItem {
  return {
    shopperFirstName: 'Jo',
    shopperRef: '#1',
    rooftopId: 'roof-a',
    stage: 'new_request',
    stageLabel: 'New request',
    vehicleTitle: '2024 Toyota RAV4',
    stockNumber: 'R1',
    advertisedPriceCents: 3_000_000,
    statedPriceCents: null,
    priceDiffers: false,
    snippet: 'Asking for the out-the-door price',
    needsReply: true,
    lastMessageAt: '2026-12-16T22:18:00.000Z',
    timeZone: 'America/New_York',
    replyDueAt: '2026-12-16T23:18:00.000Z',
    sla: { label: '40m left', tone: 'waiting' },
    ...partial,
  };
}

function detail(
  partial: Pick<
    ConversationDetail,
    'id' | 'stage' | 'stageLabel' | 'needsReply'
  > &
    Partial<ConversationDetail>
): ConversationDetail {
  const stage: ConversationStage = partial.stage;
  return {
    shopperFirstName: 'Jo',
    shopperRef: '#1',
    rooftopId: 'roof-a',
    vehicle: { year: 2024, make: 'Toyota', model: 'RAV4', trim: 'XLE' },
    stockNumber: 'R1',
    advertisedPriceCents: 3_000_000,
    statedPriceCents: null,
    writtenOtdCents: null,
    openedAt: '2026-12-16T22:18:00.000Z',
    firstReplyAt: '2026-12-16T22:20:00.000Z',
    replyDueAt: '2026-12-16T23:18:00.000Z',
    messages: [],
    vehicleTitle: '2024 Toyota RAV4',
    priceDiffers: false,
    snippet: 'Here is the price',
    sla: { label: 'Replied in 2m', tone: 'replied' },
    replyTemplates: [],
    ...partial,
    stage,
  };
}

test('a reply keeps the open thread on the Needs reply tab', () => {
  const open = row({ id: 'open', openedAt: '2026-12-16T22:18:00.000Z' });
  const second = row({ id: 'second', openedAt: '2026-12-16T21:00:00.000Z' });
  const third = row({ id: 'third', openedAt: '2026-12-16T20:00:00.000Z' });
  const chatting = row({
    id: 'chatting',
    openedAt: '2026-12-16T19:00:00.000Z',
    stage: 'in_conversation',
    stageLabel: 'In conversation',
    needsReply: false,
    sla: { label: 'Replied in 8m', tone: 'replied' },
  });
  const previous = [open, second, third, chatting];
  const replied = detail({
    id: 'open',
    stage: 'in_conversation',
    stageLabel: 'In conversation',
    needsReply: false,
    openedAt: open.openedAt,
  });
  const laggingRefetch = [second, third];

  const applied = deskStateAfterStageChange(
    {
      items: previous,
      filter: 'needs_reply',
      heldThreadId: null,
      activeId: 'open',
    },
    replied,
    laggingRefetch
  );

  assert.equal(applied.filter, 'needs_reply');
  assert.equal(applied.activeId, 'open');
  assert.equal(applied.heldThreadId, 'open');
  assert.deepEqual(
    applied.items.map(item => item.id),
    ['open', 'second', 'third', 'chatting']
  );
  assert.equal(applied.items[0]?.stage, 'in_conversation');
  assert.equal(applied.items[0]?.stageLabel, 'In conversation');
  assert.equal(
    threadHref(applied.activeId, applied.filter),
    '/dealer/leads/open?filter=needs_reply'
  );

  const visible = deskThreadRows(
    applied.items,
    'all',
    applied.filter,
    applied.heldThreadId
  );
  assert.deepEqual(
    visible.map(item => item.id),
    ['open', 'second', 'third']
  );
  assert.equal(visible[0]?.stageLabel, 'In conversation');
  assert.equal(
    inboxTabCount(
      applied.items,
      'all',
      applied.filter,
      'needs_reply',
      applied.heldThreadId
    ),
    3
  );
  assert.equal(
    inboxTabCount(
      applied.items,
      'all',
      applied.filter,
      'in_chat',
      applied.heldThreadId
    ),
    2
  );

  const numbers = detail({
    id: 'open',
    stage: 'numbers_shared',
    stageLabel: 'Numbers shared',
    needsReply: false,
    openedAt: open.openedAt,
    statedPriceCents: 2_900_000,
    priceDiffers: true,
  });
  const itemized = deskStateAfterStageChange(applied, numbers, applied.items);
  assert.equal(itemized.filter, 'needs_reply');
  assert.equal(itemized.activeId, 'open');
  assert.equal(itemized.heldThreadId, 'open');
  const itemizedRows = deskThreadRows(
    itemized.items,
    'all',
    itemized.filter,
    itemized.heldThreadId
  );
  assert.equal(itemizedRows[0]?.stage, 'numbers_shared');
  assert.equal(itemizedRows[0]?.stageLabel, 'Numbers shared');
  assert.deepEqual(
    itemizedRows.map(item => item.id),
    ['open', 'second', 'third']
  );
});

test('leaving the tab drops the retained thread and All does not retarget the open row', () => {
  const open = row({
    id: 'open',
    openedAt: '2026-12-16T18:00:00.000Z',
    stage: 'in_conversation',
    stageLabel: 'In conversation',
    needsReply: false,
  });
  const newest = row({
    id: 'newest',
    openedAt: '2026-12-17T02:00:00.000Z',
    stage: 'new_request',
    needsReply: true,
  });
  const older = row({ id: 'older', openedAt: '2026-12-16T12:00:00.000Z' });
  const items = [newest, open, older];

  assert.deepEqual(
    deskThreadRows(items, 'all', 'needs_reply', null).map(item => item.id),
    ['newest', 'older']
  );
  assert.deepEqual(
    deskThreadRows(items, 'roof-a', 'needs_reply', 'open').map(item => item.id),
    ['newest', 'open', 'older']
  );

  const otherRoof = row({
    id: 'elsewhere',
    openedAt: open.openedAt,
    rooftopId: 'roof-b',
    needsReply: false,
    stage: 'in_conversation',
  });
  assert.equal(
    deskThreadRows(
      [otherRoof, ...items],
      'roof-a',
      'needs_reply',
      'elsewhere'
    ).some(item => item.id === 'elsewhere'),
    false
  );

  const onAll = deskStateAfterStageChange(
    { items, filter: 'all', heldThreadId: null, activeId: 'open' },
    detail({
      id: 'open',
      stage: 'numbers_shared',
      stageLabel: 'Numbers shared',
      needsReply: false,
      openedAt: open.openedAt,
    }),
    [
      newest,
      { ...open, stage: 'numbers_shared', stageLabel: 'Numbers shared' },
      older,
    ]
  );
  assert.equal(onAll.filter, 'all');
  assert.equal(onAll.activeId, 'open');
  assert.equal(onAll.heldThreadId, null);
  assert.equal(
    deskThreadRows(onAll.items, 'all', 'all', onAll.heldThreadId)[0]?.id,
    'newest'
  );
  assert.notEqual(onAll.activeId, 'newest');

  assert.deepEqual(
    mergeInboxItems(items, []).map(item => item.id),
    ['newest', 'open', 'older']
  );
  assert.deepEqual(
    mergeInboxItems(items, [
      newest,
      open,
      older,
      row({ id: 'added', openedAt: '2026-12-17T03:00:00.000Z' }),
    ]).map(item => item.id),
    ['newest', 'open', 'older', 'added']
  );

  const desk = readFileSync(
    join(HERE, '../../components/dealer/inbox-desk.tsx'),
    'utf8'
  );
  const inboxPage = readFileSync(
    join(HERE, '../../app/dealer/(desk)/inbox/page.tsx'),
    'utf8'
  );
  const data = readFileSync(join(HERE, 'desk-data.ts'), 'utf8');
  assert.match(desk, /deskStateAfterStageChange\(\s*deskRef\.current/);
  assert.match(desk, /deskThreadRows\(/);
  assert.match(desk, /mergeInboxItems\(prev, props\.initialItems\)/);
  assert.match(desk, /if \(value === filter\) return;/);
  assert.match(desk, /setHeldThreadId\(null\)/);
  assert.match(desk, /router\.replace\(\s*deskFilterHref\(/);
  assert.match(desk, /scroll: false/);
  assert.match(desk, /router\.push\(threadHref\(id, filter\)\)/);
  assert.match(desk, /filterAfterThreadOpen\(initialFilter, openedForFilter\.current\)/);
  assert.match(inboxPage, /previewConversation=\{desk\.preview\}/);
  assert.match(data, /item\.stage === 'numbers_shared'/);
  assert.match(data, /items\[0\]\?\.id/);
});

test('a loaded thread is shown only after it becomes the active selection', () => {
  assert.equal(visibleConversationId('deal-b', 'deal-b'), 'deal-b');
  assert.equal(visibleConversationId(null, 'deal-b'), null);
});

test('conversation payloads need an id and a message list', () => {
  assert.equal(readConversationDetail(null), null);
  assert.equal(
    readConversationDetail({ conversation: { id: 'deal-b' } }),
    null
  );
  const parsed = readConversationDetail({
    source: 'live',
    conversation: { id: 'deal-b', messages: [] },
  });
  assert.equal(parsed?.id, 'deal-b');
});
