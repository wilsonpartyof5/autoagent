/**
 * Service-role reads and writes for self-serve onboarding.
 * Alias lookups use the Phase 2A `domain` column plus rooftop or group id.
 * The Telnyx sending-domain column is neither selected nor written here.
 */

import { createClient as createJwtClient, type User } from '@supabase/supabase-js';

import { createAdminClient } from '@/lib/supabase/admin';
import { createClient } from '@/lib/supabase/server';

import type {
  OnboardingAlias,
  OnboardingDealership,
  OnboardingMembership,
  OnboardingRepository,
  VerifiedOnboardingUser,
} from './self-serve-onboarding';
import { nextSelfServeVerification } from './verification';
import { QA_CANONICAL_WEBSITE, QA_DEALERSHIP_KEY, SELF_SERVE_CLAIMANT_ROLE } from './work-email';

const DEALERSHIP_COLUMNS = 'id, name, marketcheck_website_url, onboard_source, is_qa, marketcheck_dealer_id, dealer_group_id, created_by';
const ALIAS_COLUMNS = 'domain, dealership_id, dealer_group_id, is_qa, expires_at';

type Admin = ReturnType<typeof createAdminClient>;

export async function loadVerifiedOnboardingUser(request: Request): Promise<VerifiedOnboardingUser | null> {
  const token = bearerToken(request.headers.get('authorization'));
  if (token) {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const publishableKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    if (!url || !publishableKey) return null;
    const supabase = createJwtClient(url, publishableKey, {
      global: { headers: { Authorization: `Bearer ${token}` } },
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const { data: { user }, error } = await supabase.auth.getUser(token);
    if (error || !user) return null;
    return verifiedUser(user);
  }

  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return null;
  return verifiedUser(user);
}

export function createSupabaseOnboardingRepository(admin?: Admin): OnboardingRepository {
  let resolved = admin;
  const db = (): Admin => {
    if (!resolved) resolved = createAdminClient();
    return resolved;
  };
  return {
    async findWebsiteCandidates(registrableDomain, canonicalUrl) {
      const exact = await db().from('dealerships').select(DEALERSHIP_COLUMNS).eq('marketcheck_website_url', canonicalUrl).limit(5);
      if (exact.error) throw storeError(exact.error);
      const loose = await db()
        .from('dealerships')
        .select(DEALERSHIP_COLUMNS)
        .ilike('marketcheck_website_url', `%${ilikeLiteral(registrableDomain)}%`)
        .limit(100);
      if (loose.error) throw storeError(loose.error);
      return dedupeDealerships([...(exact.data ?? []), ...(loose.data ?? [])].map(dealershipFromRow));
    },
    async findDealershipsByIds(ids) {
      if (ids.length === 0) return [];
      const { data, error } = await db().from('dealerships').select(DEALERSHIP_COLUMNS).in('id', [...ids]).limit(50);
      if (error) throw storeError(error);
      return (data ?? []).map(dealershipFromRow);
    },
    async findDealershipsInGroup(groupId) {
      const { data, error } = await db().from('dealerships').select(DEALERSHIP_COLUMNS).eq('dealer_group_id', groupId).limit(50);
      if (error) throw storeError(error);
      return (data ?? []).map(dealershipFromRow);
    },
    async findQaDealership() {
      const byKey = await db()
        .from('dealerships')
        .select(DEALERSHIP_COLUMNS)
        .eq('marketcheck_dealer_id', QA_DEALERSHIP_KEY)
        .eq('is_qa', true)
        .limit(1);
      if (byKey.error) throw storeError(byKey.error);
      const keyed = (byKey.data ?? []).map(dealershipFromRow)[0];
      if (keyed) return keyed;
      const bySite = await db()
        .from('dealerships')
        .select(DEALERSHIP_COLUMNS)
        .eq('onboard_source', 'qa')
        .eq('is_qa', true)
        .eq('marketcheck_website_url', QA_CANONICAL_WEBSITE)
        .limit(1);
      if (bySite.error) throw storeError(bySite.error);
      return (bySite.data ?? []).map(dealershipFromRow)[0] ?? null;
    },
    async aliasesForDomain(domain) {
      const { data, error } = await db().from('dealer_alias_domains').select(ALIAS_COLUMNS).ilike('domain', ilikeLiteral(domain)).limit(20);
      if (error) throw storeError(error);
      return (data ?? []).map(aliasFromRow).filter((row): row is OnboardingAlias => row !== null);
    },
    async memberships(dealershipId) {
      const { data, error } = await db()
        .from('user_dealerships')
        .select('user_id, dealership_id, role')
        .eq('dealership_id', dealershipId)
        .limit(200);
      if (error) throw storeError(error);
      return (data ?? []).flatMap(membershipFromRow);
    },
    async insertDealership(input) {
      const { data, error } = await db().from('dealerships').insert({
        name: input.name,
        marketcheck_website_url: input.websiteUrl,
        marketcheck_dealer_id: input.marketcheckDealerId,
        onboard_source: input.onboardSource,
        is_qa: input.isQa,
        created_by: input.createdBy,
      }).select(DEALERSHIP_COLUMNS).single();
      if (error) {
        if (isUniqueViolation(error)) return { ok: false, conflict: true };
        throw storeError(error);
      }
      return { ok: true, dealership: dealershipFromRow(data) };
    },
    async claimDealership(id, createdBy) {
      const patch: { onboard_source: 'self_serve'; is_qa: false; created_by?: string } = {
        onboard_source: 'self_serve',
        is_qa: false,
      };
      if (createdBy) patch.created_by = createdBy;
      const { error } = await db()
        .from('dealerships')
        .update(patch)
        .eq('id', id)
        .eq('is_qa', false)
        .or('onboard_source.is.null,onboard_source.neq.qa');
      if (error) throw storeError(error);
    },
    async grantOwner(userId, dealershipId) {
      const { error } = await db().from('user_dealerships').insert({
        user_id: userId,
        dealership_id: dealershipId,
        role: SELF_SERVE_CLAIMANT_ROLE,
      });
      if (!error) return 'inserted';
      if (!isUniqueViolation(error)) throw storeError(error);
      const existing = await db()
        .from('user_dealerships')
        .select('role')
        .eq('user_id', userId)
        .eq('dealership_id', dealershipId)
        .limit(1);
      if (existing.error) throw storeError(existing.error);
      const role = text((existing.data ?? [])[0]?.role).toLowerCase();
      if (role === SELF_SERVE_CLAIMANT_ROLE) return 'already_owner';
      return 'blocked';
    },
    async claimSelfServe(input) {
      const { data, error } = await db().rpc('claim_self_serve_dealership', {
        p_user_id: input.userId,
        p_website_root: input.websiteRoot,
        p_canonical_url: input.canonicalUrl,
        p_name: input.name,
        p_ip_hash: input.ipHash,
        p_match: input.match,
        p_dealership_id: input.dealershipId,
      });
      if (error) throw storeError(error);
      const record = data && typeof data === 'object' ? data as Record<string, unknown> : {};
      const dealershipId = text(record.dealership_id);
      if (record.ok === true && dealershipId) return { ok: true as const, dealershipId };
      if (record.error === 'claimed') return { ok: false as const, error: 'claimed' as const };
      throw storeError({ code: 'claim_rejected' });
    },
    async requestJoin(input) {
      const saved = await db().from('dealer_join_requests').insert({
        dealership_id: input.dealershipId,
        user_id: input.userId,
        email_domain: input.emailDomain,
        status: 'pending',
      });
      if (!saved.error) return 'requested';
      if (saved.error.code === '23505' || /duplicate key/i.test(saved.error.message ?? '')) return 'requested';
      if (/does not exist|schema cache|could not find the table/i.test(saved.error.message ?? '')) return 'unavailable';
      throw storeError(saved.error);
    },
    async recordVerification(input) {
      const existing = await db()
        .from('dealer_verifications')
        .select('status')
        .eq('user_id', input.userId)
        .maybeSingle();
      if (existing.error) {
        if (missingVerificationTable(existing.error.message)) return 'unavailable';
        throw storeError(existing.error);
      }
      const current = text((existing.data as { status?: unknown } | null)?.status);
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
      if (decision.action === 'insert') {
        const inserted = await db().from('dealer_verifications').insert(row);
        if (inserted.error) {
          if (missingVerificationTable(inserted.error.message)) return 'unavailable';
          if (isUniqueViolation(inserted.error)) {
            const again = await db()
              .from('dealer_verifications')
              .select('status')
              .eq('user_id', input.userId)
              .maybeSingle();
            if (again.error) return 'unavailable';
            const status = text((again.data as { status?: unknown } | null)?.status);
            if (status === 'rejected' || status === 'verified' || status === 'pending') return status;
            return 'pending';
          }
          throw storeError(inserted.error);
        }
        return decision.status;
      }
      const write = await db()
        .from('dealer_verifications')
        .update(row)
        .eq('user_id', input.userId)
        .neq('status', 'rejected')
        .select('status');
      if (write.error) {
        if (missingVerificationTable(write.error.message)) return 'unavailable';
        throw storeError(write.error);
      }
      const saved = Array.isArray(write.data) ? write.data[0] as { status?: unknown } | undefined : null;
      if (!saved) return 'rejected';
      return decision.status;
    },
    async insertSecurityEvent(input) {
      const { error } = await db().from('security_events').insert({
        event_type: input.eventType,
        actor_user_id: input.actorUserId,
        actor_role: input.actorRole,
        dealership_id: input.dealershipId,
        target_type: input.dealershipId ? 'dealership' : null,
        target_id: input.dealershipId,
        ip_hash: input.ipHash,
        metadata: input.metadata,
      });
      if (error) throw storeError(error);
    },
  };
}

function verifiedUser(user: User): VerifiedOnboardingUser | null {
  if (!user.id) return null;
  const email = typeof user.email === 'string' ? user.email : '';
  const confirmed = typeof user.email_confirmed_at === 'string' && user.email_confirmed_at.trim()
    ? user.email_confirmed_at
    : null;
  return { id: user.id, email, emailConfirmedAt: confirmed };
}

function bearerToken(authorization: string | null): string | null {
  if (!authorization) return null;
  const match = authorization.match(/^Bearer\s+(\S+)$/i);
  return match?.[1] ?? null;
}

function dealershipFromRow(row: unknown): OnboardingDealership {
  const record = row && typeof row === 'object' ? row as Record<string, unknown> : {};
  return {
    id: text(record.id),
    name: text(record.name) || 'Rooftop',
    websiteUrl: textOrNull(record.marketcheck_website_url),
    onboardSource: textOrNull(record.onboard_source),
    isQa: record.is_qa === true,
    marketcheckDealerId: textOrNull(record.marketcheck_dealer_id),
    dealerGroupId: textOrNull(record.dealer_group_id),
    createdBy: textOrNull(record.created_by),
  };
}

function aliasFromRow(row: unknown): OnboardingAlias | null {
  const record = row && typeof row === 'object' ? row as Record<string, unknown> : {};
  const domain = text(record.domain).toLowerCase();
  if (!domain) return null;
  return {
    domain,
    dealershipId: textOrNull(record.dealership_id),
    dealerGroupId: textOrNull(record.dealer_group_id),
    isQa: record.is_qa === true,
    expiresAt: textOrNull(record.expires_at),
  };
}

function membershipFromRow(row: unknown): OnboardingMembership[] {
  const record = row && typeof row === 'object' ? row as Record<string, unknown> : {};
  const userId = text(record.user_id);
  const dealershipId = text(record.dealership_id);
  if (!userId || !dealershipId) return [];
  return [{
    userId,
    dealershipId,
    role: textOrNull(record.role),
  }];
}

function dedupeDealerships(rows: OnboardingDealership[]): OnboardingDealership[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    if (!row.id || seen.has(row.id)) return false;
    seen.add(row.id);
    return true;
  });
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function textOrNull(value: unknown): string | null {
  const parsed = text(value);
  return parsed || null;
}

function ilikeLiteral(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

function isUniqueViolation(error: { code?: string; message?: string }): boolean {
  return error.code === '23505' || /duplicate key/i.test(error.message ?? '');
}

function missingVerificationTable(message: string | undefined): boolean {
  return /dealer_verifications/i.test(message ?? '')
    && /does not exist|schema cache|could not find the table/i.test(message ?? '');
}

function storeError(error: { code?: string; message?: string }): Error {
  console.error(JSON.stringify({
    event: 'dealer_onboarding_store_failed',
    code: error.code ?? 'unknown',
  }));
  return new Error('dealer_onboarding_store_failed');
}
