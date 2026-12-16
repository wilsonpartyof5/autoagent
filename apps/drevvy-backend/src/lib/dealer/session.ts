import { createClient as createJwtClient, type User } from '@supabase/supabase-js';
import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { redirect } from 'next/navigation';

import {
  verifyBearerToken,
  type BearerAuthOptions,
  type BearerGetUserResult,
} from '@/lib/auth/verified-token-cache';
import { createAdminClient } from '@/lib/supabase/admin';
import { createClient } from '@/lib/supabase/server';
import {
  DEMO_DEALER_COOKIE,
  demoSessionSecret,
  isDemoDeskAllowed,
  openDemoDealerSession,
} from './demo-session';
import { recordDealerMailbox, userHasOpenInvite } from './team-invites-store';
import { type VerificationState } from './verification';
import { readDealerVerification } from './verification-store';
import {
  CANONICAL_DEALER_ROLES,
  highestDealerRole as highestCanonicalDealerRole,
  mapCanonicalDealerRole,
  roleIsOwnerOrGm,
  roleMaySwitchAllMemberships,
  type DealerRole,
} from './roles';

export const DEALER_ROLES = CANONICAL_DEALER_ROLES;
export type { DealerRole };

export type DealerRooftop = {
  id: string;
  name: string;
  role: DealerRole;
};

export type DealerSession = {
  /** `demo` is the invite walkthrough. It never reads or writes live rooftop rows. */
  source: 'live' | 'demo';
  userId: string;
  email: string;
  displayName: string;
  initials: string;
  role: DealerRole;
  rooftops: DealerRooftop[];
  canSwitchAllRooftops: boolean;
  /**
   * profiles.platform_role = platform_admin for this signed-in user.
   * Independent of rooftop membership. Demo sessions are never platform admins.
   */
  platformAdmin: boolean;
  /** Absent when the verification table is not available yet. */
  verificationStatus?: 'pending' | 'verified' | 'rejected';
};

export class DealerAuthError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message);
    this.name = 'DealerAuthError';
  }
}

export function dealerPreviewEnabled(
  env: { NODE_ENV?: string; ADMIN_PREVIEW?: string; DEALER_PREVIEW?: string } = process.env,
): boolean {
  return env.NODE_ENV !== 'production'
    && (env.DEALER_PREVIEW === '1' || env.ADMIN_PREVIEW === '1');
}

export function mapDealerRole(raw: string | null | undefined): DealerRole {
  return mapCanonicalDealerRole(raw);
}

export function highestDealerRole(roles: readonly DealerRole[]): DealerRole {
  return highestCanonicalDealerRole(roles);
}

export function dealerDisplayName(email: string | null | undefined, fallback = 'Dealer'): string {
  const local = (email ?? '').split('@')[0]?.trim() ?? '';
  if (!local) return fallback;
  const token = local.split(/[._-]/)[0] ?? local;
  if (!token) return fallback;
  return token.charAt(0).toUpperCase() + token.slice(1);
}

export function dealerInitials(displayName: string, email: string | null | undefined): string {
  const fromName = displayName.trim().split(/\s+/).filter(Boolean);
  if (fromName.length >= 2) {
    return `${fromName[0][0] ?? ''}${fromName[1][0] ?? ''}`.toUpperCase();
  }
  const local = (email ?? displayName).split('@')[0] ?? 'D';
  return local.slice(0, 2).toUpperCase() || 'D';
}

export function sessionRooftopIds(session: DealerSession, requested?: string | null): string[] {
  const ids = session.rooftops.map((rooftop) => rooftop.id);
  if (!requested || requested === 'all') return ids;
  return ids.includes(requested) ? [requested] : [];
}

/** Role on one rooftop. Never the caller's highest role across memberships. */
export function ownerGmOnRooftop(session: DealerSession, rooftopId: string): boolean {
  return session.rooftops.some((rooftop) => rooftop.id === rooftopId && roleIsOwnerOrGm(rooftop.role));
}

/**
 * Billing scope. A named rooftop requires owner or gm on that rooftop.
 * With no selection, only rooftops where this user is owner or gm are included.
 */
export function billingRooftopIds(session: DealerSession, requested?: string | null): string[] {
  if (requested && requested !== 'all') {
    if (!ownerGmOnRooftop(session, requested)) {
      throw new DealerAuthError(
        'Owner/GM access is required for this rooftop.',
        403,
        'forbidden',
      );
    }
    return [requested];
  }
  const ids = session.rooftops
    .filter((rooftop) => roleIsOwnerOrGm(rooftop.role))
    .map((rooftop) => rooftop.id);
  if (ids.length === 0) {
    throw new DealerAuthError(
      'Owner/GM access is required for this rooftop.',
      403,
      'forbidden',
    );
  }
  return ids;
}

