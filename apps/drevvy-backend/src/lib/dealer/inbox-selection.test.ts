import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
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
