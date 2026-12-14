/**
 * Dealer sign-in redirect for a PKCE code that was already emailed.
 *
 * New sign-ins do not set `emailRedirectTo`. The code is entered on the desk.
 * This helper still forwards a `?code=` that lands on the marketing host so
 * an in-flight link can finish on the desk that holds the verifier.
 */

export const DEALER_AUTH_CALLBACK_PATH = '/dealer/auth/callback';
export const DEALER_DESK_ORIGIN = 'https://admin.drevvy.com';
export const MARKETING_AUTH_HOSTS = ['www.drevvy.com', 'drevvy.com'] as const;

const AUTH_CODE = /^[A-Za-z0-9_-]{8,512}$/;

export function dealerAuthRedirectTo(
  origin: string,
  env: { NODE_ENV?: string; VERCEL_ENV?: string } = process.env,
): string | null {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return null;
  }
  if (!allowedDeskOrigin(url, env)) return null;
  url.pathname = DEALER_AUTH_CALLBACK_PATH;
  url.search = '';
  url.hash = '';
  return url.toString();
}

function localDeskOriginAllowed(env: { NODE_ENV?: string; VERCEL_ENV?: string }): boolean {
  if (env.VERCEL_ENV === 'production') return false;
  if (env.NODE_ENV === 'production' && env.VERCEL_ENV !== 'preview') return false;
  return true;
}

function allowedDeskOrigin(
  url: URL,
  env: { NODE_ENV?: string; VERCEL_ENV?: string },
): boolean {
  if (url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  if (host === 'admin.drevvy.com') return url.protocol === 'https:';
  if ((host === 'localhost' || host === '127.0.0.1') && localDeskOriginAllowed(env)) {
    return url.protocol === 'http:';
  }
  return false;
}

/**
 * A PKCE `?code=` that landed on the marketing homepage belongs to a dealer
 * sign-in started on the desk host. Forward it there so the verifier cookie
 * can be exchanged.
 */
export function marketingAuthCodeForwardUrl(
  host: string,
  pathname: string,
  code: string | null | undefined,
): string | null {
  const normalized = host.replace(/:\d+$/, '').toLowerCase();
  if (!MARKETING_AUTH_HOSTS.includes(normalized as (typeof MARKETING_AUTH_HOSTS)[number])) {
    return null;
  }
  if (pathname !== '/' && pathname !== '') return null;
  if (!code || !AUTH_CODE.test(code)) return null;
  return `${DEALER_DESK_ORIGIN}${DEALER_AUTH_CALLBACK_PATH}?code=${encodeURIComponent(code)}`;
}

export function marketingAuthCodeScript(): string {
  const hosts = JSON.stringify([...MARKETING_AUTH_HOSTS]);
  const callback = JSON.stringify(`${DEALER_DESK_ORIGIN}${DEALER_AUTH_CALLBACK_PATH}`);
  return `(function(){try{var host=location.hostname.toLowerCase();var path=location.pathname;if(${hosts}.indexOf(host)<0)return;if(path!=="/"&&path!=="")return;var code=new URLSearchParams(location.search).get("code");if(!code||!/^[A-Za-z0-9_-]{8,512}$/.test(code))return;location.replace(${callback}+"?code="+encodeURIComponent(code));}catch(e){}})();`;
}

/** Subjects pasted into the hosted Auth email templates. Bodies live in supabase/templates. */
export const DEALER_MAGIC_LINK_SUBJECT = 'Your Drevvy sign-in code';
export const DEALER_RECOVERY_SUBJECT = 'Your Drevvy password reset code';
export const DEALER_REAUTHENTICATION_SUBJECT = 'Your Drevvy verification code';
export const DEALER_SIGN_IN_CODE_SENTENCE = 'Your Drevvy 8-digit sign-in code is {{ .Token }}. It expires in 5 minutes. If you did not request this, ignore this email.';

export function dealerOtpType(value: string | null): 'email' | 'magiclink' | null {
  if (value === 'email' || value === 'magiclink') return value;
  return null;
}