function parseBearerToken(authorization: string | null): string | null {
  if (!authorization) return null;
  const match = authorization.match(/^Bearer\s+(\S+)$/i);
  return match?.[1] ?? null;
}

const MEMBERSHIP_COLUMNS = 'dealership_id, role, dealerships(id, name)';

type MembershipAdmin = {
  from: (table: string) => {
    select: (columns: string) => {
      eq: (
        column: string,
        value: string,
      ) => PromiseLike<{ data: unknown; error: { message: string } | null }>;
    };
  };
};

export async function loadDealerMemberships(
  userId: string,
  admin: MembershipAdmin = createAdminClient() as unknown as MembershipAdmin,
): Promise<DealerRooftop[]> {
  const memberships = await admin
    .from('user_dealerships')
    .select(MEMBERSHIP_COLUMNS)
    .eq('user_id', userId);
  if (memberships.error) {
    console.error(JSON.stringify({
      event: 'dealer_memberships_failed',
      message: memberships.error.message,
    }));
    throw new DealerAuthError('Drevvy could not load rooftop access.', 503, 'service_unavailable');
  }

  const rows = Array.isArray(memberships.data) ? memberships.data : [];
  return rows.flatMap((row) => {
    if (!row || typeof row !== 'object') return [];
    const record = row as { dealership_id?: unknown; role?: unknown; dealerships?: unknown };
    if (typeof record.dealership_id !== 'string' || record.dealership_id.length === 0) return [];
    const dealership = embeddedDealership(record.dealerships);
    if (!dealership) return [];
    return [{
      id: record.dealership_id,
      name: dealership.name,
      role: mapDealerRole(typeof record.role === 'string' ? record.role : null),
    }];
  });
}

function embeddedDealership(value: unknown): { name: string } | null {
  const row = Array.isArray(value) ? value[0] : value;
  if (!row || typeof row !== 'object') return null;
  const name = (row as { name?: unknown }).name;
  if (typeof name === 'string' && name.trim()) return { name: name.trim() };
  return { name: 'Rooftop' };
}

export function sessionFromUser(
  user: Pick<User, 'id' | 'email'>,
  rooftops: DealerRooftop[],
  platformAdmin = false,
): DealerSession {
  const email = user.email ?? '';
  const displayName = dealerDisplayName(email);
  const role = highestDealerRole(rooftops.map((rooftop) => rooftop.role));
  return {
    source: 'live',
    userId: user.id,
    email,
    displayName,
    initials: dealerInitials(displayName, email),
    role,
    rooftops,
    canSwitchAllRooftops: roleMaySwitchAllMemberships(role) && rooftops.length > 1,
    platformAdmin,
  };
}

/** A pending or rejected dealer can open the desk without a rooftop. They still cannot message. */
export function dealerDeskWithoutRooftop(verification: VerificationState): boolean {
  return verification === 'pending' || verification === 'rejected';
}

/** Live platform admin with no user_dealerships row. Rooftop pages stay closed. */
export function platformAdminWithoutRooftop(session: DealerSession | null): boolean {
  return session?.source === 'live' && session.platformAdmin === true && session.rooftops.length === 0;
}

/** Per-dealer desk APIs still require a rooftop membership. An admin flag is not enough. */
export function dealerRooftopApiAllowed(session: DealerSession | null): session is DealerSession {
  return session != null && session.rooftops.length > 0;
}

/**
 * Caller's own profiles.platform_role, read with the service role.
 * Clients cannot write this column. This is the admin check, not a message read.
 */
export async function userIsPlatformAdmin(userId: string): Promise<boolean> {
  const admin = createAdminClient();
  const { data, error } = await admin
    .from('profiles')
    .select('platform_role')
    .eq('id', userId)
    .maybeSingle();
  if (error) {
    console.error(JSON.stringify({
      event: 'platform_role_lookup_failed',
      message: error.message,
    }));
    throw new DealerAuthError('Drevvy could not load rooftop access.', 503, 'service_unavailable');
  }
  return data?.platform_role === 'platform_admin';
}

export type LiveDealerSession = DealerSession & { source: 'live' };

export function isLiveDealerSession(
  session: DealerSession | null,
): session is LiveDealerSession {
  return session?.source === 'live';
}

