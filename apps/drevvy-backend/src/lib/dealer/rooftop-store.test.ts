import assert from 'node:assert/strict';
import test from 'node:test';

import type { SupabaseClient } from '@supabase/supabase-js';

import {
  loadOnboardedRooftops,
  OnboardedRooftopDirectoryError,
  resetOnboardedRooftopMemoForTests,
  ROOFTOP_DIRECTORY_TTL_MS,
  ROOFTOP_LOOKUP_BATCH,
} from './rooftop-store';

type DirectoryCall = { table: string; ids?: string[] };

function directoryClient(input: {
  memberships: string[];
  dealerships: Array<Record<string, unknown>>;
  membershipError?: string;
  dealershipError?: string;
  calls: DirectoryCall[];
  holdDealerships?: Promise<void>;
}) {
  return {
    from(table: string) {
      input.calls.push({ table });
      if (table === 'user_dealerships') {
        return {
          select() {
            return {
              order() {
                return {
                  range(from: number, to: number) {
                    if (input.membershipError) {
                      return Promise.resolve({ data: null, error: { message: input.membershipError } });
                    }
                    const slice = input.memberships.slice(from, to + 1);
                    return Promise.resolve({
                      data: slice.map((id) => ({ dealership_id: id })),
                      error: null,
                    });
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
            in(_column: string, ids: string[]) {
              const call = input.calls[input.calls.length - 1];
              if (call) call.ids = ids;
              return {
                limit(count: number) {
                  assert.equal(count, ids.length);
                  const finish = () => {
                    if (input.dealershipError) {
                      return { data: null, error: { message: input.dealershipError } };
                    }
                    return {
                      data: input.dealerships.filter((row) => ids.includes(String(row.id))),
                      error: null,
                    };
                  };
                  if (input.holdDealerships) return input.holdDealerships.then(finish);
                  return Promise.resolve(finish());
                },
              };
            },
          };
        },
      };
    },
  };
}

test('onboarded rooftops are chunked, memoized for 60 seconds, and fail loudly', async () => {
  resetOnboardedRooftopMemoForTests();
  assert.equal(ROOFTOP_DIRECTORY_TTL_MS, 60_000);
  assert.equal(ROOFTOP_LOOKUP_BATCH, 100);

  const memberships = Array.from({ length: ROOFTOP_LOOKUP_BATCH + 20 }, (_, index) => `roof-${index}`);
  const dealerships = memberships.map((id) => ({
    id,
    name: `Dealer ${id}`,
    marketcheck_dealer_id: '1038994',
    marketcheck_website_url: 'https://dealer.example',
  }));
  const calls: DirectoryCall[] = [];
  let release: () => void = () => undefined;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const supabase = directoryClient({
    memberships,
    dealerships,
    calls,
    holdDealerships: hold,
  });

  const pending = loadOnboardedRooftops(supabase as unknown as SupabaseClient, {
    nowMs: 1_000,
    bypassMemo: true,
  });
  for (let attempt = 0; attempt < 5; attempt += 1) await Promise.resolve();
  const dealershipCalls = calls.filter((call) => call.table === 'dealerships');
  assert.equal(dealershipCalls.length, 2);
  assert.deepEqual(dealershipCalls.map((call) => call.ids?.length), [ROOFTOP_LOOKUP_BATCH, 20]);
  release();
  const loaded = await pending;
  assert.equal(loaded.length, memberships.length);
  assert.equal(loaded[0]?.marketcheckDealerId, '1038994');

  const memoCalls: DirectoryCall[] = [];
  const memoClient = directoryClient({ memberships: ['roof-1'], dealerships: [{
    id: 'roof-1',
    name: 'North',
    marketcheck_dealer_id: null,
    marketcheck_website_url: null,
  }], calls: memoCalls });
  const first = await loadOnboardedRooftops(memoClient as unknown as SupabaseClient, { nowMs: 5_000 });
  const second = await loadOnboardedRooftops(memoClient as unknown as SupabaseClient, { nowMs: 5_000 + 59_000 });
  assert.equal(memoCalls.filter((call) => call.table === 'user_dealerships').length, 1);
  assert.equal(second[0]?.id, first[0]?.id);
  assert.notEqual(second, first);

  const third = await loadOnboardedRooftops(memoClient as unknown as SupabaseClient, { nowMs: 5_000 + 60_000 });
  assert.equal(memoCalls.filter((call) => call.table === 'user_dealerships').length, 2);
  assert.equal(third[0]?.name, 'North');

  await loadOnboardedRooftops(memoClient as unknown as SupabaseClient, {
    nowMs: 5_000 + 60_000,
    bypassMemo: true,
  });
  assert.equal(memoCalls.filter((call) => call.table === 'user_dealerships').length, 3);

  resetOnboardedRooftopMemoForTests();
  await loadOnboardedRooftops(memoClient as unknown as SupabaseClient, { nowMs: 5_000 });
  assert.equal(memoCalls.filter((call) => call.table === 'user_dealerships').length, 4);

  const failingCalls: DirectoryCall[] = [];
  const failing = directoryClient({
    memberships: ['roof-1'],
    dealerships: [],
    membershipError: 'connection refused',
    calls: failingCalls,
  });
  await assert.rejects(
    () => loadOnboardedRooftops(failing as unknown as SupabaseClient, { bypassMemo: true }),
    (error: unknown) => error instanceof OnboardedRooftopDirectoryError
      && error.message === 'connection refused',
  );

  const dealershipDown = directoryClient({
    memberships: ['roof-1'],
    dealerships: [],
    dealershipError: 'dealerships unavailable',
    calls: [],
  });
  await assert.rejects(
    () => loadOnboardedRooftops(dealershipDown as unknown as SupabaseClient, { bypassMemo: true }),
    (error: unknown) => error instanceof OnboardedRooftopDirectoryError
      && /dealerships unavailable/.test(error.message),
  );
  resetOnboardedRooftopMemoForTests();
});
