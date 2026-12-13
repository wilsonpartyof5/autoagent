import { createHmac, timingSafeEqual } from 'node:crypto';

import { DEMO_ROOFTOPS, TERMS_VERSION } from './demo-org';
import {
  knownDemoRooftopIds,
  ONBOARDING_FIXTURE_LABEL,
  type OnboardingFixtureRecord,
} from './onboarding-acceptance';
import type { DealerSession } from './session';

export const DEMO_DEALER_COOKIE = 'drevvy_demo_desk';
export const DEMO_ROOFTOPS_COOKIE = 'drevvy_demo_rooftops';
export const DEMO_SESSION_TTL_MS = 12 * 60 * 60 * 1000;

const DEMO_EMAIL = 'derek@lakesidehonda.com';

/**
 * Demo desk is a non-production walkthrough.
 * Off when NODE_ENV is unset, on Vercel production, and whenever NODE_ENV
 * is production unless this deployment is a Vercel preview.
 */
export function isDemoDeskAllowed(
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (env.VERCEL_ENV === 'production') return false;
  const nodeEnv = env.NODE_ENV?.trim();
  if (!nodeEnv) return false;
  if (nodeEnv === 'production' && env.VERCEL_ENV !== 'preview') return false;
  return true;
}

export function demoSessionSecret(
  env: Record<string, string | undefined> = process.env,
): string | null {
  if (!isDemoDeskAllowed(env)) return null;
  const value = env.DEMO_DESK_SECRET ?? '';
  return value.length >= 16 ? value : null;
}

export function demoCookieOptions(maxAge: number, secure: boolean) {
  return {
    httpOnly: true as const,
    secure,
    sameSite: 'lax' as const,
    path: '/',
    maxAge,
  };
}

/** Desk session for the public invite/demo walkthrough. Mock book only. */
export function demoDealerSession(): DealerSession {
  return {
    source: 'demo',
    userId: 'demo-derek-patel',
    email: DEMO_EMAIL,
    displayName: 'Derek Patel',
    initials: 'DP',
    role: 'owner_gm',
    rooftops: DEMO_ROOFTOPS.map((rooftop) => ({
      id: rooftop.id,
      name: rooftop.name,
      role: 'owner_gm' as const,
    })),
    canSwitchAllRooftops: true,
    platformAdmin: false,
  };
}

export function sealDemoDealerSession(
  secret: string,
  now: number,
  ttlMs = DEMO_SESSION_TTL_MS,
  acceptance?: OnboardingFixtureRecord,
): string {
  const payload = Buffer.from(JSON.stringify({
    v: 1,
    exp: now + ttlMs,
    acceptance: acceptance ?? null,
  }), 'utf8').toString('base64url');
  const sig = sign(payload, secret);
  return `${payload}.${sig}`;
}

function openSeal(
  token: string | undefined,
  secret: string,
  now: number,
): { acceptance?: unknown } | null {
  if (!token || !secret) return null;
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return null;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = sign(payload, secret);
  const left = Buffer.from(sig);
  const right = Buffer.from(expected);
  if (left.length !== right.length || !timingSafeEqual(left, right)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      v?: unknown;
      exp?: unknown;
      acceptance?: unknown;
    };
    if (parsed.v !== 1 || typeof parsed.exp !== 'number' || !Number.isFinite(parsed.exp)) return null;
    if (parsed.exp <= now) return null;
    if (parsed.exp > now + DEMO_SESSION_TTL_MS + 60_000) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function openDemoDealerSession(
  token: string | undefined,
  secret: string,
  now: number,
): DealerSession | null {
  return openSeal(token, secret, now) ? demoDealerSession() : null;
}

export function readDemoAcceptance(
  token: string | undefined,
  secret: string,
  now: number,
): OnboardingFixtureRecord | null {
  const parsed = openSeal(token, secret, now);
  const acceptance = parsed?.acceptance;
  if (!acceptance || typeof acceptance !== 'object' || Array.isArray(acceptance)) return null;
  const record = acceptance as Partial<OnboardingFixtureRecord>;
  if (record.fixture !== true || record.legalAcceptance !== false || record.liveWrite !== false) return null;
  if (record.persistence !== 'isolated-demo') return null;
  if (record.termsVersion !== TERMS_VERSION) return null;
  if (record.acceptor !== 'demo-derek-patel') return null;
  if (record.chargedCents !== 0) return null;
  if (!Array.isArray(record.rooftopIds) || !Array.isArray(record.commitments)) return null;
  const rooftopIds = knownDemoRooftopIds(
    record.rooftopIds.filter((id): id is string => typeof id === 'string'),
  );
  if (!rooftopIds.includes('lakeside')) return null;
  const commitments = record.commitments.filter((item): item is string => typeof item === 'string');
  if (!commitments.includes('message-only') || !commitments.includes('itemized-otd')) return null;
  return {
    fixture: true,
    persistence: 'isolated-demo',
    label: ONBOARDING_FIXTURE_LABEL,
    termsVersion: TERMS_VERSION,
    rooftopIds,
    commitments,
    acceptedAt: typeof record.acceptedAt === 'string' ? record.acceptedAt : '',
    acceptor: 'demo-derek-patel',
    legalAcceptance: false,
    chargedCents: 0,
    liveWrite: false,
  };
}

function sign(payload: string, secret: string): string {
  return createHmac('sha256', secret).update(payload).digest('base64url');
}
