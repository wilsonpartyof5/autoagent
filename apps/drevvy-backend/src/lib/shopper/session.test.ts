import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  VERIFIED_TOKEN_CACHE_MAX,
  VERIFIED_TOKEN_TTL_MS,
  VerifiedTokenCache,
  evictVerifiedToken,
  sharedVerifiedTokenCacheInstance,
  tokenExpMsFromVerifiedJwt,
  verifiedTokenCacheKey,
  verifiedTokenExpiresAtMs,
  verifyBearerToken,
  type BearerGetUserResult,
} from '../auth/verified-token-cache';
import { ConsumerAuthError, requireConsumerAuth } from '../consumer/auth';
import { deleteConsumerAccount } from './account-deletion';
import { ShopperAuthError, requireShopperAuth } from './session';

const HERE = dirname(fileURLToPath(import.meta.url));
const NOW = 1_700_000_000_000;

function jwtWithExp(exp: number | string | null, signature = 'sig'): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const body = exp === null ? { sub: 'user-1' } : { sub: 'user-1', exp };
  const payload = Buffer.from(JSON.stringify(body)).toString('base64url');
  return `${header}.${payload}.${signature}`;
}

function bearer(token: string): Request {
  return new Request('https://drevvy.test/shopper', {
    headers: { authorization: `Bearer ${token}` },
  });
}

function userResult(id: string, email: string | null = 'shopper@example.com'): BearerGetUserResult {
  return { user: { id, email }, error: null };
}

test('verified token keys are sha256 digests and deadlines respect exp', () => {
  const token = jwtWithExp((NOW / 1000) + 120);
  const key = verifiedTokenCacheKey(token);
  assert.equal(key, createHash('sha256').update(token).digest('hex'));
  assert.equal(key.includes(token), false);
  assert.match(key, /^[a-f0-9]{64}$/);
  assert.equal(tokenExpMsFromVerifiedJwt(token), NOW + 120_000);
  assert.equal(tokenExpMsFromVerifiedJwt('not-a-jwt'), null);
  assert.equal(tokenExpMsFromVerifiedJwt(jwtWithExp(null)), null);
  assert.equal(tokenExpMsFromVerifiedJwt('aaa.@@@.bbb'), null);
  assert.equal(verifiedTokenExpiresAtMs(NOW, NOW + 120_000), NOW + VERIFIED_TOKEN_TTL_MS);
  assert.equal(verifiedTokenExpiresAtMs(NOW, NOW + 10_000), NOW + 10_000);
  assert.equal(verifiedTokenExpiresAtMs(NOW, null), NOW + VERIFIED_TOKEN_TTL_MS);
  assert.equal(VERIFIED_TOKEN_TTL_MS, 60_000);
  assert.equal(VERIFIED_TOKEN_CACHE_MAX, 2_000);
});

test('a cache hit inside the TTL does not call getUser again', async () => {
  const cache = new VerifiedTokenCache();
  const token = jwtWithExp((NOW / 1000) + 3_600);
  let calls = 0;
  const getUser = async () => {
    calls += 1;
    return userResult('user-1');
  };

  const first = await verifyBearerToken({ token, nowMs: NOW, cache, getUser });
  const second = await verifyBearerToken({ token, nowMs: NOW + 59_999, cache, getUser });
  assert.equal(first?.userId, 'user-1');
  assert.equal(second?.email, 'shopper@example.com');
  assert.equal(calls, 1);
  assert.deepEqual(cache.keys(), [verifiedTokenCacheKey(token)]);
});

