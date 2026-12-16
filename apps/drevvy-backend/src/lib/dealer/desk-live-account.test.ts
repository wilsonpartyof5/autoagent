import assert from 'node:assert/strict';
import test from 'node:test';

import { loadLiveRooftopProfiles, loadLiveTeamRoster } from './desk-live-account';
import { demoDealerSession } from './demo-session';
import { sessionFromUser } from './session';

const FAKE = ['Maya', 'Derek', 'Lena', 'Chris', 'Tasha', 'Omar', 'Lakeside', 'Midtown', 'Airport', '4242'];

type QueryResult = { data: unknown; error: { message: string } | null };

function fakeDb(
  respond: (call: { table: string; columns: string; column: string; values: string[] }) => QueryResult,
) {
  const calls: Array<{ table: string; columns: string; column: string; values: string[] }> = [];
  const db = {
    from(table: string) {
      const call = { table, columns: '', column: '', values: [] as string[] };
      const builder = {
        select(columns: string) {
          call.columns = columns;
          return builder;
        },
        in(column: string, values: readonly string[]) {
          call.column = column;
          call.values = [...values];
          calls.push({ ...call, values: [...call.values] });
          return builder;
        },
        limit() {
          return Promise.resolve(respond(call));
        },
      };
      return builder;
    },
  };
  return { db, calls };
}

function liveSession() {
  return sessionFromUser(
    { id: 'user-qa', email: 'qa.glass@drevvy.com' },
    [
      { id: 'roof-qa', name: 'QA Glass Desk', role: 'gm' },
      { id: 'roof-south', name: 'South Store', role: 'salesperson' },
    ],
  );
}

test('the live roster lists coworkers on the signed-in rooftops and omits emails', async () => {
  const lookedUp: string[] = [];
  const { db, calls } = fakeDb(() => ({
    data: [
      { user_id: 'user-rep', dealership_id: 'roof-south', role: 'salesperson' },
      { user_id: 'user-other', dealership_id: 'roof-other', role: 'owner' },
      { user_id: 'user-rep', dealership_id: 'roof-qa', role: 'gm' },
      { user_id: 'user-qa', dealership_id: 'roof-qa', role: 'gm' },
      { user_id: 'user-qa', dealership_id: 'roof-south', role: 'salesperson' },
    ],
    error: null,
  }));
  const roster = await loadLiveTeamRoster(liveSession(), {
    db,
    emailForUser: async (userId) => {
      lookedUp.push(userId);
      if (userId === 'user-rep') return 'rep.one@example.com';
      return 'hidden.person@example.com';
    },
  });
  assert.equal(roster.status, 'ready');
  if (roster.status !== 'ready') return;
  assert.equal(roster.truncated, false);
  assert.deepEqual(roster.people, [
    {
      key: 'user-qa',
      name: 'Qa',
      role: 'GM / General Manager',
      rooftops: 'QA Glass Desk, South Store',
      status: 'Signed in',
    },
    {
      key: 'user-rep',
      name: 'Rep',
      role: 'GM / General Manager',
      rooftops: 'QA Glass Desk, South Store',
      status: 'On the account',
    },
  ]);
  assert.deepEqual(lookedUp, ['user-rep']);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.table, 'user_dealerships');
  assert.equal(calls[0]?.columns.includes('email'), false);
  assert.deepEqual(calls[0]?.values, ['roof-qa', 'roof-south']);
  const packed = JSON.stringify(roster.people);
  assert.equal(packed.includes('@'), false);
  assert.equal(packed.includes('user-other'), false);
  for (const token of FAKE) assert.equal(packed.includes(token), false, token);
});

test('a missing coworker email becomes Teammate and a failed read stays on the signed-in person', async () => {
  const missing = fakeDb(() => ({
    data: [{ user_id: 'user-rep', dealership_id: 'roof-qa', role: 'salesperson' }],
    error: null,
  }));
  const named = await loadLiveTeamRoster(liveSession(), {
    db: missing.db,
    emailForUser: async () => 'unavailable',
  });
  assert.equal(named.status, 'ready');
  if (named.status === 'ready') {
    assert.equal(named.people.find((person) => person.key === 'user-rep')?.name, 'Teammate');
  }

  const original = console.error;
  console.error = () => {};
  try {
    const failed = await loadLiveTeamRoster(liveSession(), {
      db: fakeDb(() => ({ data: null, error: { message: 'roster down' } })).db,
      emailForUser: async () => {
        throw new Error('should not look up email');
      },
    });
    assert.deepEqual(failed, { status: 'unavailable' });
  } finally {
    console.error = original;
  }
});

