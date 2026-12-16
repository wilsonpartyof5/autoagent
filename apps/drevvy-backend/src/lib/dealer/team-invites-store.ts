import { createAdminClient } from '@/lib/supabase/admin';

const recordedUntil = new Map<string, number>();
const RECORD_TTL_MS = 60 * 60 * 1000;

/** Upserts the owned mailbox index. No-ops when the desk is not configured. */
export async function recordDealerMailbox(userId: string, nowMs = Date.now()): Promise<void> {
  if (!userId) return;
  const until = recordedUntil.get(userId);
  if (until !== undefined && until > nowMs) return;
  if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) return;
  if (recordedUntil.size > 20_000) {
    const now = nowMs;
    for (const [id, expires] of recordedUntil) {
      if (expires <= now) recordedUntil.delete(id);
    }
    if (recordedUntil.size > 20_000) recordedUntil.clear();
  }
  recordedUntil.set(userId, nowMs + RECORD_TTL_MS);
  try {
    const admin = createAdminClient();
    const saved = await admin.rpc('dealer_record_mailbox', { p_user_id: userId });
    if (saved.error) recordedUntil.delete(userId);
  } catch {
    recordedUntil.delete(userId);
  }
}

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
  delete: () => Builder;
};

type TeamDb = {
  from: (table: string) => Builder;
  rpc: (fn: string, args: Record<string, unknown>) => Promise<QueryResult>;
};

function db(): TeamDb {
  return createAdminClient() as unknown as TeamDb;
}

function missingTeamTable(message: string | undefined): boolean {
  return /does not exist|schema cache|could not find the table/i.test(message ?? '');
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

export type AuthUserRecord = { id: string; email: string | null };

export type AuthDirectory = {
  emailForUser(userId: string): Promise<string | null | 'unavailable'>;
  usersWithMailbox(email: string): Promise<AuthUserRecord[] | 'unavailable' | 'truncated'>;
  emailsForUsers(userIds: readonly string[]): Promise<AuthUserRecord[] | 'unavailable'>;
};

type AuthDirectoryOptions = {
  getUserById?: (userId: string) => Promise<{ email: string | null } | null | 'unavailable'>;
  usersForMailbox?: (email: string) => Promise<AuthUserRecord[] | 'unavailable' | 'truncated'>;
  emailsForUsers?: (userIds: readonly string[]) => Promise<AuthUserRecord[] | 'unavailable'>;
};

export function createAuthDirectory(options: AuthDirectoryOptions = {}): AuthDirectory {
  return {
    async emailForUser(userId) {
      if (options.getUserById) {
        const found = await options.getUserById(userId);
        if (found === 'unavailable') return 'unavailable';
        return text(found?.email);
      }
      try {
        const admin = createAdminClient();
        const found = await admin.auth.admin.getUserById(userId);
        if (found.error) return 'unavailable';
        return text(found.data.user?.email);
      } catch {
        return 'unavailable';
      }
    },
    async usersWithMailbox(email) {
      const key = mailboxKey(email);
      if (!key) return [];
      if (options.usersForMailbox) return options.usersForMailbox(key);
      try {
        const admin = createAdminClient();
        const found = await admin.rpc('dealer_auth_users_for_mailbox', { p_email: key });
        if (found.error) return 'unavailable';
        return usersFromMailboxRpc(found.data);
      } catch {
        return 'unavailable';
      }
    },
    async emailsForUsers(userIds) {
      if (userIds.length === 0) return [];
      if (options.emailsForUsers) return options.emailsForUsers(userIds);
      try {
        const admin = createAdminClient();
        const found = await admin.rpc('dealer_auth_emails_for_ids', { p_ids: [...userIds] });
        if (found.error) return 'unavailable';
        const parsed = usersFromEmailRpc(found.data);
        return parsed ?? 'unavailable';
      } catch {
        return 'unavailable';
      }
    },
  };
}

function usersFromMailboxRpc(data: unknown): AuthUserRecord[] | 'truncated' | 'unavailable' {
  if (!data || typeof data !== 'object') return 'unavailable';
  const record = data as { users?: unknown; truncated?: unknown };
  if (record.truncated === true) return 'truncated';
  return usersFromEmailRpc(record.users) ?? 'unavailable';
}

function usersFromEmailRpc(data: unknown): AuthUserRecord[] | null {
  if (!Array.isArray(data)) return null;
  const records: AuthUserRecord[] = [];
  for (const row of data) {
    if (!row || typeof row !== 'object') continue;
    const record = row as { id?: unknown; email?: unknown };
    if (typeof record.id !== 'string') continue;
    records.push({ id: record.id, email: typeof record.email === 'string' ? record.email : null });
  }
  return records;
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

export function createTeamStore(client: TeamDb = db(), auth: AuthDirectory = createAuthDirectory()): TeamStore {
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
        .order('expires_at', { ascending: true })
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
        .order('expires_at', { ascending: true })
        .limit(20);
      if (listed.error) return missingTeamTable(listed.error.message) ? 'unavailable' : 'unavailable';
      return (Array.isArray(listed.data) ? listed.data : []).flatMap((row) => {
        const invite = inviteFrom(row);
        return invite ? [invite] : [];
      });
    },
    async acceptInvite(invite, userId, nowIso, email) {
      const saved = await client.rpc('accept_dealer_invite', {
        p_invite_id: invite.id,
        p_user_id: userId,
        p_email: email,
        p_now: nowIso,
      });
      if (saved.error) return 'unavailable';
      const status = text(saved.data);
      if (status === 'accepted' || status === 'missing') return status;
      return 'unavailable';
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
        .order('created_at', { ascending: true })
        .order('id', { ascending: true })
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
      return withEmails(auth, rows);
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
      return auth.emailForUser(userId);
    },
    async rejectedMailbox(email) {
      const key = mailboxKey(email);
      if (!key) return false;
      const stamped = await client
        .from('dealer_verifications')
        .select('user_id')
        .eq('mailbox_key', key)
        .eq('status', 'rejected')
        .limit(1);
      if (stamped.error) return 'unavailable';
      if (Array.isArray(stamped.data) && stamped.data.length > 0) return true;
      const users = await auth.usersWithMailbox(key);
      if (users === 'unavailable') return 'unavailable';
      if (users === 'truncated') return true;
      const ids = users.filter((user) => mailboxKey(user.email) === key).map((user) => user.id);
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

async function withEmails(auth: AuthDirectory, rows: JoinRequestRow[]): Promise<JoinRequestRow[]> {
  if (rows.length === 0) return rows;
  const listed = await auth.emailsForUsers(rows.map((row) => row.userId));
  if (listed === 'unavailable') return rows.map((row) => ({ ...row, email: null }));
  const emails = new Map(listed.map((user) => [user.id, user.email]));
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