test('a cache entry expires at 60 seconds and at the token exp when that is sooner', async () => {
  const longLived = new VerifiedTokenCache();
  const longToken = jwtWithExp((NOW / 1000) + 3_600, 'long');
  let longCalls = 0;
  const longGetUser = async () => {
    longCalls += 1;
    return userResult('user-long');
  };
  await verifyBearerToken({ token: longToken, nowMs: NOW, cache: longLived, getUser: longGetUser });
  await verifyBearerToken({ token: longToken, nowMs: NOW + 59_999, cache: longLived, getUser: longGetUser });
  await verifyBearerToken({ token: longToken, nowMs: NOW + 60_000, cache: longLived, getUser: longGetUser });
  assert.equal(longCalls, 2);

  const shortLived = new VerifiedTokenCache();
  const shortToken = jwtWithExp((NOW / 1000) + 10, 'short');
  let shortCalls = 0;
  const shortGetUser = async () => {
    shortCalls += 1;
    return userResult('user-short');
  };
  await verifyBearerToken({ token: shortToken, nowMs: NOW, cache: shortLived, getUser: shortGetUser });
  await verifyBearerToken({ token: shortToken, nowMs: NOW + 9_999, cache: shortLived, getUser: shortGetUser });
  await verifyBearerToken({ token: shortToken, nowMs: NOW + 10_000, cache: shortLived, getUser: shortGetUser });
  assert.equal(shortCalls, 2);

  const missingExp = new VerifiedTokenCache();
  const bareToken = 'not-a-jwt';
  let bareCalls = 0;
  await verifyBearerToken({
    token: bareToken,
    nowMs: NOW,
    cache: missingExp,
    getUser: async () => {
      bareCalls += 1;
      return userResult('user-bare');
    },
  });
  await verifyBearerToken({
    token: bareToken,
    nowMs: NOW + 60_000,
    cache: missingExp,
    getUser: async () => {
      bareCalls += 1;
      return userResult('user-bare');
    },
  });
  assert.equal(bareCalls, 2);
  assert.equal(tokenExpMsFromVerifiedJwt(bareToken), null);
});

test('negative, 401, and thrown getUser results are not cached', async () => {
  const cache = new VerifiedTokenCache();
  const token = jwtWithExp((NOW / 1000) + 3_600, 'denied');
  let calls = 0;
  const deny = async (): Promise<BearerGetUserResult> => {
    calls += 1;
    return { user: null, error: { message: 'expired', status: 401 } };
  };
  assert.equal(await verifyBearerToken({ token, nowMs: NOW, cache, getUser: deny }), null);
  assert.equal(await verifyBearerToken({ token, nowMs: NOW, cache, getUser: deny }), null);
  assert.equal(cache.size, 0);
  assert.equal(calls, 2);

  const empty = new VerifiedTokenCache();
  let emptyCalls = 0;
  assert.equal(await verifyBearerToken({
    token: jwtWithExp((NOW / 1000) + 30, 'empty'),
    nowMs: NOW,
    cache: empty,
    getUser: async () => {
      emptyCalls += 1;
      return { user: null, error: null };
    },
  }), null);
  assert.equal(await verifyBearerToken({
    token: jwtWithExp((NOW / 1000) + 30, 'blank-id'),
    nowMs: NOW,
    cache: empty,
    getUser: async () => {
      emptyCalls += 1;
      return { user: { id: '', email: 'a@b.c' }, error: null };
    },
  }), null);
  assert.equal(empty.size, 0);
  assert.equal(emptyCalls, 2);

  const throwing = new VerifiedTokenCache();
  let thrown = 0;
  const boom = async () => {
    thrown += 1;
    throw new Error('network');
  };
  await assert.rejects(() => verifyBearerToken({
    token: jwtWithExp((NOW / 1000) + 30, 'throw'),
    nowMs: NOW,
    cache: throwing,
    getUser: boom,
  }));
  await assert.rejects(() => verifyBearerToken({
    token: jwtWithExp((NOW / 1000) + 30, 'throw'),
    nowMs: NOW,
    cache: throwing,
    getUser: boom,
  }));
  assert.equal(throwing.size, 0);
  assert.equal(thrown, 2);

  const revoked = new VerifiedTokenCache();
  const liveToken = jwtWithExp((NOW / 1000) + 3_600, 'revoke');
  await verifyBearerToken({
    token: liveToken,
    nowMs: NOW,
    cache: revoked,
    getUser: async () => userResult('user-1'),
  });
  assert.equal(revoked.size, 1);
  assert.equal(await verifyBearerToken({
    token: liveToken,
    nowMs: NOW + 1_000,
    cache: revoked,
    fresh: true,
    getUser: async () => ({ user: null, error: { message: 'revoked', status: 401 } }),
  }), null);
  assert.equal(revoked.size, 0);
  let afterRevokeCalls = 0;
  const after = await verifyBearerToken({
    token: liveToken,
    nowMs: NOW + 1_000,
    cache: revoked,
    getUser: async () => {
      afterRevokeCalls += 1;
      return userResult('user-1');
    },
  });
  assert.equal(afterRevokeCalls, 1);
  assert.equal(after?.userId, 'user-1');
  assert.equal(revoked.size, 1);
});

