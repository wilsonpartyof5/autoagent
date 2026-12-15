import { createHash } from 'node:crypto';

import { NextResponse } from 'next/server';

import { privateNoStore } from '@/lib/http/private-no-store';
import { discoverClientIp, rateLimitIpKey } from '@/lib/public-discover/client-ip';
import { DISCOVER_DAY_MS } from '@/lib/public-discover/constants';
import type { RateLimitStore } from '@/lib/public-discover/rate-limit';
import { DurableRateLimitUnavailable, takeDurableLimits, type DurableWindow } from '@/lib/shopper/durable-rate-limit';

import {
  DEALER_ACCESS_HELP,
  DEALER_AUTH_LIMITED,
  DEALER_CODE_PROMPT,
  DEALER_CODE_UNAVAILABLE,
  DEALER_DEALERSHIP_NOT_FOUND,
  DEALER_PASSWORD_REJECTED,
  DEALER_PASSWORD_SAVED_RETRY,
  DEALER_PASSWORD_WEAK,
  DEALER_SIGN_IN_UNAVAILABLE,
  isDealerEmailCode,
} from './auth-sign-in';
import type { DealerSignInEligibility } from './sign-in-eligibility';
import { ONBOARDING_MESSAGES } from './onboarding-copy';
import { dealerPasswordProblem } from './password-policy';
import { dealerPasswordSignInEnabled } from './password-sign-in-flag';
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
/** Pad every auth response so a hit and a miss take the same minimum time. */
export const DEALER_AUTH_MIN_RESPONSE_MS = 400;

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
  minResponseMs?: number;
  sleep?: (ms: number) => Promise<void>;
  sendSignInCode?: (email: string, createUser: boolean) => Promise<DealerAuthSendResult>;
  /**
   * Sign-in only. Signup still creates a work-email account.
   * Omit in tests that are not covering the membership gate.
   */
  lookupSignInEligibility?: (email: string) => Promise<DealerSignInEligibility>;
  signInWithPassword?: (email: string, password: string) => Promise<DealerAuthSendResult>;
  sendRecoveryCode?: (email: string) => Promise<DealerAuthSendResult>;
  updatePassword?: (password: string, nonce: string | null) => Promise<DealerAuthSendResult>;
  sessionEmail?: string | null;
};

type SendPurpose = 'sign-in' | 'signup' | 'recovery';

function json(body: Record<string, unknown>, status: number): NextResponse {
  return privateNoStore(NextResponse.json(body, { status }));
}

