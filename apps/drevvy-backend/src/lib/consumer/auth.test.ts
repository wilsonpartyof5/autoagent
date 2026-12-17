import assert from 'node:assert/strict';
import test from 'node:test';

import { VerifiedTokenCache } from '@/lib/auth/verified-token-cache';

import { ConsumerAuthError, optionalVerifiedShopper, publicConsumerSession, rejectSharedInventoryCredential } from './auth';

test('the shared inventory key is rejected as a consumer credential', () => {
  const fromBearer = rejectSharedInventoryCredential('Bearer search-key', null, 'search-key');
  assert.equal(fromBearer?.code, 'shared_key_rejected');

  const fromHeader = rejectSharedInventoryCredential(null, 'search-key', 'search-key');
  assert.equal(fromHeader?.code, 'shared_key_rejected');

  const session = rejectSharedInventoryCredential('Bearer user-jwt', null, 'search-key');
  assert.equal(session, null);
});

test('a public session never includes contact fields', () => {
  const session = publicConsumerSession({
    accessToken: 'access',
    refreshToken: 'refresh',
    expiresAt: 100,
    userId: 'user-1',
  });
  assert.deepEqual(Object.keys(session).sort(), ['accessToken', 'consumerUserId', 'expiresAt', 'refreshToken']);
  assert.equal(JSON.stringify(session).includes('email'), false);
});

test('optional shopper verification does not bypass on a missing or bad token', async () => {
  const cache = new VerifiedTokenCache();
  const seen: string[] = [];
  const options = {
    cache,
    inventoryApiKey: 'search-key',
    getUser: async (token: string) => {
      seen.push(token);
      if (token === 'good') return { user: { id: 'user-1' }, error: null };
      if (token === 'boom') throw new Error('auth down');
      return { user: null, error: { message: 'expired', status: 401 } };
    },
  };

  assert.equal(await optionalVerifiedShopper(new Request('https://api.drevvy.com/search'), options), null);
  assert.deepEqual(seen, []);

  const malformed = await optionalVerifiedShopper(new Request('https://api.drevvy.com/search', {
    headers: { authorization: 'Token abc' },
  }), options);
  assert.equal(malformed, null);
  assert.deepEqual(seen, []);

  const expired = await optionalVerifiedShopper(new Request('https://api.drevvy.com/search', {
    headers: { authorization: 'Bearer expired-token' },
  }), options);
  assert.equal(expired, null);
  assert.deepEqual(seen, ['expired-token']);

  const shared = await optionalVerifiedShopper(new Request('https://api.drevvy.com/search', {
    headers: { authorization: 'Bearer search-key' },
  }), options);
  assert.equal(shared, null);
  assert.deepEqual(seen, ['expired-token']);

  const down = await optionalVerifiedShopper(new Request('https://api.drevvy.com/search', {
    headers: { authorization: 'Bearer boom' },
  }), options);
  assert.equal(down, null);
  assert.deepEqual(seen, ['expired-token', 'boom']);

  const good = await optionalVerifiedShopper(new Request('https://api.drevvy.com/search', {
    headers: { authorization: 'Bearer good' },
  }), options);
  assert.deepEqual(good, { userId: 'user-1' });
});

test('an incomplete provider session is refused', () => {
  assert.throws(
    () => publicConsumerSession({ accessToken: 'access', userId: 'user-1' }),
    (error: unknown) => error instanceof ConsumerAuthError && error.code === 'session_missing',
  );
});
