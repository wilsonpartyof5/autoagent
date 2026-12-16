import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { PGlite } from '@electric-sql/pglite';

import { POST as postOnboarding } from '@/app/api/dealer/v1/onboarding/route';
import { sendOutboundSms, type CommunicationsStore } from '@/lib/brain/communications';
import { createOutboundCall, createOutboundEmail, createOutboundSms } from '@/lib/brain/telnyx';
import { MemoryRateLimitStore } from '@/lib/public-discover/rate-limit';
import { sendSms } from '@/lib/sms/telnyx-send-gateway';

import { qaDealerOutreachDecision } from './qa-outreach-guard';
import {
  handleDealerOnboarding,
  isClaimingRole,
  type OnboardingAlias,
  type OnboardingDealership,
  type OnboardingMembership,
  type OnboardingRepository,
  type VerifiedOnboardingUser,
} from './self-serve-onboarding';
import { ONBOARDING_MESSAGES } from './onboarding-copy';
import {
  disposableEmailDomains,
  isBlockedPersonalEmail,
  isQaDrevvyEmail,
  personalEmailDomains,
  QA_DEALER_EMAIL,
} from './work-email';
import { messagingBlockForStatus, nextSelfServeVerification, verificationForSignup } from './verification';
import { normalizeDealershipWebsite, registrableDomainOfWebsite } from './website-domain';

const HERE = dirname(fileURLToPath(import.meta.url));

type EventRow = {
  eventType: string;
  actorUserId: string;
  dealershipId: string | null;
  metadata: Record<string, string | boolean>;
};

class MemoryOnboardingRepository implements OnboardingRepository {
  dealerships: OnboardingDealership[] = [];
  members: OnboardingMembership[] = [];
  aliases: OnboardingAlias[] = [];
  events: EventRow[] = [];
  verifications: Array<{ userId: string; status: string; method: string; emailDomain: string }> = [];
  joinRequests: Array<{ userId: string; dealershipId: string; emailDomain: string }> = [];
  private seq = 1;
  private claimTails = new Map<string, Promise<void>>();

  async findWebsiteCandidates(registrableDomain: string, canonicalUrl: string) {
    return this.dealerships.filter((row) => {
      const url = (row.websiteUrl ?? '').toLowerCase();
      return url === canonicalUrl || url.includes(registrableDomain);
    });
  }

  async findDealershipsByIds(ids: readonly string[]) {
    const wanted = new Set(ids);
    return this.dealerships.filter((row) => wanted.has(row.id));
  }

  async findDealershipsInGroup(groupId: string) {
    return this.dealerships.filter((row) => row.dealerGroupId === groupId);
  }

  async findQaDealership() {
    return this.dealerships.find((row) => row.isQa && row.onboardSource === 'qa' && row.marketcheckDealerId === 'qa-drevvy')
      ?? this.dealerships.find((row) => row.isQa && row.onboardSource === 'qa' && row.websiteUrl === 'https://qa.drevvy.com')
      ?? null;
  }

  async aliasesForDomain(domain: string) {
    const host = domain.toLowerCase();
    return this.aliases.filter((row) => row.domain.toLowerCase() === host);
  }

  async memberships(dealershipId: string) {
    return this.members.filter((row) => row.dealershipId === dealershipId);
  }

  async insertDealership(input: {
    name: string;
    websiteUrl: string;
    onboardSource: 'self_serve' | 'qa';
    isQa: boolean;
    marketcheckDealerId: string | null;
    createdBy: string;
  }) {
    const clash = this.dealerships.some((row) => (
      row.websiteUrl === input.websiteUrl
      && (row.onboardSource === 'self_serve' || row.onboardSource === 'qa')
    ));
    if (clash) return { ok: false as const, conflict: true as const };
    const dealership: OnboardingDealership = {
      id: `roof-${this.seq++}`,
      name: input.name,
      websiteUrl: input.websiteUrl,
      onboardSource: input.onboardSource,
      isQa: input.isQa,
      marketcheckDealerId: input.marketcheckDealerId,
      dealerGroupId: null,
      createdBy: input.createdBy,
    };
    this.dealerships.push(dealership);
    return { ok: true as const, dealership };
  }

  async claimDealership(id: string, createdBy: string | null) {
    const row = this.dealerships.find((item) => item.id === id);
    if (!row || row.isQa || row.onboardSource === 'qa') return;
    row.onboardSource = 'self_serve';
    row.isQa = false;
    if (createdBy && !row.createdBy) row.createdBy = createdBy;
  }

  async grantOwner(userId: string, dealershipId: string) {
    const existing = this.members.find((row) => row.userId === userId && row.dealershipId === dealershipId);
    if (existing) {
      return (existing.role ?? '').trim().toLowerCase() === 'owner' ? 'already_owner' as const : 'blocked' as const;
    }
    this.members.push({ userId, dealershipId, role: 'owner' });
    return 'inserted' as const;
  }

  async claimSelfServe(input: {
    userId: string;
    websiteRoot: string;
    canonicalUrl: string;
    name: string;
    ipHash: string;
    match: 'website' | 'alias';
    dealershipId: string | null;
  }) {
    const key = input.websiteRoot.trim().toLowerCase();
    const previous = this.claimTails.get(key) ?? Promise.resolve();
    const run = previous.then(() => this.claimLocked(input));
    this.claimTails.set(key, run.then(() => undefined, () => undefined));
    return run;
  }

  private async claimLocked(input: {
    userId: string;
    websiteRoot: string;
    canonicalUrl: string;
    name: string;
    ipHash: string;
    match: 'website' | 'alias';
    dealershipId: string | null;
  }): Promise<{ ok: true; dealershipId: string } | { ok: false; error: 'claimed' }> {
    const root = input.websiteRoot.trim().toLowerCase();
    let row = input.dealershipId
      ? this.dealerships.find((item) => item.id === input.dealershipId) ?? null
      : this.dealerships.find((item) => (
        !item.isQa
        && item.onboardSource !== 'qa'
        && (item.websiteUrl ?? '').toLowerCase() === input.canonicalUrl.toLowerCase()
      )) ?? null;

    if (input.dealershipId) {
      if (!row || row.isQa || row.onboardSource === 'qa' || registrableDomainOfWebsite(row.websiteUrl) !== root) {
        this.recordClaim(input, row?.id ?? null, false);
        return { ok: false, error: 'claimed' };
      }
    } else if (!row) {
      const inserted = await this.insertDealership({
        name: input.name,
        websiteUrl: input.canonicalUrl,
        onboardSource: 'self_serve',
        isQa: false,
        marketcheckDealerId: null,
        createdBy: input.userId,
      });
      if (!inserted.ok) {
        this.recordClaim(input, null, false);
        return { ok: false, error: 'claimed' };
      }
      row = inserted.dealership;
    }

    const members = this.members.filter((member) => member.dealershipId === row.id);
    const alreadyOwner = members.some((member) => (
      member.userId === input.userId && (member.role ?? '').trim().toLowerCase() === 'owner'
    ));
    if (alreadyOwner) {
      this.recordClaim(input, row.id, true);
      return { ok: true, dealershipId: row.id };
    }
    if (members.length > 0) {
      this.recordClaim(input, row.id, false);
      return { ok: false, error: 'claimed' };
    }

    row.onboardSource = 'self_serve';
    row.isQa = false;
    if (!row.createdBy) row.createdBy = input.userId;
    this.members.push({ userId: input.userId, dealershipId: row.id, role: 'owner' });
    this.recordClaim(input, row.id, true);
    return { ok: true, dealershipId: row.id };
  }