function hashed(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * Rate-limit key only. Lowercase and drop a +tag. The address sent to Auth
 * keeps the tag.
 */
export function dealerAuthRateLimitMailbox(email: string): string {
  const mailbox = email.trim().toLowerCase();
  const at = mailbox.lastIndexOf('@');
  if (at <= 0) return mailbox;
  const local = mailbox.slice(0, at);
  const domain = mailbox.slice(at + 1);
  const plus = local.indexOf('+');
  const bare = plus >= 0 ? local.slice(0, plus) : local;
  return `${bare}@${domain}`;
}

export function dealerAuthLimitWindows(
  kind: 'code' | 'password' | 'recovery',
  ip: string,
  email: string,
): DurableWindow[] {
  const mail = hashed(dealerAuthRateLimitMailbox(email));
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

function requestHost(request: Request): string {
  const forwarded = request.headers.get('x-forwarded-host')?.split(',')[0]?.trim();
  const host = request.headers.get('host')?.trim();
  if (forwarded) return forwarded;
  if (host) return host;
  return new URL(request.url).host;
}

/** Browser POSTs must be same-origin. A cross-site fetch cannot set Sec-Fetch-Site. */
export function dealerAuthSameOrigin(request: Request): boolean {
  const site = request.headers.get('sec-fetch-site');
  if (site && site !== 'same-origin') return false;
  const origin = request.headers.get('origin');
  if (!origin && !site) return false;
  if (!origin) return site === 'same-origin';
  let originHost: string;
  try {
    originHost = new URL(origin).host;
  } catch {
    return false;
  }
  return originHost === requestHost(request);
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

function nonceFrom(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const nonce = (body as { nonce?: unknown }).nonce;
  if (typeof nonce !== 'string' || !isDealerEmailCode(nonce)) return null;
  return nonce.trim();
}

function purposeFrom(body: unknown): SendPurpose {
  if (!body || typeof body !== 'object') return 'sign-in';
  const purpose = (body as { purpose?: unknown }).purpose;
  return purpose === 'signup' ? 'signup' : 'sign-in';
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function finish(started: number, response: NextResponse, deps: DealerAuthDeps): Promise<NextResponse> {
  const min = deps.minResponseMs ?? 0;
  const wait = min - (Date.now() - started);
  if (wait > 0) await (deps.sleep ?? defaultSleep)(wait);
  return response;
}

async function respond(
  request: Request,
  deps: DealerAuthDeps,
  run: () => Promise<NextResponse>,
): Promise<NextResponse> {
  const started = Date.now();
  if (!dealerAuthSameOrigin(request)) {
    return finish(started, json({ error: 'forbidden', message: DEALER_SIGN_IN_UNAVAILABLE }, 403), deps);
  }
  try {
    return finish(started, await run(), deps);
  } catch {
    return finish(started, json({ error: 'unavailable', message: DEALER_SIGN_IN_UNAVAILABLE }, 503), deps);
  }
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

function passwordClosed(): NextResponse {
  return json({ error: 'not_found' }, 404);
}

/** One body for a free inbox and for a work email with no rooftop. */
function dealershipNotFound(): NextResponse {
  return json({
    ok: false,
    error: 'dealership_not_found',
    message: DEALER_DEALERSHIP_NOT_FOUND,
    help: DEALER_ACCESS_HELP,
  }, 404);
}

export async function handleDealerSignInCode(request: Request, deps: DealerAuthDeps): Promise<NextResponse> {
  return respond(request, deps, async () => {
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
    if (purpose === 'sign-in') {
      if (isBlockedPersonalEmail(email)) return dealershipNotFound();
      if (deps.lookupSignInEligibility) {
        let eligibility: DealerSignInEligibility;
        try {
          eligibility = await deps.lookupSignInEligibility(email);
        } catch {
          eligibility = 'lookup_failed';
        }
        if (eligibility === 'lookup_failed') {
          return json({ error: 'unavailable', message: DEALER_SIGN_IN_UNAVAILABLE }, 503);
        }
        if (eligibility !== 'eligible') return dealershipNotFound();
      }
    }
    if (!deps.sendSignInCode) return json({ error: 'unavailable', message: DEALER_CODE_UNAVAILABLE }, 503);
    let result: DealerAuthSendResult;
    try {
      result = await deps.sendSignInCode(email, purpose === 'signup');
    } catch {
      return json({ error: 'unavailable', message: DEALER_CODE_UNAVAILABLE }, 503);
    }
    if (purpose === 'sign-in' && result.errorCode === 'user_not_found') return dealershipNotFound();
    if (purpose === 'sign-in' && result.errorCode && SILENT_SEND_CODES.has(result.errorCode)) {
      return codeFailure(503);
    }
    const status = dealerCodeSendStatus(purpose, result.errorCode);
    if (status !== 200) return codeFailure(status);
    return json({ ok: true }, 200);
  });
}

export async function handleDealerPasswordSignIn(request: Request, deps: DealerAuthDeps): Promise<NextResponse> {
  return respond(request, deps, async () => {
    if (!dealerPasswordSignInEnabled(deps.env ?? process.env)) return passwordClosed();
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
    if (isBlockedPersonalEmail(email)) {
      return json({ error: 'invalid_credentials', message: DEALER_PASSWORD_REJECTED }, 401);
    }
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
  });
}

export async function handleDealerRecoveryCode(request: Request, deps: DealerAuthDeps): Promise<NextResponse> {
  return respond(request, deps, async () => {
    if (!dealerPasswordSignInEnabled(deps.env ?? process.env)) return passwordClosed();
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
    if (isBlockedPersonalEmail(email)) return json({ ok: true }, 200);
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
  });
}

export async function handleDealerPasswordUpdate(request: Request, deps: DealerAuthDeps): Promise<NextResponse> {
  return respond(request, deps, async () => {
    if (!dealerPasswordSignInEnabled(deps.env ?? process.env)) return passwordClosed();
    let body: unknown;
    try {
      body = await readBody(request);
    } catch {
      return json({ error: 'weak_password', message: DEALER_PASSWORD_WEAK }, 400);
    }
    const password = passwordFrom(body);
    if (!password) return json({ error: 'weak_password', message: 'Use at least 10 characters.' }, 400);
    const nonce = nonceFrom(body);
    const rawNonce = body && typeof body === 'object' ? (body as { nonce?: unknown }).nonce : undefined;
    if (typeof rawNonce === 'string' && rawNonce.trim().length > 0 && !nonce) {
      return json({ error: 'invalid_code', message: DEALER_CODE_PROMPT }, 400);
    }
    const problem = dealerPasswordProblem(password, deps.sessionEmail);
    if (problem) return json({ error: 'weak_password', message: problem }, 400);
    if (!deps.updatePassword) return json({ error: 'unavailable', message: DEALER_SIGN_IN_UNAVAILABLE }, 503);
    let result: DealerAuthSendResult;
    try {
      result = await deps.updatePassword(password, nonce);
    } catch {
      return json({ error: 'unavailable', message: DEALER_SIGN_IN_UNAVAILABLE }, 503);
    }
    if (!result.errorCode) return json({ ok: true }, 200);
    if (result.errorCode === 'weak_password') {
      return json({ error: 'weak_password', message: DEALER_PASSWORD_WEAK }, 400);
    }
    if (result.errorCode === 'session_missing') {
      return json({ error: 'unauthorized', message: DEALER_SIGN_IN_UNAVAILABLE }, 401);
    }
    return json({ error: 'retry', message: DEALER_PASSWORD_SAVED_RETRY }, 400);
  });
}
