/**
 * Self-serve dealer onboarding.
 * The mailbox comes from a verified Supabase user. A website root matches
 * only that exact registrable domain, or an unexpired alias row whose
 * dealership_id / dealer_group_id points at that rooftop. Telnyx sending
 * domains (dealer_id + alias_domain, no rooftop id) are not aliases.
 * Any existing membership blocks a second claimant. The first claimant
 * is inserted as the Phase 2A `owner` role. The claim itself is one
 * transactional RPC so two concurrent first callers cannot both become owner.
 */

import { createHash } from 'node:crypto';

import { NextResponse } from 'next/server';
import { z } from 'zod';

import { privateNoStore } from '@/lib/http/private-no-store';
import { discoverClientIp, rateLimitIpKey } from '@/lib/public-discover/client-ip';
import {
  discoverLimiterFailsClosed,
  supabaseConfigured,
  SupabaseRateLimitStore,
  type RateLimitStore,
} from '@/lib/public-discover/rate-limit';

import { ONBOARDING_MESSAGES, ONBOARDING_REDIRECT } from './onboarding-copy';
import { verificationForSignup } from './verification';
import {
  isQaDrevvyWebsite,
  normalizeDealershipWebsite,
  registrableDomainOfWebsite,
  type DealershipWebsite,
} from './website-domain';
import {
  QA_CANONICAL_WEBSITE,
  QA_DEALERSHIP_KEY,
  QA_DEALERSHIP_NAME,
  SELF_SERVE_CLAIMANT_ROLE,
  emailDomain,
  isBlockedPersonalEmail,
  isMailHost,
  isQaDrevvyEmail,
  plainMailbox,
} from './work-email';

export { ONBOARDING_MESSAGES, ONBOARDING_REDIRECT } from './onboarding-copy';

const WINDOW_MS = 60 * 60 * 1000;
const IP_LIMIT = 8;
const USER_LIMIT = 5;

