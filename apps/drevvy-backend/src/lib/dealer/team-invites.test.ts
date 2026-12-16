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
import { decideJoinWindows, exactDealershipWebsiteUrls, hashInviteToken, pickDealershipByDomain, samePerson } from './team-invites';
import { createAuthDirectory, createTeamStore, recordDealerMailbox } from './team-invites-store';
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

  store.authUsers.push({ id: 'rep-2', email: 'new@rockhillgmc.com' });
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
  assert.equal(source.includes('/auth/v1/admin/users'), false);
  assert.match(source, /dealer_auth_users_for_mailbox/);
});

test('the rejected mailbox lookup uses one auth RPC and fails closed when that RPC fails', async () => {
  let calls = 0;
  const auth = createAuthDirectory({
    getUserById: async () => ({ email: 'owner@rockhillgmc.com' }),
    usersForMailbox: async (email) => {
      calls += 1;
      assert.equal(email, 'owner@rockhillgmc.com');
      return [
        { id: 'owner-1', email: 'owner@rockhillgmc.com' },
        { id: 'owner-2', email: 'owner+desk@rockhillgmc.com' },
      ];
    },
  });
  let keyed = true;
  const client = {
    from(table: string) {
      if (table === 'profiles') throw new Error('profiles.email is not an identity source');
      const state = { ids: false };
      const builder = {
        select() { return builder; },
        eq() { return builder; },
        in(column: string, values: readonly string[]) {
          assert.equal(column, 'user_id');
          assert.deepEqual([...values].sort(), ['owner-1', 'owner-2']);
          state.ids = true;
          return builder;
        },
        limit() {
          if (keyed || !state.ids) return Promise.resolve({ data: [], error: null });
          return Promise.resolve({ data: [{ user_id: 'owner-1' }], error: null });
        },
      };
      return builder;
    },
  };
  const store = createTeamStore(client as never, auth);
  keyed = true;
  assert.equal(await store.rejectedMailbox('owner+desk@rockhillgmc.com'), false);
  keyed = false;
  assert.equal(await store.rejectedMailbox('owner+desk@rockhillgmc.com'), true);
  assert.equal(calls, 2);

  const stored = {
    from() {
      const builder = {
        select() { return builder; },
        eq() { return builder; },
        in() { throw new Error('a stored mailbox key does not need an auth scan'); },
        limit() { return Promise.resolve({ data: [{ user_id: 'owner-1' }], error: null }); },
      };
      return builder;
    },
  };
  const skipped = createAuthDirectory({
    usersForMailbox: async () => { throw new Error('stored key should win first'); },
  });
  assert.equal(await createTeamStore(stored as never, skipped).rejectedMailbox('owner@rockhillgmc.com'), true);

  const down = createAuthDirectory({
    usersForMailbox: async () => 'unavailable',
  });
  const empty = {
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
  assert.equal(await createTeamStore(empty as never, down).rejectedMailbox('owner+desk@rockhillgmc.com'), 'unavailable');
  const truncated = createAuthDirectory({
    usersForMailbox: async () => 'truncated',
  });
  assert.equal(await createTeamStore(empty as never, truncated).rejectedMailbox('owner+desk@rockhillgmc.com'), true);
});

test('accept is one service-role call, and an RPC error does not add a member', async () => {
  const calls: string[] = [];
  let result: { data: unknown; error: { message: string } | null } = { data: null, error: { message: 'accept down' } };
  const client = {
    rpc(fn: string, args: Record<string, unknown>) {
      calls.push(fn);
      assert.equal(args.p_invite_id, 'invite-1');
      assert.equal(args.p_user_id, 'rep-1');
      assert.equal(args.p_email, 'rep@rockhillgmc.com');
      return Promise.resolve(result);
    },
    from() {
      throw new Error('accept must not write the membership from the app');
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
  assert.equal(await store.acceptInvite(invite, 'rep-1', '2026-12-15T00:00:00.000Z', 'rep@rockhillgmc.com'), 'unavailable');
  result = { data: 'missing', error: null };
  assert.equal(await store.acceptInvite(invite, 'rep-1', '2026-12-15T00:00:00.000Z', 'rep@rockhillgmc.com'), 'missing');
  result = { data: 'accepted', error: null };
  assert.equal(await store.acceptInvite(invite, 'rep-1', '2026-12-15T00:00:00.000Z', 'rep@rockhillgmc.com'), 'accepted');
  assert.deepEqual(calls, ['accept_dealer_invite', 'accept_dealer_invite', 'accept_dealer_invite']);
  const source = readFileSync(join(HERE, 'team-invites-store.ts'), 'utf8');
  assert.equal(source.includes("from('user_dealerships').delete"), false);
  assert.equal(source.includes('/auth/v1/admin/users'), false);
  const sql = readFileSync(join(HERE, '../../../../../supabase/migrations/20261215150000_dealer_invite_mailbox_scale.sql'), 'utf8');
  const lock = sql.indexOf('for update');
  const insert = sql.indexOf('insert into public.user_dealerships');
  const claim = sql.indexOf('set accepted_at = p_now');
  assert.ok(lock > 0 && insert > lock && claim > insert);
  assert.match(sql, /on conflict \(user_id, dealership_id\) do nothing/);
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
  assert.match(source, /accept_dealer_invite/);
  assert.equal(source.includes("ilike('marketcheck_website_url'"), false);
  assert.match(source, /\.order\('expires_at'/);
  assert.match(source, /\.order\('created_at'/);
  assert.match(source, /\.limit\(100\)/);
  assert.match(source, /\.limit\(20\)/);
  assert.match(source, /dealer_auth_emails_for_ids/);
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

test('a stored rejection key blocks a plus tag after the auth email changes', async () => {
  const store = memoryStore();
  store.authUsers.push({ id: 'owner-1', email: 'moved@elsewhere.com' });
  store.verifications.push({ userId: 'owner-1', status: 'rejected', mailboxKey: 'owner@rockhillgmc.com' });
  store.authUsers.push({ id: 'owner-2', email: 'owner+desk@rockhillgmc.com' });
  store.joins.push({ id: 'join-alias', userId: 'owner-2', emailDomain: 'rockhillgmc.com', status: 'pending' });
  const approved = await handleDecideJoin(jsonRequest({
    action: 'approve',
    dealershipId: 'roof-1',
  }), 'join-alias', deps(owner, store));
  assert.equal(approved.status, 200);
  assert.equal(store.verifications.find((row) => row.userId === 'owner-1')?.status, 'rejected');
  assert.equal(store.verifications.find((row) => row.userId === 'owner-2')?.status, 'pending');
  assert.equal(messagingBlockForStatus('pending'), 'verification_required');
  assert.equal(store.members.length, 1);
});

test('join approval fails closed when the requester email is missing', async () => {
  const store = memoryStore();
  store.joins.push({ id: 'join-missing', userId: 'rep-missing', emailDomain: 'rockhillgmc.com', status: 'pending' });
  const approved = await handleDecideJoin(jsonRequest({
    action: 'approve',
    dealershipId: 'roof-1',
  }), 'join-missing', deps(owner, store));
  assert.equal(approved.status, 503);
  assert.equal(store.verifications.length, 0);
  assert.equal(store.verifications.some((row) => row.status === 'verified'), false);
});

test('join approval is limited per actor and per rooftop', async () => {
  const windows = decideJoinWindows({ ipHash: 'ip', userId: 'owner-1', dealershipId: 'roof-1' });
  assert.equal(windows.some((window) => window.bucket === 'dealer-join-decide:user:owner-1'), true);
  assert.equal(windows.some((window) => window.bucket === 'dealer-join-decide:roof:roof-1'), true);
  const store = memoryStore();
  store.joins.push({ id: 'join-1', userId: 'rep-1', emailDomain: 'rockhillgmc.com', status: 'pending' });
  const limited = await handleDecideJoin(jsonRequest({
    action: 'approve',
    dealershipId: 'roof-1',
  }), 'join-1', {
    ...deps(owner, store),
    limit: async () => 'limited',
  });
  assert.equal(limited.status, 429);
  assert.equal(store.joins[0]?.status, 'pending');
  assert.equal(store.members.length, 0);
  const closed = await handleDecideJoin(jsonRequest({
    action: 'approve',
    dealershipId: 'roof-1',
  }), 'join-1', {
    ...deps(owner, store),
    limit: async () => 'unavailable',
  });
  assert.equal(closed.status, 503);
  assert.equal(store.members.length, 0);
  assert.equal(store.verifications.length, 0);
});

test('the scale migration locks lookup and accept to the service role', async () => {
  const sql = readFileSync(join(HERE, '../../../../../supabase/migrations/20261215150000_dealer_invite_mailbox_scale.sql'), 'utf8');
  assert.match(sql, /NOT APPLIED/);
  assert.match(sql, /security definer/);
  assert.match(sql, /set search_path = ''/);
  assert.match(sql, /create table if not exists public\.dealer_mailbox_index/);
  assert.match(sql, /dealer_mailbox_index_key_idx/);
  assert.match(sql, /references auth\.users\(id\) on delete cascade/);
  assert.equal(/on auth\./i.test(sql), false);
  assert.equal(/alter table auth/i.test(sql), false);
  assert.equal(/create\s+(unique\s+)?index[\s\S]{0,160}on\s+auth\./i.test(sql), false);
  assert.equal(/create\s+trigger[\s\S]{0,240}on\s+auth\./i.test(sql), false);
  assert.equal(/create policy/i.test(sql), false);
  assert.match(sql, /enable row level security/);
  assert.match(sql, /force row level security/);
  assert.match(sql, /revoke all on table public\.dealer_mailbox_index from public, anon, authenticated/);
  assert.match(sql, /join auth\.users as account on account\.id = dealer\.user_id/);
  assert.match(sql, /where u\.id = p_user_id/);
  assert.match(sql, /where u\.id = new\.user_id/);
  const lookup = sql.slice(
    sql.indexOf('function public.dealer_auth_users_for_mailbox'),
    sql.indexOf('function public.dealer_auth_emails_for_ids'),
  );
  assert.equal(lookup.includes('auth.users'), false);
  assert.match(lookup, /from public\.dealer_mailbox_index/);
  assert.match(lookup, /limit 51/);
  assert.equal(sql.toLowerCase().includes('count(*)'), false);
  assert.match(sql, /to_regclass\('public\.dealer_mailbox_index_key_idx'\) is null/);
  assert.match(sql, /raise exception 'dealer_mailbox_index is required'/);
  assert.match(sql, /revoke all on function public\.dealer_auth_users_for_mailbox\(text\) from public, anon, authenticated/);
  assert.match(sql, /revoke all on function public\.accept_dealer_invite\(uuid, uuid, text, timestamptz\) from public, anon, authenticated/);
  assert.match(sql, /grant execute on function public\.accept_dealer_invite\(uuid, uuid, text, timestamptz\) to service_role/);
  assert.match(sql, /grant execute on function public\.dealer_record_mailbox\(uuid\) to service_role/);
  assert.equal(/to authenticated/.test(sql), false);
  assert.match(sql, /revoke all on function public\.dealer_verifications_stamp_mailbox_key\(\) from public, anon, authenticated/);
  assert.match(sql, /new\.mailbox_key is null/);
  assert.equal(sql.includes("old.status is distinct from 'rejected'"), false);
  assert.match(sql, /dealer_verifications_rejected_mailbox_idx/);
  assert.equal(sql.includes('insufficient_privilege'), false);
  assert.match(readFileSync(join(HERE, 'session.ts'), 'utf8'), /recordDealerMailbox\(user\.id\)/);
  assert.match(readFileSync(join(HERE, '../../app/dealer/auth/callback/route.ts'), 'utf8'), /recordDealerMailbox\(user\.id\)/);
  assert.match(readFileSync(join(HERE, 'team-invites-store.ts'), 'utf8'), /dealer_record_mailbox/);
  const previousUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const previousKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  delete process.env.NEXT_PUBLIC_SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  try {
    await recordDealerMailbox('user-1');
  } finally {
    if (previousUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    else process.env.NEXT_PUBLIC_SUPABASE_URL = previousUrl;
    if (previousKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = previousKey;
  }
  const verification = readFileSync(join(HERE, '../../../../../supabase/migrations/20261215120000_dealer_verification.sql'), 'utf8');
  const joins = readFileSync(join(HERE, '../../../../../supabase/migrations/20261215133000_dealer_join_requests.sql'), 'utf8');
  const vdp = readFileSync(join(HERE, '../../../../../supabase/migrations/20261110120000_drevvy_vdp_matches_rls.sql'), 'utf8');
  assert.equal(createHash('sha256').update(verification).digest('hex'), '5623b5b10f599c22dd2e6b76c2165bf0bdb3d24cf5e21f1bd3eea3ab8029e051');
  assert.equal(createHash('sha256').update(joins).digest('hex'), 'faa3cabcc5e85b41029f81a4225d3ee18047277589cfc4e0ad7bc79349279cef');
  assert.equal(createHash('sha256').update(vdp).digest('hex'), '533bd7fbe4d95a384af492dcca3f47215370c11e59567dd3272bd669d8b95091');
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
  verifications: Array<{ userId: string; status: string; mailboxKey?: string | null }>;
  profiles: Array<{ id: string; email: string }>;
  authUsers: Array<{ id: string; email: string }>;
} {
  const invites: MemoryInvite[] = [];
  const members: Array<{ userId: string; dealershipId: string; role: string }> = [];
  const joins: Array<{ id: string; userId: string; emailDomain: string; status: string }> = [];
  const verifications: Array<{ userId: string; status: string; mailboxKey?: string | null }> = [];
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
      if (verifications.some((row) => row.status === 'rejected' && row.mailboxKey === key)) return true;
      const ids = authUsers.filter((row) => mailboxKey(row.email) === key).map((row) => row.id);
      return verifications.some((row) => ids.includes(row.userId) && row.status === 'rejected');
    },
  };
  return Object.assign(store, { invites, members, joins, verifications, profiles, authUsers });
}
