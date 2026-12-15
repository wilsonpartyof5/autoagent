import { createAdminClient } from '@/lib/supabase/admin';

import { exactDealershipWebsiteUrls, pickDealershipByDomain } from './team-invites';
import { mailboxKey } from './work-email';
import { registrableDomainOfWebsite } from './website-domain';
import { missingVerificationRelation, nextSelfServeVerification } from './verification';
import type { InviteRole, } from './team-invites';
import type { JoinRequestRow, OpenInvite, TeamStore } from './team-invites-http';

type QueryResult = { data: unknown; error: { message: string; code?: string } | null };

type Builder = {
  select: (columns: string) => Builder & PromiseLike<QueryResult>;
  eq: (column: string, value: string) => Builder & PromiseLike<QueryResult>;
  neq: (column: string, value: string) => Builder;
  ilike: (column: string, value: string) => Builder;
  is: (column: string, value: null) => Builder;
  gt: (column: string, value: string) => Builder;
  in: (column: string, values: readonly string[]) => Builder;
  order: (column: string, options: { ascending: boolean }) => Builder;
  limit: (count: number) => Promise<QueryResult>;
  insert: (row: Record<string, unknown>) => Promise<QueryResult>;
  update: (row: Record<string, unknown>) => Builder;
};

type TeamDb = { from: (table: string) => Builder };

function db(): TeamDb {
  return createAdminClient() as unknown as TeamDb;
}

