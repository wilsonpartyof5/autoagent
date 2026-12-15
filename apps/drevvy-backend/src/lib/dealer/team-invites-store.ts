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
  delete: () => Builder;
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

const AUTH_PAGE_SIZE = 200;
const AUTH_PAGE_CAP = 5;

export type AuthUserRecord = { id: string; email: string | null };

export type AuthDirectory = {
  emailForUser(userId: string): Promise<string | null | 'unavailable'>;
  usersWithMailbox(email: string): Promise<AuthUserRecord[] | 'unavailable' | 'truncated'>;
};

type AuthDirectoryOptions = {
  fetchImpl?: typeof fetch;
  url?: string | null;
  serviceKey?: string | null;
  getUserById?: (userId: string) => Promise<{ email: string | null } | null | 'unavailable'>;
};

export function createAuthDirectory(options: AuthDirectoryOptions = {}): AuthDirectory {
  const fetchImpl = options.fetchImpl ?? fetch;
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
      const url = options.url === undefined ? process.env.NEXT_PUBLIC_SUPABASE_URL : options.url;
      const serviceKey = options.serviceKey === undefined ? process.env.SUPABASE_SERVICE_ROLE_KEY : options.serviceKey;
      if (!url || !serviceKey) return 'unavailable';
      const at = key.lastIndexOf('@');
      const local = key.slice(0, at);
      const found = new Map<string, AuthUserRecord>();
      for (const filter of [key, `${local}+`]) {
        const page = await listAuthUsers(fetchImpl, url, serviceKey, filter);
        if (page === 'unavailable' || page === 'truncated') return page;
        for (const user of page) {
          if (mailboxKey(user.email) === key) found.set(user.id, user);
        }
      }
      return [...found.values()];
    },
  };
}

async function listAuthUsers(
  fetchImpl: typeof fetch,
  url: string,
  serviceKey: string,
  filter: string,
): Promise<AuthUserRecord[] | 'unavailable' | 'truncated'> {
  const collected: AuthUserRecord[] = [];
  for (let page = 1; page <= AUTH_PAGE_CAP; page += 1) {
    let response: Response;
    try {
      const endpoint = new URL('/auth/v1/admin/users', url);
      endpoint.searchParams.set('page', String(page));
      endpoint.searchParams.set('per_page', String(AUTH_PAGE_SIZE));
      endpoint.searchParams.set('filter', filter);
      response = await fetchImpl(endpoint, {
        headers: {
          apikey: serviceKey,
          authorization: `Bearer ${serviceKey}`,
        },
      });
    } catch {
      return 'unavailable';
    }
    if (!response.ok) return 'unavailable';
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return 'unavailable';
    }
    const users = authUsersFrom(body);
    if (!users) return 'unavailable';
    collected.push(...users);
    const totalHeader = response.headers.get('x-total-count');
    const total = totalHeader === null ? null : Number(totalHeader);
    if (totalHeader !== null && !Number.isFinite(total)) return 'unavailable';
    if (users.length < AUTH_PAGE_SIZE) return collected;
    if (total !== null && collected.length >= total) return collected;
  }
  return 'truncated';
}

function authUsersFrom(body: unknown): AuthUserRecord[] | null {
  const list = Array.isArray(body)
    ? body
    : body && typeof body === 'object' && Array.isArray((body as { users?: unknown }).users)
      ? (body as { users: unknown[] }).users
      : null;
  if (!list) return null;
  const records: AuthUserRecord[] = [];
  for (const row of list) {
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
      const duplicate = Boolean(
        member.error && (member.error.code === '23505' || /duplicate key/i.test(member.error.message)),
      );
      if (member.error && !duplicate) {
        const released = await client
          .from('dealer_invites')
          .update({ accepted_at: null })
          .eq('id', invite.id)
          .eq('accepted_at', nowIso)
          .select('id');
        if (released.error) return 'unavailable';
        return 'unavailable';
      }
      // The claim and the membership insert are separate statements. Re-read the
      // invite and remove a membership this call inserted if the invite was
      // revoked in between. A crash between those writes still needs a transaction.
      const current = await client
        .from('dealer_invites')
        .select('id, revoked_at')
        .eq('id', invite.id)
        .limit(1);
      if (current.error || !Array.isArray(current.data)) return 'unavailable';
      const row = current.data[0] as { revoked_at?: unknown } | undefined;
      if (row && !text(row.revoked_at)) return 'accepted';
      if (!duplicate) {
        const removed = await client
          .from('user_dealerships')
          .delete()
          .eq('user_id', userId)
          .eq('dealership_id', invite.dealershipId);
        if (removed.error) return 'unavailable';
      }
      return 'missing';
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
      const users = await auth.usersWithMailbox(key);
      if (users === 'unavailable') return 'unavailable';
      if (users === 'truncated') return true;
      const ids = users.map((user) => user.id);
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
  const next: JoinRequestRow[] = [];
  for (const row of rows) {
    const email = await auth.emailForUser(row.userId);
    next.push({ ...row, email: email && email !== 'unavailable' ? email : null });
  }
  return next;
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
