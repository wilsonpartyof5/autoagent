import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  handleAcceptInvite,
  handleCreateInvite,
  handleDecideJoin,
  handleJoinRequest,
  type OpenInvite,
  type TeamActor,
  type TeamDeps,
  type TeamStore,
} from './team-invites-http';
import { exactDealershipWebsiteUrls, hashInviteToken, pickDealershipByDomain, samePerson } from './team-invites';
import { createAuthDirectory, createTeamStore } from './team-invites-store';
import { messagingBlockForStatus, nextSelfServeVerification } from './verification';
import { mailboxKey } from './work-email';

const HERE = dirname(fileURLToPath(import.meta.url));
const SQL = join(HERE, '../../../../../supabase/migrations/20261215133000_dealer_join_requests.sql');

const owner: TeamActor = {
  userId: 'owner-1',
  email: 'owner@rockhillgmc.com',
  rooftops: [{ id: 'roof-1', name: 'Rock Hill GMC', role: 'owner' }],
};

test('an owner gets a copyable link and a salesperson cannot invite', async () => {
  const store = memoryStore();
  const created = await handleCreateInvite(jsonRequest({
    email: 'rep@rockhillgmc.com',
    role: 'salesperson',
    dealershipId: 'roof-1',
  }), deps(owner, store));
  const body = await created.json() as { link?: string };
  assert.equal(created.status, 200);
  assert.match(body.link ?? '', /\/dealer\/invite\//);
  assert.equal(body.link?.includes('rep@'), false);
  assert.equal(store.invites[0]?.tokenHash, hashInviteToken(body.link?.split('/').pop() ?? ''));
  assert.equal(store.invites[0]?.email, 'rep@rockhillgmc.com');

  const salesperson: TeamActor = { ...owner, rooftops: [{ id: 'roof-1', role: 'salesperson' }] };
  const denied = await handleCreateInvite(jsonRequest({
    email: 'other@rockhillgmc.com',
    role: 'salesperson',
    dealershipId: 'roof-1',
  }), deps(salesperson, store));
  assert.equal(denied.status, 403);
  assert.equal(store.invites.length, 1);
});

test('accept binds the invited mailbox and leaves a different domain pending', async () => {
  const store = memoryStore();
  const created = await handleCreateInvite(jsonRequest({
    email: 'rep@other-store.com',
    role: 'salesperson',
    dealershipId: 'roof-1',
  }), deps(owner, store));
  const link = (await created.json() as { link: string }).link;
  const token = link.split('/').pop() ?? '';
  const wrong = await handleAcceptInvite(jsonRequest({ token }), deps({
    userId: 'intruder',
    email: 'intruder@rockhillgmc.com',
    rooftops: [],
  }, store));
  assert.equal(wrong.status, 404);
  assert.equal(store.members.length, 0);

  const accepted = await handleAcceptInvite(jsonRequest({ token }), deps({
    userId: 'rep-1',
    email: 'rep@other-store.com',
    rooftops: [],
  }, store));
  const body = await accepted.json() as { redirectTo?: string };
  assert.equal(accepted.status, 200);
  assert.equal(body.redirectTo, '/dealer/welcome');
  assert.equal(store.members[0]?.role, 'salesperson');
  assert.equal(store.verifications[0]?.status, 'pending');

  const again = await handleAcceptInvite(jsonRequest({ token: 'not-the-token-value-at-all' }), deps({
    userId: 'rep-1',
    email: 'rep@other-store.com',
    rooftops: [],
  }, store));
  assert.equal(again.status, 404);
});

test('a same-domain coworker can ask to join and only an owner can approve', async () => {
  const store = memoryStore();
  const coworker: TeamActor = { userId: 'rep-2', email: 'new@rockhillgmc.com', rooftops: [] };
  const mismatch = await handleJoinRequest(jsonRequest({ website: 'https://other.com' }), deps(coworker, store));
  assert.equal(mismatch.status, 400);
  assert.equal(store.joins.length, 0);

  const asked = await handleJoinRequest(jsonRequest({ website: 'https://www.rockhillgmc.com' }), deps(coworker, store));
  assert.equal(asked.status, 200);
  assert.equal(store.joins[0]?.userId, 'rep-2');

  const denied = await handleDecideJoin(jsonRequest({
    action: 'approve',
    dealershipId: 'roof-1',
  }), store.joins[0]?.id ?? '', deps({
    userId: 'rep-9',
    email: 'sales@rockhillgmc.com',
    rooftops: [{ id: 'roof-1', role: 'salesperson' }],
  }, store));
  assert.equal(denied.status, 403);
  assert.equal(store.members.length, 0);

  const approved = await handleDecideJoin(jsonRequest({
    action: 'approve',
    dealershipId: 'roof-1',
  }), store.joins[0]?.id ?? '', deps(owner, store));
  assert.equal(approved.status, 200);
  assert.equal(store.members[0]?.userId, 'rep-2');
  assert.equal(store.members[0]?.role, 'salesperson');
  assert.equal(store.verifications[0]?.status, 'verified');
});

test('invites and join requests are rate limited per account', async () => {
  const store = memoryStore();
  let invites = 0;
  const limited = deps(owner, store);
  limited.limit = async () => {
    invites += 1;
    return invites > 1 ? 'limited' : 'ok';
  };
  const first = await handleCreateInvite(jsonRequest({
    email: 'a@rockhillgmc.com',
    role: 'gm',
    dealershipId: 'roof-1',
  }), limited);
  const second = await handleCreateInvite(jsonRequest({
    email: 'b@rockhillgmc.com',
    role: 'gm',
    dealershipId: 'roof-1',
  }), limited);
  assert.equal(first.status, 200);
  assert.equal(second.status, 429);
  assert.equal(store.invites.length, 1);
});

test('a rejected owner cannot invite or accept their own mailbox back to verified', async () => {
  const store = memoryStore();
  store.verifications.push({ userId: 'owner-1', status: 'rejected' });
  const self = await handleCreateInvite(jsonRequest({
    email: 'owner@rockhillgmc.com',
    role: 'salesperson',
    dealershipId: 'roof-1',
  }), deps(owner, store));
  assert.equal(self.status, 400);
  assert.equal(store.invites.length, 0);

  const token = 'self-invite-token-value-long-enough';
  store.invites.push({
    id: 'invite-self',
    dealershipId: 'roof-1',
    dealershipName: 'Rock Hill GMC',
    email: 'owner@rockhillgmc.com',
    role: 'salesperson',
    expiresAt: '2026-12-22T00:00:00.000Z',
    tokenHash: hashInviteToken(token),
    invitedBy: 'owner-1',
    acceptedAt: null,
    revokedAt: null,
  });
  const accepted = await handleAcceptInvite(jsonRequest({ token }), deps(owner, store));
  assert.equal(accepted.status, 404);
  assert.equal(store.members.length, 0);
  assert.equal(store.verifications[0]?.status, 'rejected');
  assert.equal(messagingBlockForStatus('rejected'), 'verification_required');

  store.invites[0]!.invitedBy = 'gm-2';
  const fromSomeoneElse = await handleAcceptInvite(jsonRequest({ token }), deps(owner, store));
  const body = await fromSomeoneElse.json() as { redirectTo?: string };
  assert.equal(fromSomeoneElse.status, 200);
  assert.equal(body.redirectTo, '/dealer/welcome');
  assert.equal(store.verifications[0]?.status, 'rejected');
  assert.equal(store.members.length, 1);
});

test('a plus tag of a rejected owner cannot invite or accept their way back to verified', async () => {
  assert.equal(mailboxKey('Owner+Desk@Rockhillgmc.com'), 'owner@rockhillgmc.com');
  assert.equal(samePerson('owner@rockhillgmc.com', 'owner+x@rockhillgmc.com'), true);
  assert.equal(samePerson('owner@rockhillgmc.com', 'gm@rockhillgmc.com'), false);

  const store = memoryStore();
  store.authUsers.push({ id: 'owner-1', email: 'owner@rockhillgmc.com' });
  store.verifications.push({ userId: 'owner-1', status: 'rejected' });
  const self = await handleCreateInvite(jsonRequest({
    email: 'owner+desk@rockhillgmc.com',
    role: 'salesperson',
    dealershipId: 'roof-1',
  }), deps(owner, store));
  assert.equal(self.status, 400);
  assert.equal(store.invites.length, 0);

  const token = 'plus-self-invite-token-value-long';
  store.invites.push({
    id: 'invite-plus',
    dealershipId: 'roof-1',
    dealershipName: 'Rock Hill GMC',
    email: 'owner+desk@rockhillgmc.com',
    role: 'salesperson',
    expiresAt: '2026-12-22T00:00:00.000Z',
    tokenHash: hashInviteToken(token),
    invitedBy: 'owner-1',
    acceptedAt: null,
    revokedAt: null,
  });
  const alias: TeamActor = { userId: 'owner-2', email: 'owner+desk@rockhillgmc.com', rooftops: [] };
  const accepted = await handleAcceptInvite(jsonRequest({ token }), deps(alias, store));
  assert.equal(accepted.status, 404);
  assert.equal(store.members.length, 0);
  assert.equal(store.verifications.find((row) => row.userId === 'owner-2'), undefined);

  store.authUsers.push({ id: 'gm-2', email: 'gm@rockhillgmc.com' });
  store.invites[0]!.invitedBy = 'gm-2';
  const fromGm = await handleAcceptInvite(jsonRequest({ token }), deps(alias, store));
  const body = await fromGm.json() as { redirectTo?: string };
  assert.equal(fromGm.status, 200);
  assert.equal(body.redirectTo, '/dealer/welcome');
  assert.equal(store.verifications.find((row) => row.userId === 'owner-1')?.status, 'rejected');
  assert.equal(store.verifications.find((row) => row.userId === 'owner-2')?.status, 'pending');
  assert.equal(messagingBlockForStatus('pending'), 'verification_required');
  assert.equal(messagingBlockForStatus('rejected'), 'verification_required');
});

test('rewriting profiles.email does not clear a rejected auth mailbox', async () => {
  const store = memoryStore();
  store.profiles.push({ id: 'owner-1', email: 'renamed@elsewhere.com' });
  store.authUsers.push({ id: 'owner-1', email: 'owner@rockhillgmc.com' });
  store.verifications.push({ userId: 'owner-1', status: 'rejected' });
  store.authUsers.push({ id: 'owner-2', email: 'owner+desk@rockhillgmc.com' });
  store.profiles.push({ id: 'owner-2', email: 'someoneelse@elsewhere.com' });
  store.authUsers.push({ id: 'gm-2', email: 'gm@rockhillgmc.com' });
  assert.equal(await store.emailForUser('owner-1'), 'owner@rockhillgmc.com');
  assert.equal(await store.emailForUser('owner-2'), 'owner+desk@rockhillgmc.com');

  store.joins.push({ id: 'join-alias', userId: 'owner-2', emailDomain: 'rockhillgmc.com', status: 'pending' });
  const approved = await handleDecideJoin(jsonRequest({
    action: 'approve',
    dealershipId: 'roof-1',
  }), 'join-alias', deps(owner, store));
  assert.equal(approved.status, 200);
  assert.equal(store.verifications.find((row) => row.userId === 'owner-1')?.status, 'rejected');
  assert.equal(store.verifications.find((row) => row.userId === 'owner-2')?.status, 'pending');
  assert.equal(messagingBlockForStatus('pending'), 'verification_required');

  const token = 'tamper-invite-token-value-long-enough';
  store.invites.push({
    id: 'invite-tamper',
    dealershipId: 'roof-1',
    dealershipName: 'Rock Hill GMC',
    email: 'owner+desk@rockhillgmc.com',
    role: 'salesperson',
    expiresAt: '2026-12-22T00:00:00.000Z',
    tokenHash: hashInviteToken(token),
    invitedBy: 'gm-2',
    acceptedAt: null,
    revokedAt: null,
  });
  const alias: TeamActor = { userId: 'owner-2', email: 'owner+desk@rockhillgmc.com', rooftops: [] };
  const accepted = await handleAcceptInvite(jsonRequest({ token }), deps(alias, store));
  const body = await accepted.json() as { redirectTo?: string };
  assert.equal(accepted.status, 200);
  assert.equal(body.redirectTo, '/dealer/welcome');
  assert.equal(store.verifications.find((row) => row.userId === 'owner-2')?.status, 'pending');
  assert.equal(store.verifications.find((row) => row.userId === 'owner-1')?.status, 'rejected');

  const source = readFileSync(join(HERE, 'team-invites-store.ts'), 'utf8');
  assert.equal(source.includes("from('profiles')"), false);
  assert.match(source, /getUserById/);
  assert.match(source, /\/auth\/v1\/admin\/users/);
});

test('the rejected mailbox scan reads auth.users and fails closed when the scan is cut short', async () => {
  const seen: string[] = [];
  const auth = createAuthDirectory({
    url: 'https://example.test',
    serviceKey: 'service-role-test',
    getUserById: async (userId) => (
      userId === 'owner-1' ? { email: 'owner@rockhillgmc.com' } : { email: 'owner+desk@rockhillgmc.com' }
    ),
    fetchImpl: async (input) => {
      const filter = new URL(String(input)).searchParams.get('filter');
      seen.push(filter ?? '');
      const users = filter === 'owner@rockhillgmc.com'
        ? [{ id: 'owner-1', email: 'owner@rockhillgmc.com' }]
        : [{ id: 'owner-2', email: 'owner+desk@rockhillgmc.com' }];
      return new Response(JSON.stringify({ users }), { headers: { 'x-total-count': '1' } });
    },
  });
  assert.equal(await auth.emailForUser('owner-1'), 'owner@rockhillgmc.com');
  const client = {
    from(table: string) {
      if (table === 'profiles') throw new Error('profiles.email is not an identity source');
      const builder = {
        select() { return builder; },
        eq() { return builder; },
        in(column: string, values: readonly string[]) {
          assert.equal(column, 'user_id');
          assert.deepEqual([...values].sort(), ['owner-1', 'owner-2']);
          return builder;
        },
        limit() {
          return Promise.resolve({ data: [{ user_id: 'owner-1' }], error: null });
        },
      };
      return builder;
    },
  };
  const held = await createTeamStore(client as never, auth).rejectedMailbox('owner+desk@rockhillgmc.com');
  assert.equal(held, true);
  assert.deepEqual(seen, ['owner@rockhillgmc.com', 'owner+']);

  const truncated = createAuthDirectory({
    url: 'https://example.test',
    serviceKey: 'service-role-test',
    fetchImpl: async () => new Response(JSON.stringify({
      users: Array.from({ length: 200 }, (_, index) => ({ id: `user-${index}`, email: `other${index}@example.com` })),
    }), { headers: { 'x-total-count': '5000' } }),
  });
  assert.equal(await truncated.usersWithMailbox('owner+desk@rockhillgmc.com'), 'truncated');
  const closed = {
    from() {
      const builder = {
        select() { return builder; },
        eq() { return builder; },
        in() { return builder; },
        limit() { return Promise.resolve({ data: [], error: null }); },
      };
      return builder;
    },
  };
  assert.equal(await createTeamStore(closed as never, truncated).rejectedMailbox('owner+desk@rockhillgmc.com'), true);
});

test('a failed membership insert clears the invite claim so it can be retried', async () => {
  const calls: string[] = [];
  let membershipError: { message: string; code?: string } | null = { message: 'membership down', code: 'XX000' };
  let releaseError: { message: string } | null = null;
  const client = {
    from(table: string) {
      const state = { op: '' };
      const builder = {
        select() {
          calls.push(`${table}:${state.op}:select`);
          return builder;
        },
        eq() { return builder; },
        neq() { return builder; },
        ilike() { return builder; },
        is() { return builder; },
        gt() { return builder; },
        in() { return builder; },
        order() { return builder; },
        delete() {
          state.op = 'delete';
          calls.push(`${table}:delete`);
          return builder;
        },
        limit() {
          return Promise.resolve({
            data: table === 'dealer_invites' ? [{ id: 'invite-1', revoked_at: null }] : [],
            error: null,
          });
        },
        update(row: Record<string, unknown>) {
          state.op = row.accepted_at === null ? 'release' : 'claim';
          calls.push(`${table}:${state.op}`);
          return builder;
        },
        insert() {
          calls.push(`${table}:insert`);
          return Promise.resolve({ data: null, error: membershipError });
        },
        then(resolve: (value: { data: unknown; error: { message: string } | null }) => void) {
          if (state.op === 'release') {
            resolve({ data: releaseError ? [] : [{ id: 'invite-1' }], error: releaseError });
            return;
          }
          if (state.op === 'claim') {
            resolve({ data: [{ id: 'invite-1' }], error: null });
            return;
          }
          resolve({ data: [], error: null });
        },
      };
      return builder;
    },
  };
  const store = createTeamStore(client as never);
  const invite = {
    id: 'invite-1',
    dealershipId: 'roof-1',
    dealershipName: null,
    email: 'rep@rockhillgmc.com',
    role: 'salesperson' as const,
    expiresAt: '2026-12-22T00:00:00.000Z',
    tokenHash: 'hash',
    invitedBy: 'gm-2',
  };
  const failed = await store.acceptInvite(invite, 'rep-1', '2026-12-15T00:00:00.000Z', 'rep@rockhillgmc.com');
  assert.equal(failed, 'unavailable');
  assert.deepEqual(calls, [
    'dealer_invites:claim',
    'dealer_invites:claim:select',
    'user_dealerships:insert',
    'dealer_invites:release',
    'dealer_invites:release:select',
  ]);

  calls.length = 0;
  membershipError = { message: 'membership down', code: 'XX000' };
  releaseError = { message: 'release failed' };
  const releaseFailed = await store.acceptInvite(invite, 'rep-1', '2026-12-15T00:00:00.000Z', 'rep@rockhillgmc.com');
  assert.equal(releaseFailed, 'unavailable');
  assert.equal(calls.includes('dealer_invites:release:select'), true);
  assert.equal(calls.includes('user_dealerships:delete'), false);

  calls.length = 0;
  membershipError = { message: 'duplicate key value violates unique constraint', code: '23505' };
  releaseError = null;
  const duplicate = await store.acceptInvite(invite, 'rep-1', '2026-12-15T00:00:00.000Z', 'rep@rockhillgmc.com');
  assert.equal(duplicate, 'accepted');
  assert.equal(calls.includes('dealer_invites:release'), false);
  assert.equal(calls.includes('user_dealerships:delete'), false);
  const source = readFileSync(join(HERE, 'team-invites-store.ts'), 'utf8');
  const insertAt = source.indexOf("from('user_dealerships').insert");
  const releaseAt = source.indexOf('accepted_at: null');
  assert.ok(insertAt > 0 && releaseAt > insertAt);
  assert.match(source, /if \(released\.error\) return 'unavailable'/);
});

test('a revoke between the claim and the membership insert removes the new member', async () => {
  const calls: string[] = [];
  let deleteError: { message: string } | null = null;
  let recheckError: { message: string } | null = null;
  const client = {
    from(table: string) {
      const state = { op: '' };
      const builder = {
        select() {
          calls.push(`${table}:${state.op || 'read'}:select`);
          return builder;
        },
        eq() { return builder; },
        is() { return builder; },
        gt() { return builder; },
        delete() {
          state.op = 'delete';
          calls.push(`${table}:delete`);
          return builder;
        },
        limit() {
          calls.push(`${table}:recheck`);
          if (recheckError) return Promise.resolve({ data: null, error: recheckError });
          return Promise.resolve({
            data: [{ id: 'invite-1', revoked_at: '2026-12-15T00:00:01.000Z' }],
            error: null,
          });
        },
        update(row: Record<string, unknown>) {
          state.op = row.accepted_at === null ? 'release' : 'claim';
          calls.push(`${table}:${state.op}`);
          return builder;
        },
        insert() {
          calls.push(`${table}:insert`);
          return Promise.resolve({ data: null, error: null });
        },
        then(resolve: (value: { data: unknown; error: { message: string } | null }) => void) {
          if (state.op === 'delete') {
            resolve({ data: null, error: deleteError });
            return;
          }
          if (state.op === 'claim') {
            resolve({ data: [{ id: 'invite-1' }], error: null });
            return;
          }
          resolve({ data: null, error: null });
        },
      };
      return builder;
    },
  };
  const store = createTeamStore(client as never);
  const invite = {
    id: 'invite-1',
    dealershipId: 'roof-1',
    dealershipName: null,
    email: 'rep@rockhillgmc.com',
    role: 'salesperson' as const,
    expiresAt: '2026-12-22T00:00:00.000Z',
    tokenHash: 'hash',
    invitedBy: 'gm-2',
  };
  const revoked = await store.acceptInvite(invite, 'rep-1', '2026-12-15T00:00:00.000Z', 'rep@rockhillgmc.com');
  assert.equal(revoked, 'missing');
  const insertAt = calls.indexOf('user_dealerships:insert');
  const recheckAt = calls.indexOf('dealer_invites:recheck');
  const deleteAt = calls.indexOf('user_dealerships:delete');
  assert.ok(insertAt >= 0 && recheckAt > insertAt && deleteAt > recheckAt);

  calls.length = 0;
  deleteError = { message: 'delete failed' };
  const stuck = await store.acceptInvite(invite, 'rep-1', '2026-12-15T00:00:00.000Z', 'rep@rockhillgmc.com');
  assert.equal(stuck, 'unavailable');
  assert.equal(calls.includes('user_dealerships:delete'), true);

  calls.length = 0;
  deleteError = null;
  recheckError = { message: 'recheck failed' };
  const unreadable = await store.acceptInvite(invite, 'rep-1', '2026-12-15T00:00:00.000Z', 'rep@rockhillgmc.com');
  assert.equal(unreadable, 'unavailable');
  assert.equal(calls.includes('user_dealerships:delete'), false);
});

test('a revoke that lands first keeps the invite from adding a member', async () => {
  const store = memoryStore();
  const created = await handleCreateInvite(jsonRequest({
    email: 'rep@rockhillgmc.com',
    role: 'salesperson',
    dealershipId: 'roof-1',
  }), deps(owner, store));
  const token = ((await created.json()) as { link: string }).link.split('/').pop() ?? '';
  store.invites[0]!.revokedAt = '2026-12-15T00:00:00.000Z';
  const accepted = await handleAcceptInvite(jsonRequest({ token }), deps({
    userId: 'rep-1',
    email: 'rep@rockhillgmc.com',
    rooftops: [],
  }, store));
  assert.equal(accepted.status, 404);
  assert.equal(store.members.length, 0);
  assert.equal(store.verifications.length, 0);
  const source = readFileSync(join(HERE, 'team-invites-store.ts'), 'utf8');
  const claim = source.indexOf(".is('accepted_at', null)");
  const member = source.indexOf("from('user_dealerships').insert");
  assert.ok(claim > 0 && member > claim);
  assert.match(source, /\.eq\('email', email\)/);
  assert.match(source, /\.is\('revoked_at', null\)/);
  assert.match(source, /\.gt\('expires_at', nowIso\)/);
  assert.equal(source.includes("ilike('marketcheck_website_url'"), false);
});

test('an owner cannot approve their own join request, and domain lookup is an exact match', async () => {
  const store = memoryStore();
  store.joins.push({ id: 'join-self', userId: 'owner-1', emailDomain: 'rockhillgmc.com', status: 'pending' });
  const self = await handleDecideJoin(jsonRequest({
    action: 'approve',
    dealershipId: 'roof-1',
  }), 'join-self', deps(owner, store));
  assert.equal(self.status, 403);
  assert.equal(store.members.length, 0);
  assert.equal(store.joins[0]?.status, 'pending');

  const picked = pickDealershipByDomain([
    { id: 'roof-b', website: 'https://notrockhillgmc.com' },
    { id: 'roof-c', website: 'https://www.rockhillgmc.com/used' },
    { id: 'roof-a', website: 'https://rockhillgmc.com' },
  ], 'rockhillgmc.com');
  assert.equal(picked?.id, 'roof-a');
  assert.equal(pickDealershipByDomain([{ id: 'evil', website: 'https://evilrockhillgmc.com' }], 'rockhillgmc.com'), null);
  assert.deepEqual(exactDealershipWebsiteUrls('rockhillgmc.com'), [
    'https://rockhillgmc.com',
    'http://rockhillgmc.com',
    'https://www.rockhillgmc.com',
    'http://www.rockhillgmc.com',
  ]);
  assert.equal(exactDealershipWebsiteUrls('rockhill%'), null);
  const left = nextSelfServeVerification({ current: 'rejected', requested: 'verified', emailDomain: 'rockhillgmc.com' });
  assert.equal(left.action, 'leave');
  if (left.action === 'leave') assert.equal(left.status, 'rejected');
});

test('join requests stay locked to the service role', () => {
  const sql = readFileSync(SQL, 'utf8');
  assert.match(sql, /enable row level security/);
  assert.match(sql, /force row level security/);
  assert.match(sql, /revoke all on table public\.dealer_join_requests from public, anon, authenticated/);
  assert.match(sql, /grant select, insert, update on table public\.dealer_join_requests to service_role/);
  assert.match(sql, /dealer_join_requests_pending_keyset_idx/);
  assert.match(sql, /dealer_invites_open_email_idx/);
  assert.equal(/security definer/i.test(sql), false);
  const digest = createHash('sha256').update(sql).digest('hex');
  assert.equal(digest.length, 64);
});

function jsonRequest(body: unknown): Request {
  return new Request('https://admin.drevvy.com/api/dealer/v1/team/invites', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function deps(actor: TeamActor, store: TeamStore): TeamDeps {
  return {
    actor,
    store,
    origin: 'https://admin.drevvy.com',
    nowMs: Date.parse('2026-12-15T00:00:00.000Z'),
    ipHash: 'ip',
    limit: async () => 'ok',
  };
}

type MemoryInvite = OpenInvite & { acceptedAt: string | null; revokedAt: string | null };

function memoryStore(): TeamStore & {
  invites: MemoryInvite[];
  members: Array<{ userId: string; dealershipId: string; role: string }>;
  joins: Array<{ id: string; userId: string; emailDomain: string; status: string }>;
  verifications: Array<{ userId: string; status: string }>;
  profiles: Array<{ id: string; email: string }>;
  authUsers: Array<{ id: string; email: string }>;
} {
  const invites: MemoryInvite[] = [];
  const members: Array<{ userId: string; dealershipId: string; role: string }> = [];
  const joins: Array<{ id: string; userId: string; emailDomain: string; status: string }> = [];
  const verifications: Array<{ userId: string; status: string }> = [];
  const profiles: Array<{ id: string; email: string }> = [];
  const authUsers: Array<{ id: string; email: string }> = [];
  let sequence = 0;
  const store: TeamStore = {
    async insertInvite(row) {
      invites.push({
        id: `invite-${invites.length + 1}`,
        dealershipId: row.dealershipId,
        dealershipName: 'Rock Hill GMC',
        email: row.email,
        role: row.role,
        expiresAt: row.expiresAt,
        tokenHash: row.tokenHash,
        invitedBy: row.invitedBy,
        acceptedAt: null,
        revokedAt: null,
      });
      return 'inserted';
    },
    async listRooftopInvites() {
      return invites;
    },
    async revokeInvite() {
      return 'revoked';
    },
    async findByHash(tokenHash, nowIso) {
      return invites.find((row) => row.tokenHash === tokenHash && row.expiresAt > nowIso) ?? null;
    },
    async listForEmail(email) {
      return invites.filter((row) => row.email === email);
    },
    async acceptInvite(invite, userId, nowIso, email) {
      const row = invites.find((item) => item.id === invite.id);
      if (!row || row.email !== email || row.revokedAt || row.acceptedAt || row.expiresAt <= nowIso) return 'missing';
      row.acceptedAt = nowIso;
      members.push({ userId, dealershipId: invite.dealershipId, role: invite.role });
      return 'accepted';
    },
    async findDealershipByDomain(domain) {
      return domain === 'rockhillgmc.com' ? { id: 'roof-1', name: 'Rock Hill GMC', website: 'https://rockhillgmc.com' } : null;
    },
    async isMember(userId, dealershipId) {
      return members.some((row) => row.userId === userId && row.dealershipId === dealershipId);
    },
    async requestJoin(row) {
      joins.push({ id: `join-${++sequence}`, userId: row.userId, emailDomain: row.emailDomain, status: 'pending' });
      return 'requested';
    },
    async listJoinRequests() {
      return joins.filter((row) => row.status === 'pending').map((row) => ({
        id: row.id,
        dealershipId: 'roof-1',
        userId: row.userId,
        email: null,
        emailDomain: row.emailDomain,
        createdAt: '2026-12-15T00:00:00.000Z',
      }));
    },
    async decideJoin(input) {
      const row = joins.find((item) => item.id === input.id && item.status === 'pending');
      if (!row) return 'missing';
      if (row.userId === input.actorId) return 'forbidden';
      row.status = input.status;
      return { userId: row.userId, emailDomain: row.emailDomain };
    },
    async grantMember(userId, dealershipId, role) {
      members.push({ userId, dealershipId, role });
      return 'granted';
    },
    async recordVerification(input) {
      const existing = verifications.find((row) => row.userId === input.userId);
      const decision = nextSelfServeVerification({
        current: existing?.status,
        requested: input.status,
        emailDomain: input.emailDomain,
      });
      if (decision.action === 'leave') return decision.status;
      if (existing) {
        existing.status = decision.status;
        return decision.status;
      }
      verifications.push({ userId: input.userId, status: decision.status });
      return decision.status;
    },
    async websiteDomain() {
      return 'rockhillgmc.com';
    },
    async emailForUser(userId) {
      return authUsers.find((row) => row.id === userId)?.email ?? null;
    },
    async rejectedMailbox(email) {
      const key = mailboxKey(email);
      if (!key) return false;
      const ids = authUsers.filter((row) => mailboxKey(row.email) === key).map((row) => row.id);
      return verifications.some((row) => ids.includes(row.userId) && row.status === 'rejected');
    },
  };
  return Object.assign(store, { invites, members, joins, verifications, profiles, authUsers });
}
