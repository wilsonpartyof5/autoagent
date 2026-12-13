import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { VerifiedTokenCache } from '../auth/verified-token-cache';
import {
  DealerAuthError,
  loadDealerMemberships,
  requireDealerApi,
  requireDeskSession,
  requirePlatformAdminApi,
  resolveDealerAccess,
  type DealerRooftop,
} from './session';

const HERE = dirname(fileURLToPath(import.meta.url));
const NOW = 1_700_000_000_000;
const ROOF: DealerRooftop = { id: 'roof-1', name: 'North Motors', role: 'salesperson' };

function jwtWithExp(expSeconds: number, signature: string): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ sub: 'dealer-1', exp: expSeconds })).toString('base64url');
  return `${header}.${payload}.${signature}`;
}

function bearer(token: string): Request {
  return new Request('https://drevvy.test/dealer', {
    headers: { authorization: `Bearer ${token}` },
  });
}

test('rooftop membership is one join and role checks stay live', async () => {
  const calls: string[] = [];
  const admin = {
    from(table: string) {
      calls.push(`from:${table}`);
      return {
        select(columns: string) {
          calls.push(`select:${columns}`);
          return {
            eq() {
              return Promise.resolve({
                data: [
                  {
                    dealership_id: 'roof-1',
                    role: 'owner',
                    dealerships: { id: 'roof-1', name: '  Lakeside Honda  ' },
                  },
                  {
                    dealership_id: 'roof-2',
                    role: 'salesperson',
                    dealerships: [{ id: 'roof-2', name: 'Midtown' }],
                  },
                  {
                    dealership_id: 'roof-3',
                    role: 'bdc',
                    dealerships: null,
                  },
                ],
                error: null,
              });
            },
          };
        },
      };
    },
  };

  const rooftops = await loadDealerMemberships('user-1', admin);
  assert.deepEqual(rooftops, [
    { id: 'roof-1', name: 'Lakeside Honda', role: 'owner' },
    { id: 'roof-2', name: 'Midtown', role: 'salesperson' },
  ]);
  assert.deepEqual(calls, [
    'from:user_dealerships',
    'select:dealership_id, role, dealerships(id, name)',
  ]);

  const failing = {
    from(table: string) {
      calls.push(`from:${table}`);
      return {
        select() {
          return {
            eq: async () => ({ data: null, error: { message: 'membership down' } }),
          };
        },
      };
    },
  };
  await assert.rejects(
    () => loadDealerMemberships('user-1', failing),
    (error: unknown) => error instanceof DealerAuthError && error.status === 503,
  );
  assert.equal(calls.filter((call) => call === 'from:dealerships').length, 0);
});

test('membership and platform-admin lookups run together and are not cached', async () => {
  const order: string[] = [];
  let releaseMembership: () => void = () => {};
  const membershipGate = new Promise<void>((resolve) => {
    releaseMembership = resolve;
  });
  let releaseAdmin: () => void = () => {};
  const adminGate = new Promise<void>((resolve) => {
    releaseAdmin = resolve;
  });

  const access = await resolveDealerAccess('user-1', {
    memberships: async () => {
      order.push('memberships:start');
      releaseAdmin();
      await membershipGate;
      order.push('memberships:end');
      return [ROOF];
    },
    platformAdmin: async () => {
      order.push('admin:start');
      await adminGate;
      order.push('admin:end');
      releaseMembership();
      return true;
    },
  });
  assert.equal(access.platformAdmin, true);
  assert.equal(access.rooftops[0]?.id, 'roof-1');
  assert.deepEqual(order, ['memberships:start', 'admin:start', 'admin:end', 'memberships:end']);

  let adminCalls = 0;
  const original = console.error;
  console.error = () => {};
  try {
    const withRooftop = await resolveDealerAccess('user-1', {
      memberships: async () => [ROOF],
      platformAdmin: async () => {
        adminCalls += 1;
        throw new DealerAuthError('down', 503, 'service_unavailable');
      },
    });
    assert.equal(withRooftop.platformAdmin, false);
    await assert.rejects(
      () => resolveDealerAccess('user-2', {
        memberships: async () => [],
        platformAdmin: async () => {
          adminCalls += 1;
          throw new DealerAuthError('down', 503, 'service_unavailable');
        },
      }),
      (error: unknown) => error instanceof DealerAuthError && error.status === 503,
    );
    await assert.rejects(
      () => resolveDealerAccess('user-2', {
        memberships: async () => [],
        platformAdmin: async () => {
          adminCalls += 1;
          throw new DealerAuthError('down', 503, 'service_unavailable');
        },
      }),
      (error: unknown) => error instanceof DealerAuthError,
    );
  } finally {
    console.error = original;
  }
  assert.equal(adminCalls, 3);
});