export function pageSessionDecision(
  live: DealerSession | null,
  demo: DealerSession | null,
  preview: boolean,
): { session: DealerSession | null; redirectToLogin: boolean } {
  if (live?.source === 'live') return { session: live, redirectToLogin: false };
  if (demo?.source === 'demo') return { session: demo, redirectToLogin: false };
  if (preview) return { session: null, redirectToLogin: false };
  return { session: null, redirectToLogin: true };
}

export type DealerAuthOptions = BearerAuthOptions & {
  memberships?: (userId: string) => Promise<DealerRooftop[]>;
  platformAdmin?: (userId: string) => Promise<boolean>;
  verification?: (userId: string) => Promise<VerificationState>;
  openInvite?: (email: string | null | undefined) => Promise<boolean>;
};

type DealerUser = Pick<User, 'id' | 'email'>;

/**
 * Live membership plus live platform_role. Neither result is cached.
 * The two lookups run together. A failed admin lookup still returns rooftops
 * when the caller has one, and still fails closed when they have none.
 */
export async function resolveDealerAccess(
  userId: string,
  deps: {
    memberships: (userId: string) => Promise<DealerRooftop[]>;
    platformAdmin: (userId: string) => Promise<boolean>;
  },
): Promise<{ rooftops: DealerRooftop[]; platformAdmin: boolean }> {
  const [rooftops, adminResult] = await Promise.all([
    deps.memberships(userId),
    deps.platformAdmin(userId).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    ),
  ]);

  if (!adminResult.ok) {
    if (rooftops.length === 0) {
      if (adminResult.error instanceof DealerAuthError) throw adminResult.error;
      throw new DealerAuthError('Drevvy could not load rooftop access.', 503, 'service_unavailable');
    }
    console.error(JSON.stringify({
      event: 'platform_role_lookup_failed',
      message: adminResult.error instanceof Error ? adminResult.error.message : 'unknown',
    }));
    return { rooftops, platformAdmin: false };
  }

  return { rooftops, platformAdmin: adminResult.value };
}

export async function userFromRequest(
  request?: Request,
  options: DealerAuthOptions = {},
): Promise<DealerUser | null> {
  const token = request ? parseBearerToken(request.headers.get('authorization')) : null;
  if (token) return userFromBearer(token, options);

  if (options.getUser) return null;
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return null;
  return { id: user.id, email: user.email ?? undefined };
}

async function userFromBearer(token: string, options: DealerAuthOptions): Promise<DealerUser | null> {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const publishableKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!options.getUser && (!url || !publishableKey)) return null;

  const verified = await verifyBearerToken({
    token,
    fresh: options.fresh === true,
    nowMs: options.nowMs,
    cache: options.cache,
    getUser: options.getUser ?? ((value) => getDealerUser(value, url!, publishableKey!)),
  });
  if (!verified) return null;
  return { id: verified.userId, email: verified.email ?? undefined };
}

