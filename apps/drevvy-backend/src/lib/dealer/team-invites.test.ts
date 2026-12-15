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
import { exactDealershipWebsiteUrls, hashInviteToken, pickDealershipByDomain } from './team-invites';
import { messagingBlockForStatus, nextSelfServeVerification } from './verification';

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
} {
  const invites: MemoryInvite[] = [];
  const members: Array<{ userId: string; dealershipId: string; role: string }> = [];
  const joins: Array<{ id: string; userId: string; emailDomain: string; status: string }> = [];
  const verifications: Array<{ userId: string; status: string }> = [];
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
  };
  return Object.assign(store, { invites, members, joins, verifications });
}
