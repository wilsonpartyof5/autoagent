import assert from 'node:assert/strict';
import test from 'node:test';

import { formatDuration, latestCompletedReplyMinutes, slaChip } from './format';
import type { ConversationStage, ThreadMessage } from './types';

const OPENED = '2026-12-12T17:00:00.000Z';
const FIRST_REPLY = '2026-12-12T17:26:00.000Z';
const FOLLOW_UP = '2026-12-12T22:42:00.000Z';
const LATEST_REPLY = '2026-12-13T02:41:00.000Z';
const NOW = new Date('2026-12-13T03:00:00.000Z');

function message(
  id: string,
  author: ThreadMessage['author'],
  sentAt: string,
): ThreadMessage {
  return { id, author, kind: author === 'drevvy' ? 'opener' : 'chat', body: id, sentAt };
}

function thread(
  messages: ThreadMessage[],
  stage: ConversationStage = 'in_conversation',
) {
  return {
    openedAt: OPENED,
    firstReplyAt: FIRST_REPLY,
    replyDueAt: '2026-12-12T18:00:00.000Z',
    stage,
    messages,
  };
}

test('a single dealer reply keeps the first-reply delta', () => {
  const single = thread([
    message('open', 'drevvy', OPENED),
    message('reply', 'salesperson', '2026-12-12T17:40:00.000Z'),
    message('numbers', 'salesperson', '2026-12-12T18:10:00.000Z'),
  ]);
  assert.equal(latestCompletedReplyMinutes(single), 26);
  assert.equal(slaChip(single, NOW).label, 'Replied in 26m');
  assert.equal(slaChip(single, NOW).tone, 'replied');
});

test('a later shopper turn uses that turn, not the original first reply', () => {
  const multi = thread([
    message('open', 'drevvy', OPENED),
    message('first', 'salesperson', FIRST_REPLY),
    message('shopper', 'shopper', FOLLOW_UP),
    message('latest', 'salesperson', LATEST_REPLY),
  ]);
  const minutes = (Date.parse(LATEST_REPLY) - Date.parse(FOLLOW_UP)) / 60_000;
  assert.equal(minutes, 239);
  assert.equal(latestCompletedReplyMinutes(multi), 239);
  assert.equal(slaChip(multi, NOW).label, `Replied in ${formatDuration(239)}`);
  assert.equal(slaChip(multi, NOW).label, 'Replied in 4h');
  assert.notEqual(slaChip(multi, NOW).label, 'Replied in 26m');
});

test('an earlier follow-up does not hide the latest completed turn', () => {
  const multi = thread([
    message('open', 'drevvy', OPENED),
    message('first', 'salesperson', FIRST_REPLY),
    message('shopper-a', 'shopper', '2026-12-12T18:00:00.000Z'),
    message('dealer-a', 'salesperson', '2026-12-12T18:10:00.000Z'),
    message('shopper-b', 'shopper', FOLLOW_UP),
    message('dealer-b', 'salesperson', LATEST_REPLY),
  ]);
  assert.equal(latestCompletedReplyMinutes(multi), 239);
  assert.equal(slaChip(multi, NOW).label, 'Replied in 4h');
});