const NAME = /^[\p{L}\p{N}&.'’, -]{2,120}$/u;

const liveBodySchema = z.object({
  dealershipName: z.string().trim().min(2).max(120),
  website: z.string().trim().min(4).max(300),
}).strict();

const qaBodySchema = z.object({
  dealershipName: z.string().trim().min(2).max(120).optional(),
  website: z.string().trim().max(300).optional(),
}).strict();

export type OnboardingDealership = {
  id: string;
  name: string;
  websiteUrl: string | null;
  onboardSource: string | null;
  isQa: boolean;
  marketcheckDealerId: string | null;
  dealerGroupId: string | null;
  createdBy: string | null;
};

export type OnboardingMembership = {
  userId: string;
  dealershipId: string;
  role: string | null;
};

export type OnboardingAlias = {
  domain: string;
  dealershipId: string | null;
  dealerGroupId: string | null;
  isQa: boolean;
  expiresAt: string | null;
};

export type OnboardingRepository = {
  findWebsiteCandidates(registrableDomain: string, canonicalUrl: string): Promise<OnboardingDealership[]>;
  findDealershipsByIds(ids: readonly string[]): Promise<OnboardingDealership[]>;
  findDealershipsInGroup(groupId: string): Promise<OnboardingDealership[]>;
  findQaDealership(): Promise<OnboardingDealership | null>;
  aliasesForDomain(domain: string): Promise<OnboardingAlias[]>;
  memberships(dealershipId: string): Promise<OnboardingMembership[]>;
  insertDealership(input: {
    name: string;
    websiteUrl: string;
    onboardSource: 'self_serve' | 'qa';
    isQa: boolean;
    marketcheckDealerId: string | null;
    createdBy: string;
  }): Promise<{ ok: true; dealership: OnboardingDealership } | { ok: false; conflict: true }>;
  claimDealership(id: string, createdBy: string | null): Promise<void>;
  /**
   * Insert an owner row only when this user has no membership.
   * Never updates salesperson, gsm, or any other existing role to owner.
   */
  grantOwner(userId: string, dealershipId: string): Promise<'inserted' | 'already_owner' | 'blocked'>;
  claimSelfServe(input: {
    userId: string;
    websiteRoot: string;
    canonicalUrl: string;
    name: string;
    ipHash: string;
    match: 'website' | 'alias';
    dealershipId: string | null;
  }): Promise<{ ok: true; dealershipId: string } | { ok: false; error: 'claimed' }>;
  insertSecurityEvent(input: {
    eventType: string;
    actorUserId: string;
    actorRole: string;
    dealershipId: string | null;
    ipHash: string | null;
    metadata: Record<string, string | boolean>;
  }): Promise<void>;
  recordVerification(input: {
    userId: string;
    status: 'pending' | 'verified';
    method: 'domain_match' | 'alias_match' | 'qa' | 'unmatched';
    emailDomain: string;
    matchedDealershipId: string | null;
  }): Promise<'pending' | 'verified' | 'rejected' | 'unavailable'>;
  requestJoin(input: {
    userId: string;
    dealershipId: string;
    emailDomain: string;
  }): Promise<'requested' | 'unavailable'>;
};

export type VerifiedOnboardingUser = {
  id: string;
  email: string;
  emailConfirmedAt: string | null;
};

export type OnboardingDeps = {
  getUser: (request: Request) => Promise<VerifiedOnboardingUser | null>;
  repository: OnboardingRepository;
  rateLimitStore?: RateLimitStore;
  nowMs?: number;
  env?: NodeJS.ProcessEnv;
  /**
   * True when this plus-stripped mailbox is already rejected.
   * `unavailable` and a thrown error both fail closed: no owner row and no verified write.
   */
  rejectedMailbox: (email: string) => Promise<boolean | 'unavailable'>;
};

type OnboardingFailure = {
  ok: false;
  status: number;
  error: string;
  message: string;
};

type OnboardingSuccess = {
  ok: true;
  status: 200;
  redirectTo: typeof ONBOARDING_REDIRECT | '/dealer/welcome' | '/dealer/join';
  dealershipId: string | null;
  onboardSource: 'self_serve' | 'qa' | null;
  isQa: boolean;
  role: typeof SELF_SERVE_CLAIMANT_ROLE | null;
  verification: 'verified' | 'pending' | 'rejected';
  join?: 'requested';
};

export type OnboardingOutcome = OnboardingSuccess | OnboardingFailure;

const memoryLimiter = new Map<string, { windowStartMs: number; count: number }>();

function devMemoryStore(): RateLimitStore {
  return {
    async hit(bucket, windowStartMs, windowMs, limit) {
      const existing = memoryLimiter.get(bucket);
      const count = !existing || existing.windowStartMs !== windowStartMs ? 1 : existing.count + 1;
      memoryLimiter.set(bucket, { windowStartMs, count });
      return {
        allowed: count <= limit,
        count,
        limit,
        remaining: Math.max(0, limit - count),
        resetAtMs: windowStartMs + windowMs,
      };
    },
  };
}

/**
 * Any membership blocks a self-serve takeover: owner, gm, gsm, salesperson,
 * and a blank role (fail closed). Self-serve never promotes that row.
 */
export function isClaimingRole(role: string | null | undefined): boolean {
  if (role === null || role === undefined) return true;
  return role.trim().length >= 0;
}

export async function handleDealerOnboarding(request: Request, deps: OnboardingDeps): Promise<Response> {
  const outcome = await runDealerOnboarding(request, deps);
  return privateNoStore(NextResponse.json(publicOnboardingBody(outcome), { status: outcome.status }));
}

export function publicOnboardingBody(outcome: OnboardingOutcome): Record<string, unknown> {
  if (!outcome.ok) {
    return { ok: false, error: outcome.error, message: outcome.message };
  }
  return {
    ok: true,
    redirectTo: outcome.redirectTo,
    dealershipId: outcome.dealershipId,
    onboardSource: outcome.onboardSource,
    isQa: outcome.isQa,
    role: outcome.role,
    verification: outcome.verification,
    join: outcome.join ?? null,
  };
}

export async function runDealerOnboarding(request: Request, deps: OnboardingDeps): Promise<OnboardingOutcome> {
  const nowMs = deps.nowMs ?? Date.now();
  const ipKey = rateLimitIpKey(discoverClientIp(request.headers));
  const ipHash = createHash('sha256').update(ipKey).digest('hex');
  let store: RateLimitStore;
  try {
    store = await resolveOnboardingRateLimitStore(deps);
  } catch {
    return fail(503, 'unavailable', ONBOARDING_MESSAGES.unavailable);
  }

  try {
    const ipHit = await store.hit(onboardingBucket('ip', ipKey), alignedWindow(nowMs), WINDOW_MS, IP_LIMIT, nowMs);
    if (!ipHit.allowed) return fail(429, 'rate_limited', ONBOARDING_MESSAGES.limited);
  } catch {
    return fail(503, 'unavailable', ONBOARDING_MESSAGES.unavailable);
  }

  let user: VerifiedOnboardingUser | null;
  try {
    user = await deps.getUser(request);
  } catch {
    return fail(503, 'unavailable', ONBOARDING_MESSAGES.unavailable);
  }
  if (!user) return fail(401, 'unauthorized', ONBOARDING_MESSAGES.signIn);

  try {
    const userHit = await store.hit(onboardingBucket('user', user.id), alignedWindow(nowMs), WINDOW_MS, USER_LIMIT, nowMs);
    if (!userHit.allowed) return fail(429, 'rate_limited', ONBOARDING_MESSAGES.limited);
  } catch {
    return fail(503, 'unavailable', ONBOARDING_MESSAGES.unavailable);
  }

  if (!user.emailConfirmedAt) return fail(403, 'unverified_email', ONBOARDING_MESSAGES.verify);
  const email = plainMailbox(user.email);
  const domain = emailDomain(email);
  if (!email || !domain || !isMailHost(domain)) return fail(403, 'unverified_email', ONBOARDING_MESSAGES.verify);

  let payload: unknown = {};
  try {
    payload = await readJsonBody(request);
  } catch {
    return fail(400, 'invalid_body', ONBOARDING_MESSAGES.invalid);
  }

  try {
    if (isQaDrevvyEmail(email)) {
      const parsed = qaBodySchema.safeParse(payload);
      if (!parsed.success) return fail(400, 'invalid_body', ONBOARDING_MESSAGES.invalid);
      return await joinQaDealership(deps.repository, user.id, ipHash, email, deps.rejectedMailbox);
    }
    if (isBlockedPersonalEmail(email)) {
      return fail(400, 'personal_email', ONBOARDING_MESSAGES.workEmail);
    }
    const parsed = liveBodySchema.safeParse(payload);
    if (!parsed.success || !NAME.test(parsed.data?.dealershipName ?? '')) {
      return fail(400, 'invalid_body', ONBOARDING_MESSAGES.invalid);
    }
    const website = normalizeDealershipWebsite(parsed.data.website);
    if (!website) return fail(400, 'invalid_website', ONBOARDING_MESSAGES.website);
    if (isQaDrevvyWebsite(parsed.data.website)) {
      return fail(400, 'domain_mismatch', ONBOARDING_MESSAGES.domain);
    }
    return await claimLiveDealership(deps.repository, {
      userId: user.id,
      email,
      emailDomain: domain,
      name: parsed.data.dealershipName.trim(),
      website,
      ipHash,
      nowMs,
      rejectedMailbox: deps.rejectedMailbox,
    });
  } catch {
    return fail(503, 'unavailable', ONBOARDING_MESSAGES.unavailable);
  }
}

async function joinQaDealership(
  repository: OnboardingRepository,
  userId: string,
  ipHash: string,
  email: string,
  rejectedMailbox: OnboardingDeps['rejectedMailbox'],
): Promise<OnboardingOutcome> {
  const held = await rejectedMailboxHold(rejectedMailbox, email);
  if (held) return held;
  let dealership = await repository.findQaDealership();
  if (dealership && (!dealership.isQa || dealership.onboardSource !== 'qa')) {
    return fail(503, 'unavailable', ONBOARDING_MESSAGES.unavailable);
  }
  if (!dealership) {
    const inserted = await repository.insertDealership({
      name: QA_DEALERSHIP_NAME,
      websiteUrl: QA_CANONICAL_WEBSITE,
      onboardSource: 'qa',
      isQa: true,
      marketcheckDealerId: QA_DEALERSHIP_KEY,
      createdBy: userId,
    });
    if (!inserted.ok) {
      dealership = await repository.findQaDealership();
      if (!dealership) return fail(503, 'unavailable', ONBOARDING_MESSAGES.unavailable);
    } else {
      dealership = inserted.dealership;
    }
  }
  const granted = await repository.grantOwner(userId, dealership.id);
  if (granted === 'blocked') {
    return fail(403, 'claimed', ONBOARDING_MESSAGES.claimed);
  }
  await repository.insertSecurityEvent({
    eventType: 'dealer_self_serve_onboarding',
    actorUserId: userId,
    actorRole: SELF_SERVE_CLAIMANT_ROLE,
    dealershipId: dealership.id,
    ipHash,
    metadata: { onboard_source: 'qa', is_qa: true, match: 'qa' },
  });
  const recorded = await repository.recordVerification({
    userId,
    status: 'verified',
    method: 'qa',
    emailDomain: 'qa.drevvy.com',
    matchedDealershipId: dealership.id,
  });
  if (recorded === 'unavailable') {
    return fail(503, 'verification_unavailable', 'Dealer verification is not available yet. Try again after it is turned on.');
  }
  return success(dealership.id, 'qa', true, recorded === 'verified' ? 'verified' : recorded);
}

async function claimLiveDealership(
  repository: OnboardingRepository,
  input: {
    userId: string;
    email: string;
    emailDomain: string;
    name: string;
    website: DealershipWebsite;
    ipHash: string;
    nowMs: number;
    rejectedMailbox: OnboardingDeps['rejectedMailbox'];
  },
): Promise<OnboardingOutcome> {
  const root = input.website.registrableDomain;
  const websiteMatches = (await repository.findWebsiteCandidates(root, input.website.canonicalUrl))
    .filter((row) => websiteRoot(row) === root && !row.isQa && row.onboardSource !== 'qa');
  const emailMatchesRoot = input.emailDomain === root;
  const matches = emailMatchesRoot
    ? websiteMatches
    : await aliasAuthorizedDealerships(repository, input.emailDomain, root, input.nowMs);
  if (!emailMatchesRoot && matches.length === 0) {
    const held = await rejectedMailboxHold(input.rejectedMailbox, input.email);
    if (held) return held;
    const recorded = await repository.recordVerification({
      userId: input.userId,
      status: 'pending',
      method: 'unmatched',
      emailDomain: input.emailDomain,
      matchedDealershipId: null,
    });
    if (recorded === 'unavailable') {
      return fail(503, 'verification_unavailable', 'Dealer verification is not available yet. Try again after it is turned on.');
    }
    if (recorded === 'rejected') return settledWelcome('rejected');
    return pendingWelcome();
  }
  const memberships = new Map<string, OnboardingMembership[]>();
  for (const row of matches) {
    memberships.set(row.id, await repository.memberships(row.id));
  }

  const alreadyOwner = matches.find((row) => (
    (memberships.get(row.id) ?? []).some((member) => (
      member.userId === input.userId && (member.role ?? '').trim().toLowerCase() === 'owner'
    ))
  ));
  const staffed = matches.find((row) => (memberships.get(row.id) ?? []).length > 0);
  const open = matches
    .filter((row) => (memberships.get(row.id) ?? []).length === 0)
    .sort((left, right) => left.id.localeCompare(right.id))[0];
  const dealershipId = alreadyOwner?.id ?? staffed?.id ?? open?.id ?? null;

  const held = await rejectedMailboxHold(input.rejectedMailbox, input.email);
  if (held) return held;
  const claimed = await repository.claimSelfServe({
    userId: input.userId,
    websiteRoot: root,
    canonicalUrl: input.website.canonicalUrl,
    name: input.name,
    ipHash: input.ipHash,
    match: emailMatchesRoot ? 'website' : 'alias',
    dealershipId,
  });
  if (!claimed.ok) return joinOrClaimed(repository, input, root);
  const signup = verificationForSignup(emailMatchesRoot ? 'website' : 'alias', input.emailDomain);
  const recorded = await repository.recordVerification({
    userId: input.userId,
    status: signup.status,
    method: signup.method,
    emailDomain: input.emailDomain,
    matchedDealershipId: claimed.dealershipId,
  });
  if (recorded === 'unavailable') {
    return fail(503, 'verification_unavailable', 'Dealer verification is not available yet. Try again after it is turned on.');
  }
  const verification = recorded === 'verified' ? 'verified' : recorded === 'rejected' ? 'rejected' : 'pending';
  return success(claimed.dealershipId, 'self_serve', false, verification);
}

async function joinOrClaimed(
  repository: OnboardingRepository,
  input: { userId: string; emailDomain: string; website: { canonicalUrl: string } },
  root: string,
): Promise<OnboardingOutcome> {
  const again = (await repository.findWebsiteCandidates(root, input.website.canonicalUrl))
    .filter((row) => websiteRoot(row) === root && !row.isQa && row.onboardSource !== 'qa');
  const target = again[0];
  if (!target) return fail(403, 'claimed', ONBOARDING_MESSAGES.claimed);
  const members = await repository.memberships(target.id);
  if (members.some((member) => member.userId === input.userId)) {
    return fail(403, 'claimed', ONBOARDING_MESSAGES.claimed);
  }
  const requested = await repository.requestJoin({
    userId: input.userId,
    dealershipId: target.id,
    emailDomain: input.emailDomain,
  });
  if (requested !== 'requested') {
    return fail(503, 'verification_unavailable', 'Asking to join is not available yet. Try again after it is turned on.');
  }
  return {
    ok: true,
    status: 200,
    redirectTo: '/dealer/join',
    dealershipId: null,
    onboardSource: null,
    isQa: false,
    role: null,
    verification: 'pending',
    join: 'requested',
  };
}

async function aliasAuthorizedDealerships(
  repository: OnboardingRepository,
  emailHost: string,
  root: string,
  nowMs: number,
): Promise<OnboardingDealership[]> {
  const aliases = (await repository.aliasesForDomain(emailHost))
    .filter((alias) => aliasIsLive(alias, emailHost, nowMs));
  const directIds = aliases.flatMap((alias) => alias.dealershipId ? [alias.dealershipId] : []);
  const linked = directIds.length > 0 ? await repository.findDealershipsByIds(directIds) : [];
  const grouped = await Promise.all(aliases.flatMap((alias) => (
    alias.dealerGroupId ? [repository.findDealershipsInGroup(alias.dealerGroupId)] : []
  )));
  const seen = new Set<string>();
  return [...linked, ...grouped.flat()].filter((row) => {
    if (seen.has(row.id)) return false;
    seen.add(row.id);
    return websiteRoot(row) === root && !row.isQa && row.onboardSource !== 'qa';
  });
}

function aliasIsLive(alias: OnboardingAlias, emailHost: string, nowMs: number): boolean {
  if (alias.isQa) return false;
  if (alias.domain.trim().toLowerCase() !== emailHost) return false;
  if (!alias.dealershipId && !alias.dealerGroupId) return false;
  if (!alias.expiresAt) return true;
  const expires = Date.parse(alias.expiresAt);
  return Number.isFinite(expires) && expires > nowMs;
}

function websiteRoot(row: OnboardingDealership): string | null {
  return registrableDomainOfWebsite(row.websiteUrl);
}

function success(
  dealershipId: string,
  onboardSource: 'self_serve' | 'qa',
  isQa: boolean,
  verification: 'verified' | 'pending' | 'rejected',
): OnboardingSuccess {
  return {
    ok: true,
    status: 200,
    redirectTo: verification === 'verified' ? ONBOARDING_REDIRECT : '/dealer/welcome',
    dealershipId,
    onboardSource,
    isQa,
    role: SELF_SERVE_CLAIMANT_ROLE,
    verification,
  };
}

async function rejectedMailboxHold(
  rejectedMailbox: OnboardingDeps['rejectedMailbox'],
  email: string,
): Promise<OnboardingOutcome | null> {
  try {
    const held = await rejectedMailbox(email);
    if (held === 'unavailable') return fail(503, 'unavailable', ONBOARDING_MESSAGES.unavailable);
    if (held) return settledWelcome('rejected');
    return null;
  } catch {
    return fail(503, 'unavailable', ONBOARDING_MESSAGES.unavailable);
  }
}

function pendingWelcome(): OnboardingSuccess {
  return settledWelcome('pending');
}

function settledWelcome(verification: 'pending' | 'rejected'): OnboardingSuccess {
  return {
    ok: true,
    status: 200,
    redirectTo: '/dealer/welcome',
    dealershipId: null,
    onboardSource: null,
    isQa: false,
    role: null,
    verification,
  };
}

function fail(status: number, error: string, message: string): OnboardingFailure {
  return { ok: false, status, error, message };
}

function alignedWindow(nowMs: number): number {
  return nowMs - (nowMs % WINDOW_MS);
}

function onboardingBucket(kind: 'ip' | 'user', value: string): string {
  return `dealer-onboard:${kind}:${value}`;
}

async function readJsonBody(request: Request): Promise<unknown> {
  const text = await request.text();
  if (text.length > 4000) throw new Error('body_too_large');
  if (!text.trim()) return {};
  return JSON.parse(text) as unknown;
}

async function resolveOnboardingRateLimitStore(deps: OnboardingDeps): Promise<RateLimitStore> {
  if (deps.rateLimitStore) return deps.rateLimitStore;
  const env = deps.env ?? process.env;
  if (!supabaseConfigured(env)) {
    if (discoverLimiterFailsClosed(env)) {
      console.error(JSON.stringify({ event: 'dealer_onboarding_rate_limit_unavailable' }));
      throw new Error('rate_limit_unavailable');
    }
    return devMemoryStore();
  }
  return SupabaseRateLimitStore.fromAdmin();
}
