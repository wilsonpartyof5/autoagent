import { createHash } from 'node:crypto';

import { NextResponse } from 'next/server';

import { privateNoStore } from '@/lib/http/private-no-store';
import { discoverClientIp, rateLimitIpKey } from '@/lib/public-discover/client-ip';
import { DISCOVER_DAY_MS } from '@/lib/public-discover/constants';
import type { RateLimitStore } from '@/lib/public-discover/rate-limit';
import { DurableRateLimitUnavailable, takeDurableLimits, type DurableWindow } from '@/lib/shopper/durable-rate-limit';

import {
  DEALER_AUTH_LIMITED,
  DEALER_CODE_UNAVAILABLE,
  DEALER_PASSWORD_REJECTED,
  DEALER_SIGN_IN_UNAVAILABLE,
} from './auth-sign-in';
import { ONBOARDING_MESSAGES } from './onboarding-copy';
import { isBlockedPersonalEmail, isMailHost, plainMailbox } from './work-email';

const QUARTER_MS = 15 * 60 * 1000;

/** Sign-in and reset codes. Tight, because each hit can send mail. */
export const DEALER_CODE_EMAIL_PER_QUARTER = 5;
export const DEALER_CODE_EMAIL_PER_DAY = 12;
/** Password guesses. Still bounded per mailbox and per IP. */
export const DEALER_PASSWORD_EMAIL_PER_QUARTER = 8;
export const DEALER_PASSWORD_EMAIL_PER_DAY = 30;
export const DEALER_AUTH_IP_PER_QUARTER = 20;
export const DEALER_AUTH_IP_PER_DAY = 60;

const SILENT_SEND_CODES = new Set([
  'user_not_found',
  'otp_disabled',
  'signup_disabled',
  'email_not_confirmed',
]);

const PROVIDER_RATE_LIMIT_CODES = new Set([
  'over_email_send_rate_limit',
  'over_request_rate_limit',
]);

export type DealerAuthSendResult = { errorCode: string | null };

export type DealerAuthDeps = {
  nowMs?: number;
  store?: RateLimitStore;
  env?: NodeJS.ProcessEnv;
  sendSignInCode?: (email: string, createUser: boolean) => Promise<DealerAuthSendResult>;
  signInWithPassword?: (email: string, password: string) => Promise<DealerAuthSendResult>;
  sendRecoveryCode?: (email: string) => Promise<DealerAuthSendResult>;
};

type SendPurpose = 'sign-in' | 'signup' | 'recovery';

function json(body: Record<string, unknown>, status: number): NextResponse {
  return privateNoStore(NextResponse.json(body, { status }));
}