  private recordClaim(
    input: { userId: string; ipHash: string; match: 'website' | 'alias' },
    dealershipId: string | null,
    ok: boolean,
  ) {
    this.events.push({
      eventType: ok ? 'dealer_self_serve_onboarding' : 'dealer_self_serve_onboarding_denied',
      actorUserId: input.userId,
      dealershipId,
      metadata: ok
        ? { onboard_source: 'self_serve', is_qa: false, match: input.match }
        : { reason: 'claimed', onboard_source: 'self_serve', is_qa: false, match: input.match },
    });
  }

  async insertSecurityEvent(input: EventRow & { actorRole: string; ipHash: string | null }) {
    this.events.push({
      eventType: input.eventType,
      actorUserId: input.actorUserId,
      dealershipId: input.dealershipId,
      metadata: input.metadata,
    });
  }

  async recordVerification(input: {
    userId: string;
    status: 'pending' | 'verified';
    method: 'domain_match' | 'alias_match' | 'qa' | 'unmatched';
    emailDomain: string;
    matchedDealershipId: string | null;
  }) {
    const existing = this.verifications.find((row) => row.userId === input.userId);
    const decision = nextSelfServeVerification({
      current: existing?.status,
      requested: input.status,
      emailDomain: input.emailDomain,
    });
    if (decision.action === 'leave') return decision.status;
    if (existing) {
      existing.status = decision.status;
      existing.method = input.method;
      return decision.status;
    }
    this.verifications.push({
      userId: input.userId,
      status: decision.status,
      method: input.method,
      emailDomain: input.emailDomain,
    });
    return decision.status;
  }

  async requestJoin(input: { userId: string; dealershipId: string; emailDomain: string }) {
    const existing = this.members.some((row) => row.userId === input.userId && row.dealershipId === input.dealershipId);
    if (existing) return 'unavailable' as const;
    this.joinRequests.push(input);
    return 'requested' as const;
  }
}

function user(id: string, email: string, confirmed = '2026-12-13T16:00:00.000Z'): VerifiedOnboardingUser {
  return { id, email, emailConfirmedAt: confirmed };
}

function request(body: unknown, ip = '203.0.113.10'): Request {
  return new Request('https://admin.drevvy.com/api/dealer/v1/onboarding', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-vercel-forwarded-for': ip,
    },
    body: JSON.stringify(body),
  });
}

async function onboard(input: {
  current: VerifiedOnboardingUser | null;
  body?: unknown;
  repo?: MemoryOnboardingRepository;
  ip?: string;
  store?: MemoryRateLimitStore;
  rejectedMailbox?: (email: string) => Promise<boolean | 'unavailable'>;
}) {
  const repo = input.repo ?? new MemoryOnboardingRepository();
  const response = await handleDealerOnboarding(
    request(input.body ?? {}, input.ip ?? `203.0.113.${repo.dealerships.length + 20}`),
    {
      getUser: async () => input.current,
      repository: repo,
      rateLimitStore: input.store ?? new MemoryRateLimitStore(),
      nowMs: Date.parse('2026-12-13T16:00:00.000Z'),
      rejectedMailbox: input.rejectedMailbox ?? (async () => false),
    },
  );
  const json = await response.json() as Record<string, unknown>;
  return { response, json, repo };
}

test('an unauthenticated onboarding request is rejected and not cached', async () => {
  const { response, json, repo } = await onboard({ current: null, body: { dealershipName: 'Rock Hill GMC', website: 'https://rockhillgmc.com' } });
  assert.equal(response.status, 401);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.equal(json.error, 'unauthorized');
  assert.equal(repo.dealerships.length, 0);
});

test('an unverified session is rejected even when the body names a work email', async () => {
  const { response, json, repo } = await onboard({
    current: { id: 'user-unverified', email: 'gm@rockhillgmc.com', emailConfirmedAt: null },
    body: { email: 'gm@rockhillgmc.com', dealershipName: 'Rock Hill GMC', website: 'https://rockhillgmc.com' },
  });
  assert.equal(response.status, 403);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.equal(json.error, 'unverified_email');
  assert.equal(json.message, ONBOARDING_MESSAGES.verify);
  assert.equal(repo.dealerships.length, 0);
});

test('personal and disposable inboxes are blocked and a body email is ignored', async () => {
  const domains = [...personalEmailDomains(), ...disposableEmailDomains()];
  assert.equal(domains.includes('gmail.com'), true);
  assert.equal(domains.includes('mailinator.com'), true);
  assert.equal(isBlockedPersonalEmail('gm@notgmail.com'), false);
  assert.equal(isBlockedPersonalEmail('gm@gmail.com.evil.com'), false);
  assert.equal(isBlockedPersonalEmail('gm@foo.gmail.com'), true);
  for (const domain of ['yahoo.co.uk', 'pm.me', 'tuta.com', 'duck.com', 'comcast.net', 'att.net', 'verizon.net', 'sbcglobal.net', 'cox.net', 'charter.net', 'bellsouth.net', 'earthlink.net']) {
    assert.equal(isBlockedPersonalEmail(`owner@${domain}`), true, domain);
    assert.equal(verificationForSignup('website', domain).status, 'pending', domain);
    assert.equal(verificationForSignup('alias', domain).status, 'pending', domain);
  }
  assert.equal(verificationForSignup('website', 'rockhillgmc.com').status, 'verified');
  const downgraded = nextSelfServeVerification({
    current: null,
    requested: 'verified',
    emailDomain: 'comcast.net',
  });
  assert.equal(downgraded.action, 'insert');
  assert.equal(downgraded.status, 'pending');

  for (const [index, domain] of domains.entries()) {
    const { response, json, repo } = await onboard({
      current: user(`user-${index}`, `gm@${domain}`),
      body: {
        email: 'gm@rockhillgmc.com',
        dealershipName: 'Rock Hill GMC',
        website: 'https://rockhillgmc.com',
      },
      ip: `198.51.100.${(index % 200) + 1}`,
    });
    assert.equal(response.status, 400, domain);
    assert.equal(response.headers.get('cache-control'), 'private, no-store', domain);
    assert.equal(json.error, 'personal_email', domain);
    assert.equal(json.message, ONBOARDING_MESSAGES.workEmail);
    assert.equal(repo.dealerships.length, 0, domain);
  }
});