test('the cache caps at 2,000 entries and evicts the least recently used', async () => {
  const capped = new VerifiedTokenCache(2);
  const now = NOW;
  const record = (id: string) => ({ userId: id, email: null, tokenExpMs: now + 120_000 });
  capped.remember('token-a', record('a'), now);
  capped.remember('token-b', record('b'), now);
  capped.read('token-a', now);
  capped.remember('token-c', record('c'), now);
  assert.equal(capped.read('token-a', now)?.userId, 'a');
  assert.equal(capped.read('token-b', now), null);
  assert.equal(capped.read('token-c', now)?.userId, 'c');
  assert.equal(capped.size, 2);

  const fifo = new VerifiedTokenCache(2);
  fifo.remember('first', record('first'), now);
  fifo.remember('second', record('second'), now);
  fifo.remember('third', record('third'), now);
  assert.equal(fifo.read('first', now), null);
  assert.equal(fifo.read('second', now)?.userId, 'second');
  assert.equal(fifo.read('third', now)?.userId, 'third');

  const full = new VerifiedTokenCache();
  for (let index = 0; index < VERIFIED_TOKEN_CACHE_MAX; index += 1) {
    full.remember(`token-${index}`, record(`user-${index}`), now);
  }
  assert.equal(full.size, VERIFIED_TOKEN_CACHE_MAX);
  full.remember('token-overflow', record('overflow'), now);
  assert.equal(full.size, VERIFIED_TOKEN_CACHE_MAX);
  assert.equal(full.read('token-0', now), null);
  assert.equal(full.read('token-overflow', now)?.userId, 'overflow');
  assert.equal(full.read(`token-${VERIFIED_TOKEN_CACHE_MAX - 1}`, now)?.userId, `user-${VERIFIED_TOKEN_CACHE_MAX - 1}`);
  assert.equal(full.keys().every((key) => /^[a-f0-9]{64}$/.test(key)), true);
  assert.equal(full.keys().includes('token-overflow'), false);
});

test('evictVerifiedToken drops one entry immediately and leaves the others', () => {
  const cache = sharedVerifiedTokenCacheInstance();
  const keep = jwtWithExp((NOW / 1000) + 600, `keep-${NOW}`);
  const drop = jwtWithExp((NOW / 1000) + 600, `drop-${NOW}`);
  cache.remember(keep, { userId: 'keep', email: 'keep@example.com', tokenExpMs: NOW + 120_000 }, NOW);
  cache.remember(drop, { userId: 'drop', email: 'drop@example.com', tokenExpMs: NOW + 120_000 }, NOW);
  evictVerifiedToken(drop);
  assert.equal(cache.read(drop, NOW), null);
  assert.equal(cache.read(keep, NOW)?.userId, 'keep');
  evictVerifiedToken(keep);
  assert.equal(cache.read(keep, NOW), null);
});

