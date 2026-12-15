import { createAdminClient } from '@/lib/supabase/admin';

import { registrableDomainOfWebsite } from './website-domain';
import { missingVerificationRelation } from './verification';
import type { InviteRole, } from './team-invites';
import type { JoinRequestRow, OpenInvite, TeamStore } from './team-invites-http';

type QueryResult = { data: unknown; error: { message: string; code?: string } | null };

type Builder = {
  select: (columns: string) => Builder;
  eq: (column: string, value: string) => Builder & PromiseLike<QueryResult>;
  ilike: (column: string, value: string) => Builder;
  is: (column: string, value: null) => Builder;
  gt: (column: string, value: string) => Builder;
  in: (column: string, values: readonly string[]) => Builder;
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
        .select('id, dealership_id, email, role, token_hash, expires_at')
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
        .select('id, dealership_id, email, role, token_hash, expires_at, accepted_at, revoked_at')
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
        .select('id, dealership_id, email, role, token_hash, expires_at')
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
    async acceptInvite(invite, userId, nowIso) {
      const member = await client.from('user_dealerships').insert({
        user_id: userId,
        dealership_id: invite.dealershipId,
        role: invite.role,
      });
      if (member.error && member.error.code !== '23505' && !/duplicate key/i.test(member.error.message)) {
        return 'unavailable';
      }
      const saved = await client.from('dealer_invites').update({ accepted_at: nowIso }).eq('id', invite.id);
      if (saved.error) return 'unavailable';
      return 'accepted';
    },
    async findDealershipByDomain(domain) {
      const listed = await client
        .from('dealerships')
        .select('id, name, marketcheck_website_url')
        .ilike('marketcheck_website_url', `%${domain.replace(/[\\%_]/g, (char) => `\\${char}`)}%`)
        .limit(20);
      if (listed.error) return 'unavailable';
      const rows = Array.isArray(listed.data) ? listed.data : [];
      for (const row of rows) {
        if (!row || typeof row !== 'object') continue;
        const record = row as { id?: unknown; name?: unknown; marketcheck_website_url?: unknown };
        const website = text(record.marketcheck_website_url);
        if (registrableDomainOfWebsite(website) !== domain) continue;
        const id = text(record.id);
        if (!id) continue;
        return { id, name: text(record.name) ?? 'Dealership', website };
      }
      return null;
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
      if (current === 'verified') return 'recorded';
      if (current && input.status !== 'verified') return 'recorded';
      const row = {
        user_id: input.userId,
        status: input.status,
        method: input.method,
        email_domain: input.emailDomain,
        matched_dealership_id: input.matchedDealershipId,
        updated_at: new Date().toISOString(),
      };
      const write = current
        ? await client.from('dealer_verifications').update(row).eq('user_id', input.userId)
        : await client.from('dealer_verifications').insert(row);
      if (write.error) return 'unavailable';
      return 'recorded';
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
