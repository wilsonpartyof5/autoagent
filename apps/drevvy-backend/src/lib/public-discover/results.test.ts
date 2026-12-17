import assert from 'node:assert/strict';
import test from 'node:test';

import { discoverResultWindow } from './results';

test('a short page still has a next page when total and total_pages say so', () => {
  const window = discoverResultWindow({ found: 426, returned: 3, page: 1, pageSize: 10 });
  assert.equal(window.total, 426);
  assert.equal(window.totalPages, 10);
  assert.equal(window.hasNextPage, true);
  assert.equal(window.title, 'Showing 100 of 426');
});

test('page 2 of a capped search has a next page even when this page is short', () => {
  const window = discoverResultWindow({ found: 426, returned: 4, page: 2, pageSize: 10 });
  assert.equal(window.totalPages, 10);
  assert.equal(window.hasNextPage, true);
});

test('the last reachable page has no next page even when the search total is larger', () => {
  const window = discoverResultWindow({ found: 426, returned: 3, page: 10, pageSize: 10 });
  assert.equal(window.totalPages, 10);
  assert.equal(window.reachable, 100);
  assert.equal(window.hasNextPage, false);
});

test('a partial last page has no next page', () => {
  const first = discoverResultWindow({ found: 15, returned: 3, page: 1, pageSize: 10 });
  const last = discoverResultWindow({ found: 15, returned: 5, page: 2, pageSize: 10 });
  assert.equal(first.totalPages, 2);
  assert.equal(first.hasNextPage, true);
  assert.equal(last.hasNextPage, false);
});

test('an empty search has no next page', () => {
  const window = discoverResultWindow({ found: 0, returned: 0, page: 1, pageSize: 10 });
  assert.equal(window.total, 0);
  assert.equal(window.totalPages, 1);
  assert.equal(window.hasNextPage, false);
  assert.equal(window.title, '0 cars');
});