test('fresh shopper auth bypasses the cache and a shared key is rejected first', async () => {
  const cache = new VerifiedTokenCache();
  const token = jwtWithExp((NOW / 1000) + 3_600, 'shopper');
  let calls = 0;
  let liveId = 'user-live';
  const getUser = async () => {
    calls += 1;
    return userResult(liveId);
  };
  const options = { cache, nowMs: NOW, getUser, inventoryApiKey: 'search-key' };

  const first = await requireShopperAuth(bearer(token), options);
  const second = await requireShopperAuth(bearer(token), { ...options, nowMs: NOW + 1_000 });
  assert.equal(first.userId, 'user-live');
  assert.equal(second.userId, 'user-live');
  assert.equal(calls, 1);

  liveId = 'user-fresh';
  const fresh = await requireShopperAuth(bearer(token), { ...options, nowMs: NOW + 1_000, fresh: true });
  assert.equal(fresh.userId, 'user-fresh');
  assert.equal(calls, 2);

  const searchKey = 'search-key';
  cache.remember(searchKey, { userId: 'cached-attacker', email: null, tokenExpMs: NOW + 120_000 }, NOW);
  let sharedCalls = 0;
  await assert.rejects(
    () => requireShopperAuth(bearer(searchKey), {
      cache,
      nowMs: NOW,
      inventoryApiKey: searchKey,
      getUser: async () => {
        sharedCalls += 1;
        return userResult('should-not-run');
      },
    }),
    (error: unknown) => error instanceof ShopperAuthError && error.code === 'shared_key_rejected',
  );
  await assert.rejects(
    () => requireShopperAuth(new Request('https://drevvy.test/shopper', {
      headers: { 'x-api-key': searchKey },
    }), {
      cache,
      nowMs: NOW,
      inventoryApiKey: searchKey,
      getUser: async () => {
        sharedCalls += 1;
        return userResult('should-not-run');
      },
    }),
    (error: unknown) => error instanceof ShopperAuthError && error.code === 'shared_key_rejected',
  );
  assert.equal(sharedCalls, 0);
  assert.equal(cache.read(searchKey, NOW)?.userId, 'cached-attacker');
});

test('consumer auth uses the same cache rules and account deletion evicts the token', async () => {
  const cache = new VerifiedTokenCache();
  const token = jwtWithExp((NOW / 1000) + 3_600, 'consumer');
  let calls = 0;
  const getUser = async () => {
    calls += 1;
    return userResult('consumer-1');
  };
  const first = await requireConsumerAuth(bearer(token), { cache, nowMs: NOW, getUser });
  const second = await requireConsumerAuth(bearer(token), { cache, nowMs: NOW + 1_000, getUser });
  assert.equal(first.userId, 'consumer-1');
  assert.equal(first.token, token);
  assert.equal(second.userId, 'consumer-1');
  assert.equal(calls, 1);

  const fresh = await requireConsumerAuth(bearer(token), { cache, nowMs: NOW + 1_000, getUser, fresh: true });
  assert.equal(fresh.userId, 'consumer-1');
  assert.equal(calls, 2);

  const searchKey = 'inventory-search-key';
  cache.remember(searchKey, { userId: 'cached', email: null, tokenExpMs: NOW + 120_000 }, NOW);
  let sharedCalls = 0;
  await assert.rejects(
    () => requireConsumerAuth(bearer(searchKey), {
      cache,
      nowMs: NOW,
      inventoryApiKey: searchKey,
      getUser: async () => {
        sharedCalls += 1;
        return userResult('nope');
      },
    }),
    (error: unknown) => error instanceof ConsumerAuthError && error.code === 'shared_key_rejected',
  );
  assert.equal(sharedCalls, 0);

  const shared = sharedVerifiedTokenCacheInstance();
  const doomed = jwtWithExp((NOW / 1000) + 600, `delete-${NOW}`);
  shared.remember(doomed, { userId: 'shopper-1', email: 'a@b.c', tokenExpMs: NOW + 120_000 }, NOW);
  const original = console.error;
  console.error = () => {};
  try {
    await deleteConsumerAccount({
      userId: 'shopper-1',
      accessToken: doomed,
      env: { NODE_ENV: 'test' },
      fetchImpl: async () => {
        throw new Error('vendor cleanup should not run');
      },
      admin: {
        rpc: async () => ({ error: null }),
        auth: {
          admin: {
            signOut: async () => ({ error: null }),
            deleteUser: async () => ({ error: null }),
          },
        },
      },
    });
  } finally {
    console.error = original;
  }
  assert.equal(shared.read(doomed, NOW), null);
});