test('website hosts are normalized and spoofed or non-public hosts are rejected', () => {
  assert.equal(normalizeDealershipWebsite('https://www.rockhillgmc.com/inventory')?.registrableDomain, 'rockhillgmc.com');
  assert.equal(normalizeDealershipWebsite('shop.rockhillgmc.com')?.registrableDomain, 'rockhillgmc.com');
  assert.equal(normalizeDealershipWebsite('https://WWW.dealer.co.uk/used')?.registrableDomain, 'dealer.co.uk');
  assert.equal(normalizeDealershipWebsite('https://sales.dealer.com.au')?.registrableDomain, 'dealer.com.au');
  assert.equal(normalizeDealershipWebsite('https://evil-rockhillgmc.com')?.registrableDomain, 'evil-rockhillgmc.com');
  assert.equal(normalizeDealershipWebsite('https://rockhillgmc.com.evil.com')?.registrableDomain, 'evil.com');
  assert.equal(normalizeDealershipWebsite('https://notrockhillgmc.com')?.registrableDomain, 'notrockhillgmc.com');
  for (const shared of [
    'https://joneshonda.github.io',
    'https://github.io',
    'staff.github.io',
    'https://dealer.vercel.app',
    'https://store.myshopify.com',
    'https://blog.blogspot.co.uk',
    'https://blog.blogspot.com',
    'https://site.wixsite.com',
    'https://x.netlify.app',
    'https://app.pages.dev',
    'https://foo.herokuapp.com',
    'https://x.squarespace.com',
    'https://squarespace.com',
  ]) {
    assert.equal(normalizeDealershipWebsite(shared), null, shared);
  }

  for (const raw of [
    'http://127.0.0.1',
    'http://10.1.2.3',
    'http://192.168.1.1',
    'http://169.254.169.254',
    'http://[::1]',
    'http://localhost',
    'http://dealer.local',
    'http://dealer.internal',
    'https://user:pass@rockhillgmc.com',
    'https://rockhillgmc.com@evil.com',
    '//rockhillgmc.com',
    'javascript:alert(1)',
    'file:///etc/passwd',
    'ftp://rockhillgmc.com',
    'http://2130706433',
  ]) {
    assert.equal(normalizeDealershipWebsite(raw), null, raw);
  }
});

test('a rejected owner who resubmits onboarding stays rejected and cannot message', async () => {
  const repo = new MemoryOnboardingRepository();
  repo.dealerships.push({
    id: 'roof-rejected',
    name: 'Rock Hill GMC',
    websiteUrl: 'https://rockhillgmc.com',
    onboardSource: 'self_serve',
    isQa: false,
    marketcheckDealerId: null,
    dealerGroupId: null,
    createdBy: 'owner-rejected',
  });
  repo.members.push({ userId: 'owner-rejected', dealershipId: 'roof-rejected', role: 'owner' });
  repo.verifications.push({
    userId: 'owner-rejected',
    status: 'rejected',
    method: 'unmatched',
    emailDomain: 'rockhillgmc.com',
  });

  const { response, json, repo: saved } = await onboard({
    current: user('owner-rejected', 'gm@rockhillgmc.com'),
    body: { dealershipName: 'Rock Hill GMC', website: 'https://rockhillgmc.com' },
    repo,
  });
  assert.equal(response.status, 200);
  assert.equal(json.verification, 'rejected');
  assert.equal(json.redirectTo, '/dealer/welcome');
  assert.equal(saved.verifications.filter((row) => row.userId === 'owner-rejected').length, 1);
  assert.equal(saved.verifications[0]?.status, 'rejected');
  assert.equal(messagingBlockForStatus('rejected'), 'verification_required');
  const store = readFileSync(join(HERE, 'self-serve-onboarding-store.ts'), 'utf8');
  assert.match(store, /\.neq\('status', 'rejected'\)/);
});

test('a rejected mailbox cannot claim or verify through a plus-tag or the QA path', async () => {
  const rejected = async (email: string) => email.toLowerCase().includes('owner') || email.toLowerCase().includes('qa-dealer');
  const empty = new MemoryOnboardingRepository();
  empty.dealerships.push({
    id: 'roof-open',
    name: 'Rock Hill GMC',
    websiteUrl: 'https://rockhillgmc.com',
    onboardSource: null,
    isQa: false,
    marketcheckDealerId: null,
    dealerGroupId: null,
    createdBy: null,
  });
  const plusTag = await onboard({
    current: user('owner-plus', 'owner+desk@rockhillgmc.com'),
    body: { dealershipName: 'Rock Hill GMC', website: 'https://rockhillgmc.com' },
    repo: empty,
    ip: '203.0.113.70',
    rejectedMailbox: rejected,
  });
  assert.equal(plusTag.response.status, 200);
  assert.equal(plusTag.json.verification, 'rejected');
  assert.equal(plusTag.json.redirectTo, '/dealer/welcome');
  assert.equal(plusTag.json.role, null);
  assert.equal(empty.members.length, 0);
  assert.equal(empty.verifications.some((row) => row.status === 'verified'), false);

  const fresh = await onboard({
    current: user('owner-new', 'owner+new@rockhillgmc.com'),
    body: { dealershipName: 'Rock Hill GMC', website: 'https://rockhillgmc.com' },
    ip: '203.0.113.71',
    rejectedMailbox: rejected,
  });
  assert.equal(fresh.json.verification, 'rejected');
  assert.equal(fresh.repo.dealerships.length, 0);
  assert.equal(fresh.repo.members.length, 0);
  assert.equal(fresh.repo.verifications.some((row) => row.status === 'verified'), false);

  const qa = await onboard({
    current: user('qa-held', QA_DEALER_EMAIL),
    body: {},
    ip: '203.0.113.72',
    rejectedMailbox: rejected,
  });
  assert.equal(qa.json.verification, 'rejected');
  assert.equal(qa.repo.dealerships.length, 0);
  assert.equal(qa.repo.members.length, 0);
  assert.equal(qa.repo.verifications.some((row) => row.status === 'verified'), false);

  const down = await onboard({
    current: user('owner-down', 'owner@rockhillgmc.com'),
    body: { dealershipName: 'Rock Hill GMC', website: 'https://rockhillgmc.com' },
    ip: '203.0.113.73',
    rejectedMailbox: async () => 'unavailable',
  });
  assert.equal(down.response.status, 503);
  assert.equal(down.repo.members.length, 0);
  assert.equal(down.repo.verifications.length, 0);

  const qaDown = await onboard({
    current: user('qa-down', QA_DEALER_EMAIL),
    body: {},
    ip: '203.0.113.74',
    rejectedMailbox: async () => {
      throw new Error('lookup failed');
    },
  });
  assert.equal(qaDown.response.status, 503);
  assert.equal(qaDown.repo.members.length, 0);
  assert.equal(qaDown.repo.verifications.some((row) => row.status === 'verified'), false);

  const handler = readFileSync(join(HERE, 'self-serve-onboarding.ts'), 'utf8');
  const route = readFileSync(join(HERE, '../../app/api/dealer/v1/onboarding/route.ts'), 'utf8');
  assert.ok(handler.indexOf('rejectedMailboxHold') < handler.indexOf('repository.grantOwner'));
  assert.ok(handler.indexOf('rejectedMailboxHold') < handler.indexOf('repository.claimSelfServe'));
  assert.match(route, /rejectedMailbox: \(email\) => team\.rejectedMailbox\(email\)/);
});