test('a full membership page marks the roster as truncated', async () => {
  const data = Array.from({ length: 1000 }, () => ({
    user_id: 'user-rep',
    dealership_id: 'roof-qa',
    role: 'salesperson',
  }));
  const roster = await loadLiveTeamRoster(liveSession(), {
    db: fakeDb(() => ({ data, error: null })).db,
    emailForUser: async () => null,
  });
  assert.equal(roster.status, 'ready');
  if (roster.status !== 'ready') return;
  assert.equal(roster.truncated, true);
  assert.equal(roster.people.some((person) => person.key === 'user-rep'), true);
  assert.equal(JSON.stringify(roster.people).includes('@'), false);
});

test('demo and a live account with no rooftop do not query the roster', async () => {
  let queried = false;
  const db = fakeDb(() => {
    queried = true;
    return { data: [], error: null };
  }).db;
  const demo = await loadLiveTeamRoster(demoDealerSession(), { db, emailForUser: async () => null });
  const empty = await loadLiveTeamRoster(
    sessionFromUser({ id: 'user-qa', email: 'qa.glass@drevvy.com' }, []),
    { db, emailForUser: async () => null },
  );
  assert.deepEqual(demo, { status: 'skipped' });
  assert.deepEqual(empty, { status: 'skipped' });
  assert.equal(queried, false);
});

test('live rooftop profiles show stored website and ZIP and ignore other stores', async () => {
  const { db, calls } = fakeDb((call) => {
    if (call.table !== 'dealerships') return { data: null, error: { message: 'wrong table' } };
    return {
      data: [
        { id: 'roof-other', marketcheck_website_url: 'https://other.example', marketcheck_zip: '00000' },
        { id: 'roof-qa', marketcheck_website_url: 'https://qa.example', marketcheck_zip: '30301' },
        { id: 'roof-south', marketcheck_website_url: null, marketcheck_zip: '' },
      ],
      error: null,
    };
  });
  const loaded = await loadLiveRooftopProfiles(liveSession(), { db });
  assert.equal(loaded.status, 'ready');
  if (loaded.status !== 'ready') return;
  assert.deepEqual(loaded.rows, [
    {
      id: 'roof-qa',
      name: 'QA Glass Desk',
      role: 'GM / General Manager',
      website: 'https://qa.example',
      zip: '30301',
    },
    {
      id: 'roof-south',
      name: 'South Store',
      role: 'Salesperson',
      website: null,
      zip: null,
    },
  ]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.table, 'dealerships');
  assert.equal(calls[0]?.columns, 'id, marketcheck_website_url, marketcheck_zip');
  assert.deepEqual(calls[0]?.values, ['roof-qa', 'roof-south']);
  const packed = JSON.stringify(loaded.rows);
  assert.equal(packed.includes('other.example'), false);
  assert.equal(packed.includes('$699'), false);
  for (const token of FAKE) assert.equal(packed.includes(token), false, token);
});

test('a failed rooftop profile read keeps the session stores and no invented fees', async () => {
  const original = console.error;
  console.error = () => {};
  try {
    const loaded = await loadLiveRooftopProfiles(liveSession(), {
      db: fakeDb(() => ({ data: null, error: { message: 'profile down' } })).db,
    });
    assert.equal(loaded.status, 'unavailable');
    if (loaded.status !== 'unavailable') return;
    assert.deepEqual(loaded.rows.map((row) => row.website), [null, null]);
    assert.deepEqual(loaded.rows.map((row) => row.name), ['QA Glass Desk', 'South Store']);
  } finally {
    console.error = original;
  }
  const skipped = await loadLiveRooftopProfiles(demoDealerSession(), {
    db: fakeDb(() => ({ data: [], error: null })).db,
  });
  assert.deepEqual(skipped, { status: 'skipped' });
});
