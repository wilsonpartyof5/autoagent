/**
 * Sign-in codes go only to a rooftop member or a platform admin.
 * Free inboxes and unknown work emails share one answer so the response
 * does not say which of those cases it was, or whether an auth user exists.
 */

import { createAdminClient } from '@/lib/supabase/admin';

import { missingVerificationRelation } from './verification';

export type DealerSignInEligibility = 'eligible' | 'unknown_dealership' | 'lookup_failed';

export type DealerProfileMatch = {
  id: string;
  platformRole: string | null;
  hasMembership: boolean;
  hasVerification?: boolean;
};

export type DealerSignInDirectory = {
  findByEmail: (email: string) => Promise<DealerProfileMatch[]>;
};

type ProfileQuery = {
  from: (table: string) => {
    select: (columns: string) => ProfileFilter;
  };
};

type ProfileFilter = {
  ilike: (column: string, pattern: string) => {
    limit: (count: number) => PromiseLike<{ data: unknown; error: { message: string } | null }>;
  };
  eq: (column: string, value: string) => {
    limit: (count: number) => PromiseLike<{ data: unknown; error: { message: string } | null }>;
  };
};

/** LIKE/ILIKE wildcards in a mailbox must stay literal. */
export function literalIlike(email: string): string {
  return email.replace(/[\\%_]/g, (char) => `\\${char}`);
}

export async function dealerSignInEligibility(
  email: string,
  directory: DealerSignInDirectory,
): Promise<DealerSignInEligibility> {
  try {
    const rows = await directory.findByEmail(email);
    const eligible = rows.some((row) => (
      row.platformRole === 'platform_admin' || row.hasMembership || row.hasVerification === true
    ));
    return eligible ? 'eligible' : 'unknown_dealership';
  } catch {
    return 'lookup_failed';
  }
}

export async function lookupDealerSignInEligibility(email: string): Promise<DealerSignInEligibility> {
  // The generated client type is too deep to pass through this narrow query shape.
  const admin = createAdminClient() as unknown as ProfileQuery;
  return dealerSignInEligibility(email, createDealerSignInDirectory(admin));
}

export function createDealerSignInDirectory(admin: ProfileQuery): DealerSignInDirectory {
  return {
    async findByEmail(email: string) {
      const profiles = await admin
        .from('profiles')
        .select('id, platform_role')
        .ilike('email', literalIlike(email))
        .limit(5);
      if (profiles.error) throw new Error('profile_lookup_failed');
      const rows = Array.isArray(profiles.data) ? profiles.data : [];
      const matches: DealerProfileMatch[] = [];
      for (const row of rows) {
        if (!row || typeof row !== 'object') continue;
        const record = row as { id?: unknown; platform_role?: unknown };
        if (typeof record.id !== 'string' || record.id.length === 0) continue;
        const memberships = await admin
          .from('user_dealerships')
          .select('dealership_id')
          .eq('user_id', record.id)
          .limit(1);
        if (memberships.error) throw new Error('membership_lookup_failed');
        const hasMembership = Array.isArray(memberships.data) && memberships.data.length > 0;
        const platformRole = typeof record.platform_role === 'string' ? record.platform_role : null;
        let hasVerification = false;
        if (!hasMembership && platformRole !== 'platform_admin') {
          const verification = await admin
            .from('dealer_verifications')
            .select('status')
            .eq('user_id', record.id)
            .limit(1);
          if (verification.error) {
            if (!missingVerificationRelation(verification.error.message)) {
              throw new Error('verification_lookup_failed');
            }
          } else {
            const status = Array.isArray(verification.data)
              ? (verification.data[0] as { status?: unknown } | undefined)?.status
              : null;
            hasVerification = status === 'pending' || status === 'rejected' || status === 'verified';
          }
        }
        if (!hasMembership && platformRole !== 'platform_admin' && !hasVerification) {
          const invites = await admin
            .from('dealer_invites')
            .select('id')
            .ilike('email', literalIlike(email))
            .limit(1);
          if (invites.error) {
            if (!missingVerificationRelation(invites.error.message)) throw new Error('invite_lookup_failed');
          } else if (Array.isArray(invites.data) && invites.data.length > 0) {
            hasVerification = true;
          }
        }
        matches.push({
          id: record.id,
          platformRole,
          hasMembership,
          hasVerification,
        });
      }
      return matches;
    },
  };
}