test('dealer API resolves the user once and keeps rooftop role checks live', async () => {
  const cache = new VerifiedTokenCache();
  const token = jwtWithExp((NOW / 1000) + 3_600, 'dealer');
  const request = bearer(token);
  let getUserCalls = 0;
  let membershipCalls = 0;
  let adminCalls = 0;
  const options = {
    cache,
    nowMs: NOW,
    getUser: async () => {
      getUserCalls += 1;
      return { user: { id: 'dealer-1', email: 'maya@lakesidehonda.com' }, error: null };
    },
    memberships: async () => {
      membershipCalls += 1;
      return [ROOF];
    },
    platformAdmin: async () => {
      adminCalls += 1;
      return false;
    },
  };

  const session = await requireDealerApi(request, options);
  const again = await requireDealerApi(request, { ...options, nowMs: NOW + 1_000 });
  assert.equal(session.userId, 'dealer-1');
  assert.equal(session.email, 'maya@lakesidehonda.com');
  assert.equal(again.role, 'salesperson');
  assert.equal(getUserCalls, 1);
  assert.equal(membershipCalls, 2);
  assert.equal(adminCalls, 2);

  const fresh = await requireDealerApi(request, { ...options, nowMs: NOW + 1_000, fresh: true });
  assert.equal(fresh.userId, 'dealer-1');
  assert.equal(getUserCalls, 2);
  assert.equal(membershipCalls, 3);

  let deniedCalls = 0;
  await assert.rejects(
    () => requireDealerApi(bearer(jwtWithExp((NOW / 1000) + 60, 'outsider')), {
      cache: new VerifiedTokenCache(),
      nowMs: NOW,
      getUser: async () => {
        deniedCalls += 1;
        return { user: { id: 'outsider', email: 'out@example.com' }, error: null };
      },
      memberships: async () => [],
      platformAdmin: async () => false,
    }),
    (error: unknown) => error instanceof DealerAuthError && error.status === 403 && error.code === 'not_a_dealer',
  );
  assert.equal(deniedCalls, 1);

  const anonymousCache = new VerifiedTokenCache();
  const anonymousToken = 'not-a-jwt';
  let anonymousCalls = 0;
  const anonymousGetUser = async () => {
    anonymousCalls += 1;
    return { user: null, error: { message: 'expired', status: 401 } };
  };
  await assert.rejects(
    () => requireDeskSession(bearer(anonymousToken), {
      cache: anonymousCache,
      nowMs: NOW,
      getUser: anonymousGetUser,
      memberships: async () => {
        throw new Error('membership should not run');
      },
      platformAdmin: async () => {
        throw new Error('admin lookup should not run');
      },
    }),
    (error: unknown) => error instanceof DealerAuthError && error.status === 401,
  );
  await assert.rejects(
    () => requireDeskSession(bearer(anonymousToken), {
      cache: anonymousCache,
      nowMs: NOW,
      getUser: anonymousGetUser,
      memberships: async () => [],
      platformAdmin: async () => false,
    }),
    (error: unknown) => error instanceof DealerAuthError && error.status === 401,
  );
  assert.equal(anonymousCalls, 2);
  assert.equal(anonymousCache.size, 0);
});