function hashed(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function dealerAuthLimitWindows(
  kind: 'code' | 'password' | 'recovery',
  ip: string,
  email: string,
): DurableWindow[] {
  const mail = hashed(email);
  const address = hashed(rateLimitIpKey(ip));
  const emailQuarter = kind === 'password' ? DEALER_PASSWORD_EMAIL_PER_QUARTER : DEALER_CODE_EMAIL_PER_QUARTER;
  const emailDay = kind === 'password' ? DEALER_PASSWORD_EMAIL_PER_DAY : DEALER_CODE_EMAIL_PER_DAY;
  return [
    { bucket: `dauth:${kind}:e:${mail}:q`, windowMs: QUARTER_MS, limit: emailQuarter },
    { bucket: `dauth:${kind}:e:${mail}:d`, windowMs: DISCOVER_DAY_MS, limit: emailDay },
    { bucket: `dauth:${kind}:i:${address}:q`, windowMs: QUARTER_MS, limit: DEALER_AUTH_IP_PER_QUARTER },
    { bucket: `dauth:${kind}:i:${address}:d`, windowMs: DISCOVER_DAY_MS, limit: DEALER_AUTH_IP_PER_DAY },
    { bucket: `dauth:any:i:${address}:q`, windowMs: QUARTER_MS, limit: DEALER_AUTH_IP_PER_QUARTER },
    { bucket: `dauth:any:i:${address}:d`, windowMs: DISCOVER_DAY_MS, limit: DEALER_AUTH_IP_PER_DAY },
  ];
}

async function readBody(request: Request): Promise<unknown> {
  const text = await request.text();
  if (text.length > 4000) throw new Error('body_too_large');
  if (!text.trim()) return {};
  return JSON.parse(text) as unknown;
}

function mailboxFrom(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const email = (body as { email?: unknown }).email;
  const mailbox = plainMailbox(typeof email === 'string' ? email : null);
  if (!mailbox) return null;
  const domain = mailbox.slice(mailbox.lastIndexOf('@') + 1);
  if (!isMailHost(domain)) return null;
  return mailbox;
}

function passwordFrom(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const password = (body as { password?: unknown }).password;
  if (typeof password !== 'string' || password.length === 0 || password.length > 4000) return null;
  return password;
}

function purposeFrom(body: unknown): SendPurpose {
  if (!body || typeof body !== 'object') return 'sign-in';
  const purpose = (body as { purpose?: unknown }).purpose;
  return purpose === 'signup' ? 'signup' : 'sign-in';
}

async function limit(
  kind: 'code' | 'password' | 'recovery',
  request: Request,
  email: string,
  deps: DealerAuthDeps,
): Promise<NextResponse | null> {
  const windows = dealerAuthLimitWindows(kind, discoverClientIp(request.headers), email);
  if (windows.some((window) => window.bucket.length < 8 || window.bucket.length > 180)) {
    return json({ error: 'unavailable', message: DEALER_SIGN_IN_UNAVAILABLE }, 503);
  }
  try {
    const blocked = await takeDurableLimits({
      windows,
      nowMs: deps.nowMs ?? Date.now(),
      store: deps.store,
      env: deps.env,
    });
    if (blocked) return json({ error: 'rate_limited', message: DEALER_AUTH_LIMITED }, 429);
    return null;
  } catch (error) {
    if (error instanceof DurableRateLimitUnavailable) {
      return json({ error: 'unavailable', message: DEALER_SIGN_IN_UNAVAILABLE }, 503);
    }
    throw error;
  }
}

export function dealerCodeSendStatus(purpose: SendPurpose, errorCode: string | null): 200 | 429 | 503 {
  if (!errorCode) return 200;
  if (PROVIDER_RATE_LIMIT_CODES.has(errorCode)) return 429;
  if (purpose !== 'signup' && SILENT_SEND_CODES.has(errorCode)) return 200;
  return 503;
}

export function dealerPasswordSignInStatus(errorCode: string | null): 200 | 401 | 429 | 503 {
  if (!errorCode) return 200;
  if (PROVIDER_RATE_LIMIT_CODES.has(errorCode)) return 429;
  if (errorCode === 'unavailable' || errorCode === 'unexpected_failure' || errorCode === 'request_timeout') {
    return 503;
  }
  return 401;
}

function codeFailure(status: 429 | 503): NextResponse {
  if (status === 429) return json({ error: 'rate_limited', message: DEALER_AUTH_LIMITED }, 429);
  return json({ error: 'unavailable', message: DEALER_CODE_UNAVAILABLE }, 503);
}

export async function handleDealerSignInCode(request: Request, deps: DealerAuthDeps): Promise<NextResponse> {
  let body: unknown;
  try {
    body = await readBody(request);
  } catch {
    return json({ error: 'invalid_email', message: 'Enter a work email.' }, 400);
  }
  const email = mailboxFrom(body);
  if (!email) return json({ error: 'invalid_email', message: 'Enter a work email.' }, 400);
  const purpose = purposeFrom(body);
  const limited = await limit('code', request, email, deps);
  if (limited) return limited;
  if (purpose === 'signup' && isBlockedPersonalEmail(email)) {
    return json({ error: 'work_email', message: ONBOARDING_MESSAGES.workEmail }, 400);
  }
  if (!deps.sendSignInCode) return json({ error: 'unavailable', message: DEALER_CODE_UNAVAILABLE }, 503);
  let result: DealerAuthSendResult;
  try {
    result = await deps.sendSignInCode(email, purpose === 'signup');
  } catch {
    return json({ error: 'unavailable', message: DEALER_CODE_UNAVAILABLE }, 503);
  }
  const status = dealerCodeSendStatus(purpose, result.errorCode);
  if (status !== 200) return codeFailure(status);
  return json({ ok: true }, 200);
}

export async function handleDealerPasswordSignIn(request: Request, deps: DealerAuthDeps): Promise<NextResponse> {
  let body: unknown;
  try {
    body = await readBody(request);
  } catch {
    return json({ error: 'invalid_credentials', message: DEALER_PASSWORD_REJECTED }, 401);
  }
  const email = mailboxFrom(body);
  const password = passwordFrom(body);
  if (!email || !password) return json({ error: 'invalid_credentials', message: DEALER_PASSWORD_REJECTED }, 401);
  const limited = await limit('password', request, email, deps);
  if (limited) return limited;
  if (!deps.signInWithPassword) return json({ error: 'unavailable', message: DEALER_SIGN_IN_UNAVAILABLE }, 503);
  let result: DealerAuthSendResult;
  try {
    result = await deps.signInWithPassword(email, password);
  } catch {
    return json({ error: 'unavailable', message: DEALER_SIGN_IN_UNAVAILABLE }, 503);
  }
  const status = dealerPasswordSignInStatus(result.errorCode);
  if (status === 200) return json({ ok: true }, 200);
  if (status === 429) return json({ error: 'rate_limited', message: DEALER_AUTH_LIMITED }, 429);
  if (status === 503) return json({ error: 'unavailable', message: DEALER_SIGN_IN_UNAVAILABLE }, 503);
  return json({ error: 'invalid_credentials', message: DEALER_PASSWORD_REJECTED }, 401);
}

export async function handleDealerRecoveryCode(request: Request, deps: DealerAuthDeps): Promise<NextResponse> {
  let body: unknown;
  try {
    body = await readBody(request);
  } catch {
    return json({ error: 'invalid_email', message: 'Enter a work email.' }, 400);
  }
  const email = mailboxFrom(body);
  if (!email) return json({ error: 'invalid_email', message: 'Enter a work email.' }, 400);
  const limited = await limit('recovery', request, email, deps);
  if (limited) return limited;
  if (!deps.sendRecoveryCode) return json({ error: 'unavailable', message: DEALER_CODE_UNAVAILABLE }, 503);
  let result: DealerAuthSendResult;
  try {
    result = await deps.sendRecoveryCode(email);
  } catch {
    return json({ error: 'unavailable', message: DEALER_CODE_UNAVAILABLE }, 503);
  }
  const status = dealerCodeSendStatus('recovery', result.errorCode);
  if (status !== 200) return codeFailure(status);
  return json({ ok: true }, 200);
}
