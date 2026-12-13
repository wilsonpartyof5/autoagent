import { notFound, redirect } from 'next/navigation';
import { NextResponse } from 'next/server';

import { privateNoStore } from '@/lib/http/private-no-store';
import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { adminPreviewEnabled, isAllowlistedAdmin, parseAdminEmails } from './access';

export type AdminAuthOptions = {
  /** Admin routes always call live getUser. Pass fresh: true at every call site. */
  fresh?: boolean;
  deps?: AlphaAdminDeps;
};

export type AlphaAdminIdentity = {
  userId: string;
  email: string;
};

export type AlphaAdminDeps = {
  emails?: string | null;
  preview?: boolean;
  getUser: () => Promise<{ id: string; email?: string | null } | null>;
  platformRole: (userId: string) => Promise<string | null>;
};

function liveAdminCheck(options?: AdminAuthOptions): void {
  if (options?.fresh === false) {
    console.error(JSON.stringify({ event: 'admin_cached_auth_rejected' }));
  }
}

export function adminJson(body: unknown, status = 200): NextResponse {
  return privateNoStore(NextResponse.json(body, { status }));
}

function deny(status: 404 | 403 | 503, error: string): NextResponse {
  return adminJson({ error }, status);
}

async function platformRoleFor(userId: string): Promise<string | null> {
  const admin = createAdminClient();
  const { data, error } = await admin
    .from('profiles')
    .select('platform_role')
    .eq('id', userId)
    .maybeSingle();
  if (error) {
    console.error(JSON.stringify({ event: 'alpha_admin_role_lookup_failed' }));
    throw new Error('platform_role_lookup_failed');
  }
  const role = data && typeof data === 'object' ? (data as { platform_role?: unknown }).platform_role : null;
  return typeof role === 'string' ? role : null;
}

/**
 * Alpha Admin requires both the email allowlist and profiles.platform_role.
 * A dealership membership never grants this.
 */
export async function requireAlphaAdminApi(
  options?: AdminAuthOptions,
): Promise<AlphaAdminIdentity | NextResponse> {
  liveAdminCheck(options);
  const deps = options?.deps;
  if (deps?.preview === true || (!deps && adminPreviewEnabled())) {
    return { userId: 'preview', email: 'preview@local' };
  }

  const allowlist = deps ? deps.emails : process.env.ADMIN_EMAILS;
  if (parseAdminEmails(allowlist).length === 0) return deny(404, 'not_found');

  try {
    const user = deps
      ? await deps.getUser()
      : await liveUser();
    if (!user || !isAllowlistedAdmin(user.email, allowlist)) return deny(404, 'not_found');

    const platformRole = deps
      ? await deps.platformRole(user.id)
      : await platformRoleFor(user.id);
    if (platformRole !== 'platform_admin') return deny(403, 'forbidden');
    return { userId: user.id, email: user.email ?? '' };
  } catch {
    return deny(503, 'unavailable');
  }
}

async function liveUser(): Promise<{ id: string; email?: string | null } | null> {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return null;
  return { id: user.id, email: user.email };
}

export async function requireAdminApi(
  options?: AdminAuthOptions,
): Promise<AlphaAdminIdentity | NextResponse> {
  return requireAlphaAdminApi(options);
}

/**
 * Page gate for /admin. Signed-out visitors go to sign-in.
 * Everyone else needs both the email allowlist and profiles.platform_role.
 */
export async function requireAdmin(options?: AdminAuthOptions): Promise<AlphaAdminIdentity> {
  liveAdminCheck(options);
  if (!options?.deps && adminPreviewEnabled()) {
    return { userId: 'preview', email: 'preview@local' };
  }

  const deps = options?.deps;
  const user = deps
    ? await deps.getUser()
    : await liveUser();
  if (!user) redirect('/auth?next=/admin');

  const result = await requireAlphaAdminApi({
    fresh: options?.fresh ?? true,
    deps: {
      preview: false,
      emails: deps ? deps.emails : process.env.ADMIN_EMAILS,
      getUser: async () => user,
      platformRole: deps ? deps.platformRole : platformRoleFor,
    },
  });
  if (isAdminAuthFailure(result)) notFound();
  return result;
}

export async function requireAlphaAdmin(options?: AdminAuthOptions): Promise<AlphaAdminIdentity> {
  const result = await requireAlphaAdminApi(options);
  if (isAdminAuthFailure(result)) notFound();
  return result;
}

export function isAdminAuthFailure(
  result: AlphaAdminIdentity | NextResponse,
): result is NextResponse {
  return result instanceof NextResponse;
}
