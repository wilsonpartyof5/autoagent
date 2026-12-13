import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { POST as postOnboarding } from '@/app/api/dealer/v1/onboarding/route';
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
import { normalizeDealershipWebsite } from './website-domain';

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
  private seq = 1;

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
      existing.role = 'owner';
      return;
    }
    this.members.push({ userId, dealershipId, role: 'owner' });
  }

  async insertSecurityEvent(input: EventRow & { actorRole: string; ipHash: string | null }) {
    this.events.push({
      eventType: input.eventType,
      actorUserId: input.actorUserId,
      dealershipId: input.dealershipId,
      metadata: input.metadata,
    });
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
}) {
  const repo = input.repo ?? new MemoryOnboardingRepository();
  const response = await handleDealerOnboarding(
    request(input.body ?? {}, input.ip ?? `203.0.113.${repo.dealerships.length + 20}`),
    {
      getUser: async () => input.current,
      repository: repo,
      rateLimitStore: input.store ?? new MemoryRateLimitStore(),
      nowMs: Date.parse('2026-12-13T16:00:00.000Z'),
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
  assert.equal(mismatch.response.status, 400);
  assert.equal(mismatch.json.error, 'domain_mismatch');
  assert.equal(mismatch.repo.dealerships.length, 0);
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
  assert.equal(child.json.error, 'domain_mismatch');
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
  assert.equal(telnyx.json.error, 'domain_mismatch');

  const expired = await onboard({
    current: user('expired-user', 'gm@expired-auto.com'),
    body: { dealershipName: 'Nope', website: 'https://rockhillgmc.com' },
    repo,
    ip: '203.0.113.62',
  });
  assert.equal(expired.json.error, 'domain_mismatch');
});

test('an existing owner or GM blocks a second self-serve claimant', async () => {
  assert.equal(isClaimingRole('owner'), true);
  assert.equal(isClaimingRole('gm'), true);
  assert.equal(isClaimingRole('gm_owner'), true);
  assert.equal(isClaimingRole('dealer_group_owner'), true);
  assert.equal(isClaimingRole('salesperson'), false);

  for (const role of ['owner', 'gm'] as const) {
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
      ip: role === 'owner' ? '203.0.113.70' : '203.0.113.71',
    });
    assert.equal(response.status, 403, role);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.equal(json.error, 'claimed');
    assert.equal(json.message, ONBOARDING_MESSAGES.claimed);
    assert.equal(JSON.stringify(json).includes('owner-1'), false);
    assert.equal(JSON.stringify(json).includes('@'), false);
    assert.equal(repo.members.some((row) => row.userId === `new-${role}`), false);
  }
});

test('a rooftop with only a salesperson can be claimed by the matching work email', async () => {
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
  repo.members.push({ userId: 'rep-1', dealershipId: 'roof-open', role: 'salesperson' });
  const { json, repo: same } = await onboard({
    current: user('rep-1', 'rep@rockhillgmc.com'),
    body: { dealershipName: 'Renamed', website: 'https://rockhillgmc.com' },
    repo,
    ip: '203.0.113.80',
  });
  assert.equal(json.dealershipId, 'roof-open');
  assert.equal(json.redirectTo, '/dealer/inbox');
  assert.equal(same.dealerships[0]?.name, 'Rock Hill GMC');
  assert.equal(same.dealerships[0]?.onboardSource, 'self_serve');
  assert.equal(same.dealerships[0]?.isQa, false);
  assert.equal(same.members.find((row) => row.userId === 'rep-1')?.role, 'owner');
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
  assert.doesNotMatch(store, /\balias_domain\b/);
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

  const call = await createOutboundCall({
    connectionId: 'conn',
    from: '+18039878296',
    to: '+18035550100',
    webhookUrl,
    dealerId: 'qa-drevvy',
    link: { dealId: 'deal-1', dealerId: '1038994', touchpointId: 'D0' },
  }, { apiKey: 'test', fetchImpl });
  assert.equal('suppressed' in call && call.suppressed, true);
  assert.equal(fetches, 0);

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
  assert.equal(fetches, 1);
  assert.equal('messageId' in allowed ? allowed.messageId : null, 'should-not-send');
});