test('sensitive shopper, admin, and sign-out routes ask for a fresh user and eviction', () => {
  const cacheSource = readFileSync(join(HERE, '../auth/verified-token-cache.ts'), 'utf8');
  assert.match(cacheSource, /crypto\.createHash\('sha256'\)/);
  assert.equal(cacheSource.includes('SUPABASE_JWT_SECRET'), false);
  assert.equal(cacheSource.includes('console.'), false);
  const verify = cacheSource.slice(cacheSource.indexOf('export async function verifyBearerToken'));
  assert.ok(verify.indexOf('getUser(input.token)') < verify.indexOf('tokenExpMsFromVerifiedJwt'));

  const shopper = readFileSync(join(HERE, 'session.ts'), 'utf8');
  const shopperFn = shopper.slice(
    shopper.indexOf('export async function requireShopperAuth'),
    shopper.indexOf('function shopperAuthConfigured'),
  );
  assert.ok(shopperFn.indexOf('rejectSharedInventoryCredential') < shopperFn.indexOf('verifyBearerToken'));
  assert.equal(shopperFn.includes('tokenExpMsFromVerifiedJwt'), false);

  const consumer = readFileSync(join(HERE, '../consumer/auth.ts'), 'utf8');
  const consumerFn = consumer.slice(
    consumer.indexOf('export async function requireConsumerAuth'),
    consumer.indexOf('async function getConsumerUser'),
  );
  assert.ok(consumerFn.indexOf('rejectSharedInventoryCredential') < consumerFn.indexOf('verifyBearerToken'));

  const profile = readFileSync(join(HERE, '../../app/api/consumer/profile/route.ts'), 'utf8');
  const deletion = readFileSync(join(HERE, 'account-deletion.ts'), 'utf8');
  const signout = readFileSync(join(HERE, '../../app/api/consumer/auth/signout/route.ts'), 'utf8');
  assert.match(profile, /requireConsumerAuth\(incoming,\s*\{\s*fresh:\s*true\s*\}\)/);
  assert.match(deletion, /requireConsumerAuth\(incoming,\s*\{\s*fresh:\s*true\s*\}\)/);
  assert.match(deletion, /evictVerifiedToken\(accessToken\)/);
  assert.match(signout, /requireConsumerAuth\(request,\s*\{\s*fresh:\s*true\s*\}\)/);
  assert.match(signout, /evictVerifiedToken\(auth\.token\)/);

  const adminFiles = [
    '../../app/api/admin/analytics/route.ts',
    '../../app/api/admin/deals/[dealId]/route.ts',
    '../../app/api/admin/outcomes/route.ts',
    '../../app/api/admin/outreach/insights/route.ts',
    '../../app/api/admin/outreach/recordings/route.ts',
    '../../app/api/admin/outreach/route.ts',
    '../../app/api/admin/shoppers/[id]/route.ts',
    '../../app/api/admin/shoppers/route.ts',
    '../../app/admin/layout.tsx',
    '../../app/admin/costs/actions.ts',
    '../../app/admin/outreach/actions.ts',
    '../../lib/admin/guard.ts',
  ];
  for (const file of adminFiles) {
    const source = readFileSync(join(HERE, file), 'utf8');
    assert.match(source, /fresh:\s*true/, file);
    assert.equal(source.includes('SUPABASE_JWT_SECRET'), false, file);
  }
});
