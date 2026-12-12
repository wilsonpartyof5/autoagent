import assert from 'node:assert/strict';
import { test } from 'node:test';

import { formatLocalStamp, formatStamp } from './format';

const ISO = '2026-12-12T22:25:00.000Z';

test('UTC stamps keep the zone label', () => {
  assert.equal(formatStamp(ISO), 'Dec 12, 22:25 UTC');
  assert.equal(formatStamp('not-a-date'), '');
});

test('dealer stamps use the requested zone and omit the UTC label', () => {
  assert.equal(formatLocalStamp(ISO, 'UTC'), 'Dec 12, 22:25');
  assert.equal(formatLocalStamp(ISO, 'America/New_York'), 'Dec 12, 17:25');
  assert.equal(formatLocalStamp(ISO, 'America/Los_Angeles'), 'Dec 12, 14:25');
  assert.equal(formatLocalStamp('not-a-date', 'UTC'), '');
  assert.equal(formatLocalStamp(ISO, 'UTC').includes('UTC'), false);
});
