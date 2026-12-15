import { createServerClient } from '@supabase/ssr';
import { NextResponse, type NextRequest } from 'next/server';

import { withSecureAuthCookie } from '@/lib/supabase/cookie-options';

export function dealerApiPath(pathname: string): boolean {
  return pathname === '/api/dealer' || pathname.startsWith('/api/dealer/');
}

/**
 * Cookies the dealer session refresh writes. Secure in production.
 * SameSite=Lax and path=/ match the Supabase browser client that first
 * stores the code sign-in. httpOnly stays off so that client can read them.
 *
 * The desk signs in, signs out, and sets a password from the browser
 * (`login-form`, `start-form`, `sign-out-button`, `set-password-card`)
 * through `createBrowserClient`. That client reads and writes the auth
 * cookies with `document.cookie`. An HttpOnly cookie is invisible to it, so
 * the code would verify and the next page would have no session. Moving
 * every one of those calls onto the server client is a separate auth change.
 */
export function dealerAuthCookieOptions(nodeEnv: string | undefined = process.env.NODE_ENV) {
  return withSecureAuthCookie({
    path: '/',
    sameSite: 'lax' as const,
    httpOnly: false,
  }, nodeEnv);
}

/**
 * Cross-site fetches must not refresh the session cookie.
 * A document navigation still may: the address bar sends Sec-Fetch-Site: none,
 * and a link from another site is a navigation. When Origin is present it
 * has to match the Host header and the request URL. A caller-supplied
 * forwarded host is ignored.
 */
export function dealerSessionRefreshAllowed(request: {
  url: string;
  headers: { get(name: string): string | null };
}): boolean {
  const origin = request.headers.get('origin');
  if (origin) {
    let originHost: string;
    try {
      originHost = new URL(origin).host;
    } catch {
      return false;
    }
    const requestHost = new URL(request.url).host;
    const headerHost = request.headers.get('host')?.trim() ?? '';
    if (headerHost && originHost !== headerHost) return false;
    if (originHost !== requestHost) return false;
  }
  const site = request.headers.get('sec-fetch-site')?.trim().toLowerCase() ?? '';
  if (!site || site === 'none' || site === 'same-origin') return true;
  if (site !== 'cross-site' && site !== 'same-site') return false;
  const mode = request.headers.get('sec-fetch-mode')?.trim().toLowerCase() ?? '';
  const dest = request.headers.get('sec-fetch-dest')?.trim().toLowerCase() ?? '';
  return mode === 'navigate' && dest === 'document';
}

type CookieToSet = {
  name: string;
  value: string;
  options?: object;
};

export type SessionRefreshCookies = {
  getAll: () => { name: string; value: string }[];
  setAll: (cookies: CookieToSet[]) => void;
};

export type SessionRefreshDeps = {
  url?: string | null;
  anonKey?: string | null;
  nodeEnv?: string;
  getUser?: (cookies: SessionRefreshCookies) => Promise<void>;
};

/**
 * Asks Supabase to refresh the access token and writes the new cookies
 * onto the response. Dealer pages used to leave middleware before this,
 * so the hour-long access token expired and a Server Component could not
 * persist the refresh.
 */
export async function refreshSupabaseSession(
  request: NextRequest,
  deps: SessionRefreshDeps = {},
): Promise<NextResponse> {
  let response = NextResponse.next({
    request: { headers: request.headers },
  });
  const url = deps.url === undefined ? process.env.NEXT_PUBLIC_SUPABASE_URL : deps.url;
  const anonKey = deps.anonKey === undefined ? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY : deps.anonKey;
  const nodeEnv = deps.nodeEnv ?? process.env.NODE_ENV;
  if (!deps.getUser && (!url || !anonKey)) return response;

  const cookies: SessionRefreshCookies = {
    getAll: () => request.cookies.getAll(),
    setAll: (cookiesToSet) => {
      cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
      response = NextResponse.next({ request });
      cookiesToSet.forEach(({ name, value, options }) => {
        response.cookies.set(name, value, withSecureAuthCookie(options, nodeEnv));
      });
    },
  };

  try {
    if (deps.getUser) {
      await deps.getUser(cookies);
      return response;
    }
    const supabase = createServerClient(url!, anonKey!, {
      cookieOptions: dealerAuthCookieOptions(nodeEnv),
      cookies,
    });
    await supabase.auth.getUser();
  } catch {
    // A refresh miss must not take the desk down. The next request tries again.
  }
  return response;
}