function missingTeamTable(message: string | undefined): boolean {
  return /does not exist|schema cache|could not find the table/i.test(message ?? '');
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

function ilikeLiteral(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

function profileIds(exact: unknown, tagged: unknown, key: string): string[] {
  const ids = new Set<string>();
  for (const batch of [exact, tagged]) {
    if (!Array.isArray(batch)) continue;
    for (const row of batch) {
      if (!row || typeof row !== 'object') continue;
      const record = row as { id?: unknown; email?: unknown };
      if (typeof record.id !== 'string' || mailboxKey(typeof record.email === 'string' ? record.email : null) !== key) continue;
      ids.add(record.id);
    }
  }
  return [...ids];
}

function inviteFrom(row: unknown): OpenInvite | null {
  if (!row || typeof row !== 'object') return null;
  const record = row as Record<string, unknown>;
  const id = text(record.id);
  const dealershipId = text(record.dealership_id);
  const email = text(record.email);
  const role = text(record.role);
  const expiresAt = text(record.expires_at);
  const tokenHash = text(record.token_hash);
  if (!id || !dealershipId || !email || !expiresAt || !tokenHash) return null;
  if (role !== 'gm' && role !== 'gsm' && role !== 'internet_lead' && role !== 'internet_rep' && role !== 'salesperson') {
    return null;
  }
  return {
    id,
    dealershipId,
    dealershipName: text(record.dealership_name),
    email,
    role,
    expiresAt,
    tokenHash,
    invitedBy: text(record.invited_by),
  };
}

export function createTeamStore(client: TeamDb = db()): TeamStore {
  return {
    async insertInvite(row) {
      const saved = await client.from('dealer_invites').insert({
        dealership_id: row.dealershipId,
        email: row.email,
        role: row.role,
        token_hash: row.tokenHash,
        invited_by: row.invitedBy,
        expires_at: row.expiresAt,
      });
      if (saved.error) return 'unavailable';
      return 'inserted';
    },
    async listRooftopInvites(dealershipId, nowIso) {
      const listed = await client
        .from('dealer_invites')
        .select('id, dealership_id, email, role, token_hash, expires_at, invited_by')
        .eq('dealership_id', dealershipId)
        .is('accepted_at', null)
        .is('revoked_at', null)
        .gt('expires_at', nowIso)
        .limit(100);
      if (listed.error) return missingTeamTable(listed.error.message) ? 'unavailable' : 'unavailable';
      return (Array.isArray(listed.data) ? listed.data : []).flatMap((row) => {
        const invite = inviteFrom(row);
        return invite ? [invite] : [];
      });
    },
    async revokeInvite(id, dealershipId, nowIso) {
      const saved = await client.from('dealer_invites').update({ revoked_at: nowIso }).eq('id', id).eq('dealership_id', dealershipId);
      if (saved.error) return 'unavailable';
      return 'revoked';
    },
    async findByHash(tokenHash, nowIso) {
      const found = await client
        .from('dealer_invites')
        .select('id, dealership_id, email, role, token_hash, expires_at, accepted_at, revoked_at, invited_by')
        .eq('token_hash', tokenHash)
        .limit(1);
      if (found.error) return 'unavailable';
      const row = Array.isArray(found.data) ? found.data[0] as Record<string, unknown> | undefined : undefined;
      if (!row || row.accepted_at || row.revoked_at) return null;
      const invite = inviteFrom(row);
      if (!invite || invite.expiresAt <= nowIso) return null;
      return invite;
    },
    async listForEmail(email, nowIso) {
      const listed = await client
        .from('dealer_invites')
        .select('id, dealership_id, email, role, token_hash, expires_at, invited_by')
        .ilike('email', email.replace(/[\\%_]/g, (char) => `\\${char}`))
        .is('accepted_at', null)
        .is('revoked_at', null)
        .gt('expires_at', nowIso)
        .limit(20);
      if (listed.error) return missingTeamTable(listed.error.message) ? 'unavailable' : 'unavailable';
      return (Array.isArray(listed.data) ? listed.data : []).flatMap((row) => {
        const invite = inviteFrom(row);
        return invite ? [invite] : [];
      });
    },
    async acceptInvite(invite, userId, nowIso, email) {
      const claimed = await client
        .from('dealer_invites')
        .update({ accepted_at: nowIso })
        .eq('id', invite.id)
        .eq('email', email)
        .is('revoked_at', null)
        .is('accepted_at', null)
        .gt('expires_at', nowIso)
        .select('id');
      if (claimed.error) return 'unavailable';
      const won = Array.isArray(claimed.data) ? claimed.data[0] : null;
      if (!won) return 'missing';
      const member = await client.from('user_dealerships').insert({
        user_id: userId,
        dealership_id: invite.dealershipId,
        role: invite.role,
      });
      if (member.error && member.error.code !== '23505' && !/duplicate key/i.test(member.error.message)) {
        await client.from('dealer_invites').update({ accepted_at: null }).eq('id', invite.id).eq('accepted_at', nowIso);
        return 'unavailable';
      }
      return 'accepted';
    },
    async findDealershipByDomain(domain) {
      const urls = exactDealershipWebsiteUrls(domain);
      if (!urls) return null;
      const listed = await client
        .from('dealerships')
        .select('id, name, marketcheck_website_url')
        .in('marketcheck_website_url', urls)
        .order('id', { ascending: true })
        .limit(20);
      if (listed.error) return 'unavailable';
      const rows = (Array.isArray(listed.data) ? listed.data : []).flatMap((row) => {
        if (!row || typeof row !== 'object') return [];
        const record = row as { id?: unknown; name?: unknown; marketcheck_website_url?: unknown };
        const id = text(record.id);
        if (!id) return [];
        return [{ id, name: text(record.name) ?? 'Dealership', website: text(record.marketcheck_website_url) }];
      });
      return pickDealershipByDomain(rows, domain);
    },
    async isMember(userId, dealershipId) {
      const found = await client
        .from('user_dealerships')
        .select('user_id')
        .eq('user_id', userId)
        .eq('dealership_id', dealershipId)
        .limit(1);
      if (found.error) return 'unavailable';
      return Array.isArray(found.data) && found.data.length > 0;
    },
    async requestJoin(row) {
      const saved = await client.from('dealer_join_requests').insert({
        dealership_id: row.dealershipId,
        user_id: row.userId,
        email_domain: row.emailDomain,
        status: 'pending',
      });
      if (!saved.error) return 'requested';
      if (saved.error.code === '23505' || /duplicate key/i.test(saved.error.message)) return 'duplicate';
      return 'unavailable';
    },
    async listJoinRequests(dealershipId) {
      const listed = await client
        .from('dealer_join_requests')
        .select('id, dealership_id, user_id, email_domain, created_at')
        .eq('dealership_id', dealershipId)
        .eq('status', 'pending')
        .limit(100);
      if (listed.error) return 'unavailable';
      const rows = (Array.isArray(listed.data) ? listed.data : []).flatMap((row) => {
        if (!row || typeof row !== 'object') return [];
        const record = row as Record<string, unknown>;
        const id = text(record.id);
        const userId = text(record.user_id);
        const emailDomain = text(record.email_domain);
        const createdAt = text(record.created_at);
        if (!id || !userId || !emailDomain || !createdAt) return [];
        return [{ id, dealershipId, userId, email: null, emailDomain, createdAt }];
      });
      return withEmails(client, rows);
    },
    async decideJoin(input) {
      const current = await client
        .from('dealer_join_requests')
        .select('user_id, email_domain, status')
        .eq('id', input.id)
        .eq('dealership_id', input.dealershipId)
        .limit(1);
      if (current.error) return 'unavailable';
      const row = Array.isArray(current.data) ? current.data[0] as Record<string, unknown> | undefined : undefined;
      if (!row || row.status !== 'pending') return 'missing';
      const userId = text(row.user_id);
      const emailDomain = text(row.email_domain);
      if (!userId || !emailDomain) return 'missing';
      if (userId === input.actorId) return 'forbidden';
      const saved = await client.from('dealer_join_requests').update({
        status: input.status,
        decided_by: input.actorId,
        decided_at: input.nowIso,
      }).eq('id', input.id);
      if (saved.error) return 'unavailable';
      return { userId, emailDomain };
    },
    async grantMember(userId, dealershipId, role: InviteRole) {
      const saved = await client.from('user_dealerships').insert({
        user_id: userId,
        dealership_id: dealershipId,
        role,
      });
      if (!saved.error) return 'granted';
      if (saved.error.code === '23505' || /duplicate key/i.test(saved.error.message)) return 'already';
      return 'unavailable';
    },
    async recordVerification(input) {
      const existing = await client.from('dealer_verifications').select('status').eq('user_id', input.userId).limit(1);
      if (existing.error) {
        return missingVerificationRelation(existing.error.message) ? 'unavailable' : 'unavailable';
      }
      const current = Array.isArray(existing.data)
        ? text((existing.data[0] as { status?: unknown } | undefined)?.status)
        : null;
      const decision = nextSelfServeVerification({
        current,
        requested: input.status,
        emailDomain: input.emailDomain,
      });
      if (decision.action === 'leave') return decision.status;
      const row = {
        user_id: input.userId,
        status: decision.status,
        method: input.method,
        email_domain: input.emailDomain,
        matched_dealership_id: input.matchedDealershipId,
        updated_at: new Date().toISOString(),
      };
      const write = decision.action === 'insert'
        ? await client.from('dealer_verifications').insert(row)
        : await client.from('dealer_verifications').update(row).eq('user_id', input.userId).neq('status', 'rejected').select('status');
      if (write.error) return 'unavailable';
      if (decision.action === 'update') {
        const saved = Array.isArray(write.data) ? write.data[0] : null;
        if (!saved) return 'rejected';
      }
      return decision.status;
    },
    async emailForUser(userId) {
      const found = await client.from('profiles').select('id, email').eq('id', userId).limit(1);
      if (found.error) return 'unavailable';
      const row = Array.isArray(found.data) ? found.data[0] as { email?: unknown } | undefined : undefined;
      return text(row?.email);
    },
    async rejectedMailbox(email) {
      const key = mailboxKey(email);
      if (!key) return false;
      const at = key.lastIndexOf('@');
      const local = ilikeLiteral(key.slice(0, at));
      const domain = ilikeLiteral(key.slice(at + 1));
      const exact = await client.from('profiles').select('id, email').ilike('email', ilikeLiteral(key)).limit(20);
      if (exact.error) return 'unavailable';
      const tagged = await client.from('profiles').select('id, email').ilike('email', `${local}+%@${domain}`).limit(50);
      if (tagged.error) return 'unavailable';
      const ids = profileIds(exact.data, tagged.data, key);
      if (tagged.data && Array.isArray(tagged.data) && tagged.data.length >= 50) return true;
      if (ids.length === 0) return false;
      const rejected = await client
        .from('dealer_verifications')
        .select('user_id')
        .in('user_id', ids)
        .eq('status', 'rejected')
        .limit(1);
      if (rejected.error) return 'unavailable';
      return Array.isArray(rejected.data) && rejected.data.length > 0;
    },
    async websiteDomain(dealershipId) {
      const found = await client
        .from('dealerships')
        .select('marketcheck_website_url')
        .eq('id', dealershipId)
        .limit(1);
      if (found.error) return 'unavailable';
      const row = Array.isArray(found.data) ? found.data[0] as { marketcheck_website_url?: unknown } | undefined : undefined;
      return registrableDomainOfWebsite(text(row?.marketcheck_website_url));
    },
  };
}

async function withEmails(client: TeamDb, rows: JoinRequestRow[]): Promise<JoinRequestRow[] | 'unavailable'> {
  if (rows.length === 0) return rows;
  const listed = await client.from('profiles').select('id, email').in('id', rows.map((row) => row.userId)).limit(100);
  if (listed.error || !Array.isArray(listed.data)) return rows;
  const emails = new Map<string, string>();
  for (const row of listed.data) {
    if (!row || typeof row !== 'object') continue;
    const record = row as { id?: unknown; email?: unknown };
    if (typeof record.id === 'string' && typeof record.email === 'string') emails.set(record.id, record.email);
  }
  return rows.map((row) => ({ ...row, email: emails.get(row.userId) ?? null }));
}

export async function userHasOpenInvite(email: string | null | undefined): Promise<boolean> {
  if (!email || !process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) return false;
  try {
    const listed = await createTeamStore().listForEmail(email, new Date().toISOString());
    return listed !== 'unavailable' && listed.length > 0;
  } catch {
    return false;
  }
}