async function getDealerUser(
  token: string,
  url: string,
  publishableKey: string,
): Promise<BearerGetUserResult> {
  const supabase = createJwtClient(url, publishableKey, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const { data: { user }, error } = await supabase.auth.getUser(token);
  return { user, error };
}

type ResolvedDealer = {
  user: DealerUser | null;
  session: DealerSession | null;
};

async function resolveLiveDealer(
  request?: Request,
  options: DealerAuthOptions = {},
): Promise<ResolvedDealer> {
  let user: DealerUser | null = null;
  try {
    user = await userFromRequest(request, options);
    if (!user) return { user: null, session: null };
    try {
      await recordDealerMailbox(user.id);
    } catch {
      // The next request records it. Mailbox checks fail closed on their own.
    }
    if (!options.memberships && (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY)) {
      throw new DealerAuthError('Dealer desk is not configured.', 503, 'service_unavailable');
    }
    const access = await resolveDealerAccess(user.id, {
      memberships: options.memberships ?? ((id) => loadDealerMemberships(id)),
      platformAdmin: options.platformAdmin ?? ((id) => userIsPlatformAdmin(id)),
    });
    let verification: VerificationState = 'unknown';
    try {
      verification = await (options.verification ?? readDealerVerification)(user.id);
    } catch {
      verification = 'unavailable';
    }
    let waiting = dealerDeskWithoutRooftop(verification);
    let invited = false;
    if (!waiting && access.rooftops.length === 0 && !access.platformAdmin) {
      try {
        invited = await (options.openInvite ?? userHasOpenInvite)(user.email);
      } catch {
        invited = false;
      }
      if (invited) waiting = true;
    }
    if (access.rooftops.length === 0 && !access.platformAdmin && !waiting) {
      return { user, session: null };
    }
    const session = sessionFromUser(user, access.rooftops, access.platformAdmin);
    if (verification === 'pending' || verification === 'verified' || verification === 'rejected') {
      session.verificationStatus = verification;
    } else if (invited) {
      session.verificationStatus = 'pending';
    }
    return { user, session };
  } catch (error) {
    if (error instanceof DealerAuthError) throw error;
    console.error(JSON.stringify({
      event: 'dealer_session_failed',
      message: error instanceof Error ? error.message : 'unknown',
    }));
    return { user, session: null };
  }
}

export async function loadDealerSession(
  request?: Request,
  options?: DealerAuthOptions,
): Promise<DealerSession | null> {
  const resolved = await resolveLiveDealer(request, options);
  return resolved.session;
}

async function loadDemoDealerSession(): Promise<DealerSession | null> {
  if (!isDemoDeskAllowed()) return null;
  const secret = demoSessionSecret();
  if (!secret) return null;
  const jar = await cookies();
  return openDemoDealerSession(jar.get(DEMO_DEALER_COOKIE)?.value, secret, Date.now());
}

export async function loadDealerPageSession(options?: DealerAuthOptions): Promise<DealerSession | null> {
  const live = await loadDealerSession(undefined, options);
  if (live) return live;
  if (!isDemoDeskAllowed()) return null;
  return loadDemoDealerSession();
}

export async function requireDealerPageSession(options?: DealerAuthOptions): Promise<DealerSession | null> {
  const live = await loadDealerSession(undefined, options);
  const demo = live ? null : await loadDemoDealerSession();
  const decision = pageSessionDecision(live, demo, dealerPreviewEnabled());
  if (decision.redirectToLogin) redirect('/dealer/login');
  return decision.session;
}

export async function requireDealerApi(
  request: Request,
  options?: DealerAuthOptions,
): Promise<DealerSession> {
  const resolved = await resolveLiveDealer(request, options);
  if (dealerRooftopApiAllowed(resolved.session)) return resolved.session;
  if (resolved.user) {
    throw new DealerAuthError(
      'This work email is not on a Drevvy rooftop.',
      403,
      'not_a_dealer',
    );
  }
  throw new DealerAuthError('Sign in is required.', 401, 'unauthorized');
}

/**
 * Desk sign-in. A platform admin may have zero rooftops.
 * Per-dealer inbox routes keep using requireDealerApi.
 */
export async function requireDeskSession(
  request?: Request,
  options?: DealerAuthOptions,
): Promise<DealerSession> {
  const resolved = await resolveLiveDealer(request, options);
  if (resolved.session) return resolved.session;
  if (resolved.user) {
    throw new DealerAuthError(
      'This work email is not on a Drevvy rooftop.',
      403,
      'not_a_dealer',
    );
  }
  throw new DealerAuthError('Sign in is required.', 401, 'unauthorized');
}

/**
 * Global messaging gate. 401 with no user, 403 for any signed-in non-admin.
 * Always a live getUser. Callers pass { fresh: true }. A cached token is never accepted.
 * Does not consult the shopper-console email allowlist or a preview flag.
 */
export async function requirePlatformAdminApi(
  request?: Request,
  options?: DealerAuthOptions,
): Promise<{ userId: string }> {
  const user = await userFromRequest(request, { ...options, fresh: true });
  if (!user) throw new DealerAuthError('Sign in is required.', 401, 'unauthorized');
  const allowed = await (options?.platformAdmin ?? userIsPlatformAdmin)(user.id);
  if (!allowed) {
    throw new DealerAuthError('Platform admin access is required.', 403, 'forbidden');
  }
  return { userId: user.id };
}

export function dealerAuthErrorResponse(error: DealerAuthError): NextResponse {
  return NextResponse.json(
    { error: error.code, message: error.message },
    { status: error.status },
  );
}

export function publicDealerSession(session: DealerSession) {
  return {
    source: 'live' as const,
    userId: session.userId,
    email: session.email,
    displayName: session.displayName,
    initials: session.initials,
    role: session.role,
    rooftops: session.rooftops.map((rooftop) => ({
      id: rooftop.id,
      name: rooftop.name,
      role: rooftop.role,
    })),
    canSwitchAllRooftops: session.canSwitchAllRooftops,
    platformAdmin: session.platformAdmin === true,
    verificationStatus: session.verificationStatus ?? null,
  };
}
