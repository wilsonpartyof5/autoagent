import { createClient as createJwtClient, type User } from '@supabase/supabase-js';
import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { redirect } from 'next/navigation';

import { createAdminClient } from '@/lib/supabase/admin';
import { createClient } from '@/lib/supabase/server';
import {
  DEMO_DEALER_COOKIE,
  demoSessionSecret,
  openDemoDealerSession,
} from './demo-session';

export const DEALER_ROLES = ['salesperson', 'bdc', 'sales_manager', 'owner_gm'] as const;
export type DealerRole = (typeof DEALER_ROLES)[number];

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
  const value = (raw ?? '').trim().toLowerCase().replace(/[\s/-]+/g, '_');
  if (value === 'owner' || value === 'gm' || value === 'owner_gm' || value === 'general_manager') {
    return 'owner_gm';
  }
  if (value === 'sales_manager' || value === 'manager') return 'sales_manager';
  if (value === 'bdc') return 'bdc';
  return 'salesperson';
}

export function highestDealerRole(roles: readonly DealerRole[]): DealerRole {
  for (const role of ['owner_gm', 'sales_manager', 'bdc', 'salesperson'] as const) {
    if (roles.includes(role)) return role;
  }
  return 'salesperson';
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

function parseBearerToken(authorization: string | null): string | null {
  if (!authorization) return null;
  const match = authorization.match(/^Bearer\s+(\S+)$/i);
  return match?.[1] ?? null;
}

export async function loadDealerMemberships(
  userId: string,
): Promise<DealerRooftop[]> {
  const admin = createAdminClient();
  const memberships = await admin
    .from('user_dealerships')
    .select('dealership_id, role')
    .eq('user_id', userId);
  if (memberships.error) {
    console.error(JSON.stringify({
      event: 'dealer_memberships_failed',
      message: memberships.error.message,
    }));
    throw new DealerAuthError('Drevvy could not load rooftop access.', 503, 'service_unavailable');
  }

  const rows = (memberships.data ?? []).filter((row): row is { dealership_id: string; role: string | null } => (
    typeof row.dealership_id === 'string' && row.dealership_id.length > 0
  ));
  if (rows.length === 0) return [];

  const ids = [...new Set(rows.map((row) => row.dealership_id))];
  const dealerships = await admin
    .from('dealerships')
    .select('id, name')
    .in('id', ids);
  if (dealerships.error) {
    console.error(JSON.stringify({
      event: 'dealer_rooftops_failed',
      message: dealerships.error.message,
    }));
    throw new DealerAuthError('Drevvy could not load rooftop access.', 503, 'service_unavailable');
  }

  const names = new Map(
    (dealerships.data ?? [])
      .filter((row): row is { id: string; name: string } => typeof row.id === 'string')
      .map((row) => [row.id, typeof row.name === 'string' && row.name.trim() ? row.name.trim() : 'Rooftop']),
  );

  return rows.flatMap((row) => {
    const name = names.get(row.dealership_id);
    if (!name) return [];
    return [{
      id: row.dealership_id,
      name,
      role: mapDealerRole(row.role),
    }];
  });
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
    canSwitchAllRooftops: role === 'owner_gm' && rooftops.length > 1,
    platformAdmin,
  };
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

async function userFromRequest(request?: Request): Promise<User | null> {
  const token = request ? parseBearerToken(request.headers.get('authorization')) : null;
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const publishableKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !publishableKey) return null;

  if (token) {
    const supabase = createJwtClient(url, publishableKey, {
      global: { headers: { Authorization: `Bearer ${token}` } },
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const { data: { user } } = await supabase.auth.getUser(token);
    return user ?? null;
  }

  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  return user ?? null;
}

export async function loadDealerSession(request?: Request): Promise<DealerSession | null> {
  try {
    const user = await userFromRequest(request);
    if (!user) return null;
    if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
      throw new DealerAuthError('Dealer desk is not configured.', 503, 'service_unavailable');
    }
    const rooftops = await loadDealerMemberships(user.id);
    let platformAdmin = false;
    try {
      platformAdmin = await userIsPlatformAdmin(user.id);
    } catch (error) {
      if (rooftops.length === 0) {
        if (error instanceof DealerAuthError) throw error;
        throw new DealerAuthError('Drevvy could not load rooftop access.', 503, 'service_unavailable');
      }
      console.error(JSON.stringify({
        event: 'platform_role_lookup_failed',
        message: error instanceof Error ? error.message : 'unknown',
      }));
      platformAdmin = false;
    }
    if (rooftops.length === 0 && !platformAdmin) return null;
    return sessionFromUser(user, rooftops, platformAdmin);
  } catch (error) {
    if (error instanceof DealerAuthError) throw error;
    console.error(JSON.stringify({
      event: 'dealer_session_failed',
      message: error instanceof Error ? error.message : 'unknown',
    }));
    return null;
  }
}

async function loadDemoDealerSession(): Promise<DealerSession | null> {
  const secret = demoSessionSecret();
  if (!secret) return null;
  const jar = await cookies();
  return openDemoDealerSession(jar.get(DEMO_DEALER_COOKIE)?.value, secret, Date.now());
}

export async function loadDealerPageSession(): Promise<DealerSession | null> {
  const live = await loadDealerSession();
  if (live) return live;
  return loadDemoDealerSession();
}

export async function requireDealerPageSession(): Promise<DealerSession | null> {
  const live = await loadDealerSession();
  const demo = live ? null : await loadDemoDealerSession();
  const decision = pageSessionDecision(live, demo, dealerPreviewEnabled());
  if (decision.redirectToLogin) redirect('/dealer/login');
  return decision.session;
}

export async function requireDealerApi(request: Request): Promise<DealerSession> {
  const session = await loadDealerSession(request);
  if (dealerRooftopApiAllowed(session)) return session;
  const user = await userFromRequest(request);
  if (user) {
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
export async function requireDeskSession(request?: Request): Promise<DealerSession> {
  const session = await loadDealerSession(request);
  if (session) return session;
  const user = await userFromRequest(request);
  if (user) {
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
 * Does not consult the shopper-console email allowlist or a preview flag.
 */
export async function requirePlatformAdminApi(request?: Request): Promise<{ userId: string }> {
  const user = await userFromRequest(request);
  if (!user) throw new DealerAuthError('Sign in is required.', 401, 'unauthorized');
  const allowed = await userIsPlatformAdmin(user.id);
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
  };
}