test('an unmatched plus-tag of a rejected mailbox inserts no verification row', async () => {
  const held = await onboard({
    current: user('owner-plus', 'owner+desk@othergm.com'),
    body: { dealershipName: 'Other Motors', website: 'https://rockhillgmc.com' },
    ip: '203.0.113.75',
    rejectedMailbox: async () => true,
  });
  assert.equal(held.response.status, 200);
  assert.equal(held.json.verification, 'rejected');
  assert.equal(held.repo.verifications.length, 0);
  assert.equal(held.repo.members.length, 0);
  assert.equal(held.repo.dealerships.length, 0);

  const down = await onboard({
    current: user('owner-down', 'owner+desk@othergm.com'),
    body: { dealershipName: 'Other Motors', website: 'https://rockhillgmc.com' },
    ip: '203.0.113.76',
    rejectedMailbox: async () => 'unavailable',
  });
  assert.equal(down.response.status, 503);
  assert.equal(down.repo.verifications.length, 0);

  const thrown = await onboard({
    current: user('owner-throw', 'owner+desk@othergm.com'),
    body: { dealershipName: 'Other Motors', website: 'https://rockhillgmc.com' },
    ip: '203.0.113.77',
    rejectedMailbox: async () => {
      throw new Error('lookup failed');
    },
  });
  assert.equal(thrown.response.status, 503);
  assert.equal(thrown.repo.verifications.length, 0);
  const handler = readFileSync(join(HERE, 'self-serve-onboarding.ts'), 'utf8');
  const unmatched = handler.indexOf("method: 'unmatched'");
  assert.ok(handler.lastIndexOf('rejectedMailboxHold', unmatched) < unmatched);
});

