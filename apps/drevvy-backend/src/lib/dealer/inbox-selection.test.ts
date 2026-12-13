import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

import {
  filterAfterThreadOpen,
  inboxHref,
  nextInboxSelection,
  readConversationDetail,
  threadHref,
  visibleConversationId,
} from './inbox-selection';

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

  const desk = readFileSync(join(HERE, '../../components/dealer/inbox-desk.tsx'), 'utf8');
  const lead = readFileSync(join(HERE, '../../app/dealer/(desk)/leads/[id]/page.tsx'), 'utf8');
  assert.match(desk, /filterAfterThreadOpen\(initialFilter/);
  assert.match(desk, /threadHref\(id, filter\)/);
  assert.match(desk, /threadHref\(item\.id, filter\)/);
  assert.match(desk, /cache: 'no-store'/);
  assert.match(lead, /deskFilterFromQuery/);
  assert.match(lead, /initialFilter=/);
});

test('a loaded thread is shown only after it becomes the active selection', () => {
  assert.equal(visibleConversationId('deal-b', 'deal-b'), 'deal-b');
  assert.equal(visibleConversationId(null, 'deal-b'), null);
});

test('conversation payloads need an id and a message list', () => {
  assert.equal(readConversationDetail(null), null);
  assert.equal(readConversationDetail({ conversation: { id: 'deal-b' } }), null);
  const parsed = readConversationDetail({
    source: 'live',
    conversation: { id: 'deal-b', messages: [] },
  });
  assert.equal(parsed?.id, 'deal-b');
});