test('platform admin, billing, and mark-sold bypass the verified-token cache', async () => {
  const cache = new VerifiedTokenCache();
  const token = jwtWithExp((NOW / 1000) + 3_600, 'admin');
  cache.remember(token, {
    userId: 'stale-admin',
    email: 'stale@example.com',
    tokenExpMs: NOW + 120_000,
  }, NOW);
  let getUserCalls = 0;
  let adminCalls = 0;
  const request = bearer(token);
  const options = {
    cache,
    nowMs: NOW,
    getUser: async () => {
      getUserCalls += 1;
      return { user: { id: 'admin-1', email: 'dustin@drevvy.com' }, error: null };
    },
    platformAdmin: async () => {
      adminCalls += 1;
      return true;
    },
  };

  const first = await requirePlatformAdminApi(request, options);
  const second = await requirePlatformAdminApi(request, { ...options, fresh: true, nowMs: NOW + 1_000 });
  assert.equal(first.userId, 'admin-1');
  assert.equal(second.userId, 'admin-1');
  assert.equal(getUserCalls, 2);
  assert.equal(adminCalls, 2);

  let revokedCalls = 0;
  await assert.rejects(
    () => requirePlatformAdminApi(request, {
      ...options,
      nowMs: NOW + 2_000,
      getUser: async () => {
        revokedCalls += 1;
        return { user: null, error: { message: 'revoked', status: 401 } };
      },
    }),
    (error: unknown) => error instanceof DealerAuthError && error.status === 401,
  );
  assert.equal(revokedCalls, 1);
  assert.equal(cache.read(token, NOW + 2_000), null);

  const sessionSource = readFileSync(join(HERE, 'session.ts'), 'utf8');
  const dealerApi = sessionSource.slice(
    sessionSource.indexOf('export async function requireDealerApi'),
    sessionSource.indexOf('export async function requireDeskSession'),
  );
  const desk = sessionSource.slice(
    sessionSource.indexOf('export async function requireDeskSession'),
    sessionSource.indexOf('export async function requirePlatformAdminApi'),
  );
  assert.equal(dealerApi.includes('userFromRequest'), false);
  assert.equal(desk.includes('userFromRequest'), false);
  assert.equal((dealerApi.match(/resolveLiveDealer\(/g) ?? []).length, 1);
  assert.equal((desk.match(/resolveLiveDealer\(/g) ?? []).length, 1);
  assert.match(sessionSource, /Promise\.all\(/);
  assert.match(sessionSource, /dealerships\(id, name\)/);
  const platform = sessionSource.slice(sessionSource.indexOf('export async function requirePlatformAdminApi'));
  assert.match(platform, /fresh:\s*true/);

  const routes = [
    '../../app/api/dealer/v1/billing/route.ts',
    '../../app/api/dealer/v1/leads/[leadId]/sold/route.ts',
    '../../app/api/dealer/v1/leads/[leadId]/messages/route.ts',
    '../../app/api/dealer/v1/leads/[leadId]/numbers/route.ts',
    '../../app/dealer/(desk)/billing/page.tsx',
    '../../app/dealer/actions.ts',
    '../../app/dealer/demo-actions.ts',
    '../dealer/global-messaging.ts',
  ];
  for (const file of routes) {
    assert.match(readFileSync(join(HERE, file), 'utf8'), /fresh:\s*true|evictVerifiedToken\(/, file);
  }
  const soldAction = readFileSync(join(HERE, '../../app/dealer/actions.ts'), 'utf8');
  const markSold = soldAction.slice(
    soldAction.indexOf('export async function markConversationSold'),
    soldAction.indexOf('export async function postConversationMessage'),
  );
  assert.match(markSold, /requireDealerPageSession\(\{\s*fresh:\s*true\s*\}\)/);
  const signOut = readFileSync(join(HERE, '../../app/dealer/demo-actions.ts'), 'utf8');
  assert.match(signOut, /evictVerifiedToken\(accessToken\)/);
  const globalMessaging = readFileSync(join(HERE, 'global-messaging.ts'), 'utf8');
  assert.match(globalMessaging, /requireAlphaAdminApi\(\{\s*\n\s*fresh:\s*true/);
  assert.match(globalMessaging, /record_alpha_admin_access/);
  const globalPage = globalMessaging.slice(globalMessaging.indexOf('export async function loadGlobalThreadListForCurrentAdmin'));
  assert.ok(globalPage.indexOf('recordGlobalAccess') < globalPage.indexOf('readGlobalThreadSummaries'));
});