test('an unclaimed website match opens the inbox as a self-serve owner', async () => {
  const { response, json, repo } = await onboard({
    current: user('user-gm', 'gm@rockhillgmc.com'),
    body: { dealershipName: 'Rock Hill GMC', website: 'https://www.shop.rockhillgmc.com/new' },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.equal(json.redirectTo, '/dealer/inbox');
  assert.equal(json.onboardSource, 'self_serve');
  assert.equal(json.isQa, false);
  assert.equal(json.role, 'owner');
  assert.equal(repo.dealerships.length, 1);
  assert.equal(repo.dealerships[0]?.websiteUrl, 'https://rockhillgmc.com');
  assert.equal(repo.dealerships[0]?.onboardSource, 'self_serve');
  assert.equal(repo.dealerships[0]?.isQa, false);
  assert.equal(repo.members[0]?.role, 'owner');
  assert.equal(repo.members[0]?.userId, 'user-gm');
  assert.equal(repo.events[0]?.eventType, 'dealer_self_serve_onboarding');
  assert.equal(JSON.stringify(repo.events[0]?.metadata).includes('gm@'), false);
  assert.equal(json.email, undefined);
});

test('suffix and prefix lookalikes do not claim the real rooftop domain', async () => {
  const repo = new MemoryOnboardingRepository();
  const real = await repo.insertDealership({
    name: 'Rock Hill GMC',
    websiteUrl: 'https://rockhillgmc.com',
    onboardSource: 'self_serve',
    isQa: false,
    marketcheckDealerId: null,
    createdBy: 'owner-1',
  });
  assert.equal(real.ok, true);
  if (real.ok) await repo.grantOwner('owner-1', real.dealership.id);

  for (const [index, website] of ['https://evil-rockhillgmc.com', 'https://rockhillgmc.com.evil.com'].entries()) {
    const emailDomain = normalizeDealershipWebsite(website)?.registrableDomain;
    const { response, json } = await onboard({
      current: user(`spoof-${index}`, `gm@${emailDomain}`),
      body: { dealershipName: 'Spoof Motors', website },
      repo,
      ip: `203.0.113.${30 + index}`,
    });
    assert.equal(response.status, 200, website);
    assert.equal(json.onboardSource, 'self_serve');
    assert.notEqual(json.dealershipId, real.ok ? real.dealership.id : '');
    const created = repo.dealerships.find((row) => row.id === json.dealershipId);
    assert.equal(created?.websiteUrl, `https://${emailDomain}`);
    assert.equal(created?.websiteUrl === 'https://rockhillgmc.com', false);
  }

  const mismatch = await onboard({
    current: user('mismatch', 'gm@rockhillgmc.com'),
    body: { dealershipName: 'Spoof Motors', website: 'https://evil-rockhillgmc.com' },
    ip: '203.0.113.40',
  });
  assert.equal(mismatch.response.status, 200);
  assert.equal(mismatch.json.verification, 'pending');
  assert.equal(mismatch.json.redirectTo, '/dealer/welcome');
  assert.equal(mismatch.json.dealershipId, null);
  assert.equal(mismatch.repo.dealerships.length, 0);
  assert.equal(mismatch.repo.members.length, 0);
  assert.equal(mismatch.repo.verifications[0]?.status, 'pending');
});

test('a co.uk and www website matches only the registrable domain', async () => {
  const { json, repo } = await onboard({
    current: user('uk-user', 'gm@dealer.co.uk'),
    body: { dealershipName: 'Dealer UK', website: 'https://www.dealer.co.uk/used' },
    ip: '203.0.113.50',
  });
  assert.equal(json.onboardSource, 'self_serve');
  assert.equal(repo.dealerships[0]?.websiteUrl, 'https://dealer.co.uk');
  const child = await onboard({
    current: user('uk-child', 'gm@shop.dealer.co.uk'),
    body: { dealershipName: 'Dealer UK', website: 'https://dealer.co.uk' },
    ip: '203.0.113.51',
  });
  assert.equal(child.json.verification, 'pending');
  assert.equal(child.repo.members.some((row) => row.userId === 'uk-child'), false);
});

test('an approved alias can claim the rooftop and a Telnyx sending domain cannot', async () => {
  const repo = new MemoryOnboardingRepository();
  repo.dealerships.push({
    id: 'roof-alias',
    name: 'Rock Hill GMC',
    websiteUrl: 'https://www.rockhillgmc.com',
    onboardSource: null,
    isQa: false,
    marketcheckDealerId: null,
    dealerGroupId: null,
    createdBy: null,
  });
  repo.aliases.push(
    {
      domain: 'rockhillauto.com',
      dealershipId: 'roof-alias',
      dealerGroupId: null,
      isQa: false,
      expiresAt: null,
    },
    {
      domain: 'offers.drevvy.com',
      dealershipId: null,
      dealerGroupId: null,
      isQa: false,
      expiresAt: null,
    },
    {
      domain: 'expired-auto.com',
      dealershipId: 'roof-alias',
      dealerGroupId: null,
      isQa: false,
      expiresAt: '2020-01-01T00:00:00.000Z',
    },
  );

  const claimed = await onboard({
    current: user('alias-user', 'gm@rockhillauto.com'),
    body: { dealershipName: 'Ignored', website: 'https://shop.rockhillgmc.com' },
    repo,
    ip: '203.0.113.60',
  });
  assert.equal(claimed.response.status, 200);
  assert.equal(claimed.json.dealershipId, 'roof-alias');
  assert.equal(claimed.json.onboardSource, 'self_serve');
  assert.equal(claimed.json.isQa, false);
  assert.equal(claimed.json.redirectTo, '/dealer/inbox');
  assert.equal(repo.dealerships[0]?.onboardSource, 'self_serve');
  assert.equal(repo.dealerships[0]?.isQa, false);
  assert.equal(repo.members.some((row) => row.userId === 'alias-user' && row.role === 'owner'), true);

  const telnyx = await onboard({
    current: user('telnyx-user', 'gm@offers.drevvy.com'),
    body: { dealershipName: 'Nope', website: 'https://rockhillgmc.com' },
    ip: '203.0.113.61',
  });
  assert.equal(telnyx.json.verification, 'pending');
  assert.equal(telnyx.repo.members.some((row) => row.userId === 'telnyx-user'), false);

  const expired = await onboard({
    current: user('expired-user', 'gm@expired-auto.com'),
    body: { dealershipName: 'Nope', website: 'https://rockhillgmc.com' },
    repo,
    ip: '203.0.113.62',
  });
  assert.equal(expired.json.verification, 'pending');
  assert.equal(expired.repo.members.some((row) => row.userId === 'expired-user'), false);
});

test('any existing membership blocks a second self-serve claimant', async () => {
  assert.equal(isClaimingRole('owner'), true);
  assert.equal(isClaimingRole('gm'), true);
  assert.equal(isClaimingRole('gsm'), true);
  assert.equal(isClaimingRole('gm_owner'), true);
  assert.equal(isClaimingRole('dealer_group_owner'), true);
  assert.equal(isClaimingRole('salesperson'), true);
  assert.equal(isClaimingRole('internet_rep'), true);
  assert.equal(isClaimingRole(''), true);
  assert.equal(isClaimingRole(null), true);

  for (const role of ['owner', 'gm', 'gsm', 'salesperson', 'internet_rep'] as const) {
    const repo = new MemoryOnboardingRepository();
    repo.dealerships.push({
      id: `roof-${role}`,
      name: 'Rock Hill GMC',
      websiteUrl: 'https://rockhillgmc.com',
      onboardSource: 'inbound',
      isQa: false,
      marketcheckDealerId: null,
      dealerGroupId: null,
      createdBy: 'owner-1',
    });
    repo.members.push({ userId: 'owner-1', dealershipId: `roof-${role}`, role });
    const { response, json } = await onboard({
      current: user(`new-${role}`, 'new@rockhillgmc.com'),
      body: { dealershipName: 'Rock Hill GMC', website: 'rockhillgmc.com' },
      repo,
      ip: `203.0.113.${70 + ['owner', 'gm', 'gsm', 'salesperson', 'internet_rep'].indexOf(role)}`,
    });
    assert.equal(response.status, 200, role);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.equal(json.join, 'requested');
    assert.equal(json.verification, 'pending');
    assert.equal(JSON.stringify(json).includes('owner-1'), false);
    assert.equal(JSON.stringify(json).includes('@'), false);
    assert.equal(repo.members.some((row) => row.userId === `new-${role}`), false);
    assert.equal(repo.joinRequests.some((row) => row.userId === `new-${role}`), true);
  }
});

test('a salesperson or gsm membership is not promoted and blocks self-serve takeover', async () => {
  for (const [index, role] of ['salesperson', 'gsm'].entries()) {
    const repo = new MemoryOnboardingRepository();
    repo.dealerships.push({
      id: 'roof-open',
      name: 'Rock Hill GMC',
      websiteUrl: 'https://rockhillgmc.com/used',
      onboardSource: null,
      isQa: false,
      marketcheckDealerId: '1038994',
      dealerGroupId: null,
      createdBy: null,
    });
    repo.members.push({ userId: 'rep-1', dealershipId: 'roof-open', role });
    const sameUser = await onboard({
      current: user('rep-1', 'rep@rockhillgmc.com'),
      body: { dealershipName: 'Renamed', website: 'https://rockhillgmc.com' },
      repo,
      ip: `203.0.113.${80 + index}`,
    });
    assert.equal(sameUser.response.status, 403, role);
    assert.equal(sameUser.json.error, 'claimed');
    assert.equal(sameUser.json.message, ONBOARDING_MESSAGES.claimed);
    assert.equal(repo.dealerships[0]?.name, 'Rock Hill GMC');
    assert.equal(repo.dealerships[0]?.websiteUrl, 'https://rockhillgmc.com/used');
    assert.equal(repo.dealerships[0]?.onboardSource, null);
    assert.equal(repo.members.find((row) => row.userId === 'rep-1')?.role, role);
    assert.equal(repo.members.filter((row) => row.role === 'owner').length, 0);

    const other = await onboard({
      current: user('new-gm', 'gm@rockhillgmc.com'),
      body: { dealershipName: 'Rock Hill GMC', website: 'https://rockhillgmc.com' },
      repo,
      ip: `198.51.100.${80 + index}`,
    });
    assert.equal(other.response.status, 200, role);
    assert.equal(other.json.join, 'requested');
    assert.equal(repo.members.some((row) => row.userId === 'new-gm'), false);
    assert.equal(repo.dealerships.length, 1);
  }
});

test('two concurrent first claims produce one owner and one already-claimed response', async () => {
  const repo = new MemoryOnboardingRepository();
  const body = { dealershipName: 'Rock Hill GMC', website: 'https://www.rockhillgmc.com' };
  const [first, second] = await Promise.all([
    onboard({
      current: user('race-a', 'a@rockhillgmc.com'),
      body,
      repo,
      ip: '203.0.113.110',
    }),
    onboard({
      current: user('race-b', 'b@rockhillgmc.com'),
      body,
      repo,
      ip: '203.0.113.111',
    }),
  ]);
  const statuses = [first.response.status, second.response.status].sort((left, right) => left - right);
  assert.deepEqual(statuses, [200, 200]);
  const waiting = first.json.join === 'requested' ? first : second;
  assert.equal(waiting.json.join, 'requested');
  assert.equal(repo.dealerships.length, 1);
  assert.equal(repo.members.filter((row) => row.role === 'owner').length, 1);
  assert.equal(repo.members.length, 1);
  assert.equal(repo.joinRequests.length, 1);
});

test('a shared-platform host cannot be claimed from the platform mailbox', async () => {
  const { response, json, repo } = await onboard({
    current: user('gh-staff', 'staff@github.io'),
    body: { dealershipName: 'Jones Honda', website: 'https://joneshonda.github.io' },
    ip: '203.0.113.120',
  });
  assert.equal(response.status, 400);
  assert.equal(json.error, 'invalid_website');
  assert.equal(repo.dealerships.length, 0);
  assert.equal(repo.members.length, 0);
});

test('the QA mailbox joins one QA rooftop and cannot claim a real website', async () => {
  const repo = new MemoryOnboardingRepository();
  const first = await onboard({
    current: user('qa-1', QA_DEALER_EMAIL),
    body: { dealershipName: 'Rock Hill GMC', website: 'https://rockhillgmc.com', email: 'gm@rockhillgmc.com' },
    repo,
    ip: '203.0.113.90',
  });
  assert.equal(first.response.status, 400);
  assert.equal(first.repo.dealerships.length, 0);

  const opened = await onboard({
    current: user('qa-1', QA_DEALER_EMAIL),
    body: { website: 'https://rockhillgmc.com' },
    repo,
    ip: '203.0.113.91',
  });
  assert.equal(opened.response.headers.get('cache-control'), 'private, no-store');
  assert.equal(opened.json.redirectTo, '/dealer/inbox');
  assert.equal(opened.json.onboardSource, 'qa');
  assert.equal(opened.json.isQa, true);
  assert.equal(opened.repo.dealerships.length, 1);
  assert.equal(opened.repo.dealerships[0]?.onboardSource, 'qa');
  assert.equal(opened.repo.dealerships[0]?.isQa, true);
  assert.equal(opened.repo.dealerships[0]?.websiteUrl, 'https://qa.drevvy.com');
  assert.equal(isQaDrevvyEmail('qa-dealer@qa.drevvy.com'), true);
  assert.equal(isQaDrevvyEmail('qa-dealer@notqa.drevvy.com'), false);

  const second = await onboard({
    current: user('qa-2', 'other@qa.drevvy.com'),
    body: {},
    repo,
    ip: '203.0.113.92',
  });
  assert.equal(second.json.dealershipId, opened.json.dealershipId);
  assert.equal(second.repo.dealerships.length, 1);
  assert.equal(second.repo.members.filter((row) => row.dealershipId === opened.json.dealershipId).length, 2);
});

test('onboarding responses stay private and a body email field is rejected', async () => {
  const { response, json, repo } = await onboard({
    current: user('strict-user', 'gm@rockhillgmc.com'),
    body: { email: 'other@evil.com', dealershipName: 'Rock Hill GMC', website: 'https://rockhillgmc.com' },
    ip: '203.0.113.100',
  });
  assert.equal(response.status, 400);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.equal(json.error, 'invalid_body');
  assert.equal(repo.dealerships.length, 0);

  const route = readFileSync(join(HERE, '../../app/api/dealer/v1/onboarding/route.ts'), 'utf8');
  const handler = readFileSync(join(HERE, 'self-serve-onboarding.ts'), 'utf8');
  assert.match(route, /handleDealerOnboarding/);
  assert.match(handler, /privateNoStore/);
  assert.match(handler, /rateLimitIpKey/);
  const store = readFileSync(join(HERE, 'self-serve-onboarding-store.ts'), 'utf8');
  assert.match(store, /domain, dealership_id, dealer_group_id, is_qa, expires_at/);
  assert.match(store, /claim_self_serve_dealership/);
  assert.doesNotMatch(store, /\balias_domain\b/);
  assert.doesNotMatch(store, /update\(\{ role:/);
});

test('onboarding rejects an inspect rooftop override before any write', async () => {
  const response = await postOnboarding(new Request('https://drevvy.test/api/dealer/v1/onboarding?inspect_rooftop_id=roof-1', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ dealershipName: 'Rock Hill GMC', website: 'https://rockhillgmc.com' }),
  }));
  assert.equal(response.status, 403);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  const body = await response.json() as { error?: string; dealershipId?: string };
  assert.equal(body.error, 'inspect_forbidden');
  assert.equal(body.dealershipId, undefined);
});

test('the self-serve website index is additive and is not applied from app code', () => {
  const sql = readFileSync(join(HERE, '../../../../../supabase/migrations/20261213170000_phase_2b_self_serve_website_uidx.sql'), 'utf8');
  assert.match(sql, /create unique index if not exists dealerships_self_serve_website_uidx/);
  assert.match(sql, /onboard_source in \('self_serve', 'qa'\)/);
  assert.equal(/drop table|delete from|apply_migration/i.test(sql), false);
  const digest = createHash('sha256').update(sql).digest('hex');
  assert.equal(digest.length, 64);
});

test('the claim RPC locks the website, denies a second caller, and does not add an owner unique index', () => {
  const sql = readFileSync(join(HERE, '../../../../../supabase/migrations/20261213183000_phase_2b_claim_self_serve_dealership.sql'), 'utf8');
  assert.match(sql, /pg_advisory_xact_lock\(hashtext\(v_root\)::bigint\)/);
  assert.match(sql, /for update/);
  assert.match(sql, /security definer/);
  assert.match(sql, /set search_path = public, pg_temp/);
  assert.match(sql, /revoke all on function public\.claim_self_serve_dealership\(uuid, text, text, text, text, text, uuid\) from public, anon, authenticated/);
  assert.match(sql, /grant execute on function public\.claim_self_serve_dealership\(uuid, text, text, text, text, text, uuid\) to service_role/);
  assert.match(sql, /when unique_violation then/);
  assert.doesNotMatch(sql, /create unique index/i);
  assert.doesNotMatch(sql, /update public\.user_dealerships/i);
  assert.equal(/drop table|delete from|apply_migration/i.test(sql), false);
  const digest = createHash('sha256').update(sql).digest('hex');
  assert.equal(digest.length, 64);
});

test('QA outreach never places a live email, text, or call', async () => {
  assert.deepEqual(qaDealerOutreachDecision({ recipient: 'QA <qa-dealer@qa.drevvy.com>' }), {
    block: true,
    reason: 'qa_recipient',
  });
  assert.equal(qaDealerOutreachDecision({ recipient: 'gm@notqa.drevvy.com' }).block, false);
  assert.equal(qaDealerOutreachDecision({ recipient: 'gm@qa.drevvy.com.evil.com' }).block, false);
  assert.equal(qaDealerOutreachDecision({ recipient: 'sales@rockhillgmc.com', isQa: true }).reason, 'qa_dealership');
  assert.equal(qaDealerOutreachDecision({ recipient: '+18035550100', onboardSource: 'qa' }).reason, 'qa_dealership');
  assert.equal(qaDealerOutreachDecision({ dealerId: 'qa-drevvy' }).reason, 'qa_dealer_id');

  let fetches = 0;
  const fetchImpl: typeof fetch = async () => {
    fetches += 1;
    return new Response(JSON.stringify({ data: { id: 'should-not-send' } }), { status: 200 });
  };
  const webhookUrl = 'https://admin.drevvy.com/api/webhooks/telnyx';
  const email = await createOutboundEmail({
    from: 'Alex <alex.ab12@offers.drevvy.com>',
    replyTo: 'alex.ab12@offers.drevvy.com',
    to: 'Sales <qa-dealer@qa.drevvy.com>',
    subject: 'Still available?',
    text: 'Is stock 1 still available?',
    webhookUrl,
  }, { apiKey: 'test', fetchImpl });
  assert.equal('suppressed' in email && email.suppressed, true);
  assert.equal(fetches, 0);

  const liveLooking = await createOutboundEmail({
    from: 'Alex <alex.ab12@offers.drevvy.com>',
    replyTo: 'alex.ab12@offers.drevvy.com',
    to: 'sales@rockhillgmc.com',
    subject: 'Still available?',
    text: 'Is stock 1 still available?',
    webhookUrl,
    isQa: true,
  }, { apiKey: 'test', fetchImpl });
  assert.equal('error' in liveLooking && liveLooking.error, 'qa_outreach_suppressed');
  assert.equal(fetches, 0);

  const sms = await createOutboundSms({
    from: '+18039878296',
    to: '+18035550100',
    text: 'Is the car still available?',
    webhookUrl,
    onboardSource: 'QA',
  }, { apiKey: 'test', fetchImpl });
  assert.equal('suppressed' in sms && sms.suppressed, true);
  assert.equal(fetches, 0);

  const lookedUp: string[] = [];
  const call = await createOutboundCall({
    connectionId: 'conn',
    from: '+18039878296',
    to: '+18035550100',
    webhookUrl,
    dealerId: 'qa-drevvy',
    isQa: true,
    link: { dealId: 'deal-1', dealerId: '1038994', touchpointId: 'D0' },
  }, {
    apiKey: 'test',
    fetchImpl,
    loadDealership: async (id) => {
      lookedUp.push(id);
      return { isQa: false, onboardSource: 'sales' };
    },
  });
  assert.deepEqual(lookedUp, ['1038994']);
  assert.equal('suppressed' in call, false);
  assert.equal(fetches, 1);

  let posted = 0;
  const gateway = await sendSms({
    to: '+18035550100',
    body: 'Out-the-door price?',
    isQa: true,
    onboardSource: 'qa',
  }, {
    post: async () => {
      posted += 1;
      return { ok: true, id: 'nope' };
    },
  });
  assert.deepEqual(gateway, { ok: false, blocked: 'qa_outreach' });
  assert.equal(posted, 0);

  const allowed = await createOutboundEmail({
    from: 'Alex <alex.ab12@offers.drevvy.com>',
    replyTo: 'alex.ab12@offers.drevvy.com',
    to: 'gm@notqa.drevvy.com',
    subject: 'Still available?',
    text: 'Is stock 1 still available?',
    webhookUrl,
  }, { apiKey: 'test', fetchImpl });
  assert.equal(fetches, 2);
  assert.equal('messageId' in allowed ? allowed.messageId : null, 'should-not-send');
});

test('outreach fails closed on the resolved dealership and ignores a mismatched caller dealerId', async () => {
  let fetches = 0;
  const fetchImpl: typeof fetch = async () => {
    fetches += 1;
    return new Response(JSON.stringify({ data: { call_control_id: 'call-1', id: 'msg-1' } }), { status: 200 });
  };
  const webhookUrl = 'https://admin.drevvy.com/api/webhooks/telnyx';
  const link = { dealId: 'deal-1', dealerId: '1038994', touchpointId: 'D0' };

  const missing = await createOutboundCall({
    connectionId: 'conn',
    from: '+18039878296',
    to: '+18035550100',
    webhookUrl,
    dealerId: '1038994',
    isQa: false,
    link,
  }, { apiKey: 'test', fetchImpl, loadDealership: async () => null });
  assert.equal('suppressed' in missing && missing.suppressed, true);
  assert.equal(fetches, 0);

  const thrown = await createOutboundCall({
    connectionId: 'conn',
    from: '+18039878296',
    to: '+18035550100',
    webhookUrl,
    dealerId: 'qa-drevvy',
    link,
  }, {
    apiKey: 'test',
    fetchImpl,
    loadDealership: async () => {
      throw new Error('dealerships lookup failed');
    },
  });
  assert.equal('suppressed' in thrown && thrown.suppressed, true);
  assert.equal(fetches, 0);

  let qaLookup = '';
  const qaRow = await createOutboundCall({
    connectionId: 'conn',
    from: '+18039878296',
    to: '+18035550100',
    webhookUrl,
    dealerId: '1038994',
    isQa: false,
    onboardSource: 'sales',
    link: { dealId: 'deal-1', dealerId: 'qa-drevvy', touchpointId: 'D0' },
  }, {
    apiKey: 'test',
    fetchImpl,
    loadDealership: async (id) => {
      qaLookup = id;
      return { isQa: true, onboardSource: 'sales' };
    },
  });
  assert.equal(qaLookup, 'qa-drevvy');
  assert.equal('suppressed' in qaRow && qaRow.suppressed, true);
  assert.equal(fetches, 0);

  const sourceQa = await createOutboundEmail({
    from: 'Alex <alex.ab12@offers.drevvy.com>',
    replyTo: 'alex.ab12@offers.drevvy.com',
    to: 'sales@rockhillgmc.com',
    subject: 'Still available?',
    text: 'Is stock 1 still available?',
    webhookUrl,
    dealerId: '1038994',
    link,
  }, {
    apiKey: 'test',
    fetchImpl,
    loadDealership: async () => ({ isQa: false, onboardSource: 'QA' }),
  });
  assert.equal('suppressed' in sourceQa && sourceQa.suppressed, true);
  assert.equal(fetches, 0);

  let posted = 0;
  const gateway = await sendSms({
    to: '+18035550100',
    body: 'Out-the-door price?',
    dealerId: 'qa-drevvy',
    resolvedDealerId: '1038994',
  }, {
    fromNumber: '+18039878296',
    apiKey: 'test-key',
    tenDlcApproved: true,
    store: {
      async isSuppressed() { return false; },
      async suppress() {},
      async getOptOutLineSetting() { return { mode: 'never' as const, silenceHours: null }; },
      async threadSnapshot() { return { priorOutboundCount: 0, lastActivityAt: null }; },
      async recordMessage() {},
    },
    loadDealership: async (id) => {
      assert.equal(id, '1038994');
      return { isQa: false, onboardSource: 'sales' };
    },
    post: async () => {
      posted += 1;
      return { ok: true, id: 'sms-1' };
    },
  });
  assert.equal(gateway.ok, true);
  assert.equal(posted, 1);

  const closed = await sendSms({
    to: '+18035550100',
    body: 'Out-the-door price?',
    dealerId: 'qa-drevvy',
    resolvedDealerId: '1038994',
  }, {
    loadDealership: async () => null,
    post: async () => {
      posted += 1;
      return { ok: true, id: 'nope' };
    },
  });
  assert.deepEqual(closed, { ok: false, blocked: 'qa_outreach' });
  assert.equal(posted, 1);

  const store: CommunicationsStore = {
    async testNumbers() { return new Set<string>(); },
    async findByVendorEvent() { return null; },
    async findCallContext() { return null; },
    async save() { return { id: 'saved-1' }; },
    async attach() {},
    async uploadRecording() { return true; },
  };
  const routed = await sendOutboundSms(store, {
    testMode: true,
    from: '+18039878296',
    to: '+18035550100',
    text: 'Is the car still available?',
    webhookUrl,
    apiKey: 'secret',
    fetchImpl,
    dealerId: 'qa-drevvy',
    isQa: true,
    link,
    loadDealership: async (id) => {
      assert.equal(id, '1038994');
      return { isQa: false, onboardSource: 'inbound' };
    },
  });
  assert.equal('messageId' in routed ? routed.messageId : null, 'msg-1');
  assert.equal(fetches, 1);

  const routedClosed = await sendOutboundSms(store, {
    testMode: true,
    from: '+18039878296',
    to: '+18035550100',
    text: 'Is the car still available?',
    webhookUrl,
    apiKey: 'secret',
    fetchImpl,
    dealerId: '1038994',
    isQa: false,
    link: { dealId: 'deal-1', dealerId: 'qa-drevvy', touchpointId: 'D0' },
    loadDealership: async (id) => {
      assert.equal(id, 'qa-drevvy');
      return { isQa: false, onboardSource: 'qa' };
    },
  });
  assert.equal('suppressed' in routedClosed && routedClosed.suppressed, true);
  assert.equal(fetches, 1);
});

test('claim_self_serve_dealership rejects a second caller, a staffed role, and a unique violation', async () => {
  const db = new PGlite();
  const userA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
  const userB = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
  const userRep = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3';
  const staffed = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
  const gsmRoof = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
  try {
    await db.exec(`
      create schema if not exists auth;
      create table auth.users (id uuid primary key);
      create role anon nologin;
      create role authenticated nologin;
      create role service_role nologin;
      create table public.dealerships (
        id uuid primary key default gen_random_uuid(),
        name text not null,
        marketcheck_dealer_id text,
        marketcheck_website_url text,
        onboard_source text,
        is_qa boolean not null default false,
        created_by uuid,
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now()
      );
      create table public.user_dealerships (
        user_id uuid not null references auth.users(id),
        dealership_id uuid not null references public.dealerships(id),
        role text,
        created_at timestamptz not null default now(),
        primary key (user_id, dealership_id)
      );
      create table public.security_events (
        id uuid primary key default gen_random_uuid(),
        created_at timestamptz not null default now(),
        event_type text not null,
        actor_user_id uuid,
        actor_role text,
        dealership_id uuid,
        target_type text,
        target_id text,
        ip_hash text,
        metadata jsonb not null default '{}'::jsonb
      );
      insert into auth.users (id) values ('${userA}'), ('${userB}'), ('${userRep}');
    `);
    await db.exec(readFileSync(join(HERE, '../../../../../supabase/migrations/20261213170000_phase_2b_self_serve_website_uidx.sql'), 'utf8'));
    await db.exec(readFileSync(join(HERE, '../../../../../supabase/migrations/20261213183000_phase_2b_claim_self_serve_dealership.sql'), 'utf8'));

    const anon = await db.query<{ allowed: boolean }>(
      `select has_function_privilege('anon', 'public.claim_self_serve_dealership(uuid, text, text, text, text, text, uuid)', 'execute') as allowed`,
    );
    const authenticated = await db.query<{ allowed: boolean }>(
      `select has_function_privilege('authenticated', 'public.claim_self_serve_dealership(uuid, text, text, text, text, text, uuid)', 'execute') as allowed`,
    );
    const service = await db.query<{ allowed: boolean }>(
      `select has_function_privilege('service_role', 'public.claim_self_serve_dealership(uuid, text, text, text, text, text, uuid)', 'execute') as allowed`,
    );
    assert.equal(anon.rows[0]?.allowed, false);
    assert.equal(authenticated.rows[0]?.allowed, false);
    assert.equal(service.rows[0]?.allowed, true);

    const first = await claim(db, userA, 'rockhillgmc.com', null);
    assert.equal(first.ok, true);
    const owners = await db.query<{ n: number }>(
      `select count(*)::int as n from public.user_dealerships where role = 'owner'`,
    );
    assert.equal(owners.rows[0]?.n, 1);

    const second = await claim(db, userB, 'rockhillgmc.com', null);
    assert.deepEqual(second, { ok: false, error: 'claimed' });
    const stillOne = await db.query<{ n: number }>(
      `select count(*)::int as n from public.user_dealerships where role = 'owner'`,
    );
    assert.equal(stillOne.rows[0]?.n, 1);

    const reentry = await claim(db, userA, 'rockhillgmc.com', String(first.dealership_id));
    assert.equal(reentry.ok, true);
    const stillReentry = await db.query<{ n: number }>(
      `select count(*)::int as n from public.user_dealerships where role = 'owner'`,
    );
    assert.equal(stillReentry.rows[0]?.n, 1);

    await db.exec(`
      insert into public.dealerships (id, name, marketcheck_website_url, onboard_source, is_qa)
      values ('${staffed}', 'Staffed GMC', 'https://staffed.example/used', 'inbound', false);
      insert into public.user_dealerships (user_id, dealership_id, role)
      values ('${userRep}', '${staffed}', 'salesperson');
      insert into public.dealerships (id, name, marketcheck_website_url, onboard_source, is_qa)
      values ('${gsmRoof}', 'GSM GMC', 'https://gsm.example', null, false);
      insert into public.user_dealerships (user_id, dealership_id, role)
      values ('${userB}', '${gsmRoof}', 'gsm');
    `);
    const promoted = await claim(db, userRep, 'staffed.example', staffed);
    assert.deepEqual(promoted, { ok: false, error: 'claimed' });
    const repRole = await db.query<{ role: string; source: string | null }>(
      `select ud.role, d.onboard_source as source
         from public.user_dealerships ud
         join public.dealerships d on d.id = ud.dealership_id
        where ud.user_id = '${userRep}'`,
    );
    assert.equal(repRole.rows[0]?.role, 'salesperson');
    assert.equal(repRole.rows[0]?.source, 'inbound');

    const gsmBlocked = await claim(db, userA, 'gsm.example', gsmRoof);
    assert.deepEqual(gsmBlocked, { ok: false, error: 'claimed' });
    const gsmRole = await db.query<{ role: string }>(
      `select role from public.user_dealerships where dealership_id = '${gsmRoof}'`,
    );
    assert.deepEqual(gsmRole.rows.map((row) => row.role), ['gsm']);

    await db.exec(`
      insert into public.dealerships (name, marketcheck_website_url, onboard_source, is_qa)
      values ('QA Clash', 'https://clash.example', 'qa', true);
    `);
    const clash = await claim(db, userA, 'clash.example', null);
    assert.deepEqual(clash, { ok: false, error: 'claimed' });
    const clashRows = await db.query<{ n: number; owners: number }>(
      `select count(*)::int as n,
              (select count(*)::int from public.user_dealerships ud
                join public.dealerships d on d.id = ud.dealership_id
               where d.marketcheck_website_url = 'https://clash.example') as owners
         from public.dealerships
        where marketcheck_website_url = 'https://clash.example'`,
    );
    assert.equal(clashRows.rows[0]?.n, 1);
    assert.equal(clashRows.rows[0]?.owners, 0);
  } finally {
    await db.close();
  }
});

async function claim(
  db: PGlite,
  userId: string,
  root: string,
  dealershipId: string | null,
): Promise<{ ok: boolean; error?: string; dealership_id?: string }> {
  const result = await db.query<{ result: { ok: boolean; error?: string; dealership_id?: string } | string }>(
    `select public.claim_self_serve_dealership($1::uuid, $2, $3, $4, $5, $6, $7::uuid) as result`,
    [userId, root, `https://${root}`, `${root} motors`, 'ip-hash', 'website', dealershipId],
  );
  const payload = result.rows[0]?.result;
  if (typeof payload === 'string') return JSON.parse(payload) as { ok: boolean; error?: string; dealership_id?: string };
  return payload ?? { ok: false, error: 'invalid' };
}
