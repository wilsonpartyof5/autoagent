import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { NextRequest } from 'next/server';

import { PRIVATE_NO_STORE } from '@/lib/http/private-no-store';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '../..');

const AUTHENTICATED_SOURCES = [
  'app/api/consumer/profile/route.ts',
  'app/api/consumer/auth/refresh/route.ts',
  'app/api/consumer/auth/google/route.ts',
  'app/api/consumer/auth/apple/route.ts',
  'app/api/consumer/auth/signout/route.ts',
  'lib/shopper/account-deletion.ts',
  'lib/shopper/credit-balance-handler.ts',
  'lib/shopper/key-history.ts',
  'lib/shopper/credit-restore.ts',
  'lib/shopper/market-intel-read.ts',
];

test('authenticated shopper and auth routes send Cache-Control private, no-store', async () => {
  assert.equal(PRIVATE_NO_STORE, 'private, no-store');
  for (const relative of AUTHENTICATED_SOURCES) {
    const source = readFileSync(join(ROOT, relative), 'utf8');
    assert.match(source, /privateNoStore/, relative);
  }

  const { GET: getProfile, PATCH: patchProfile, DELETE: deleteProfile } = await import('@/app/api/consumer/profile/route');
  const { POST: refresh } = await import('@/app/api/consumer/auth/refresh/route');
  const { POST: google } = await import('@/app/api/consumer/auth/google/route');
  const { POST: apple } = await import('@/app/api/consumer/auth/apple/route');
  const { POST: signout } = await import('@/app/api/consumer/auth/signout/route');
  const { GET: getCredits } = await import('@/app/api/consumer/credits/route');
  const { GET: getKeyHistory } = await import('@/app/api/consumer/keys/history/route');
  const { POST: restoreCredits } = await import('@/app/api/consumer/credits/restore/route');
  const { GET: getMarketIntel } = await import('@/app/api/consumer/listings/[id]/market-intel/route');

  const responses = await Promise.all([
    getProfile(new NextRequest('https://shop.example/api/consumer/profile')),
    patchProfile(new NextRequest('https://shop.example/api/consumer/profile', { method: 'PATCH' })),
    deleteProfile(new NextRequest('https://shop.example/api/consumer/profile', { method: 'DELETE' })),
    refresh(new NextRequest('https://shop.example/api/consumer/auth/refresh', { method: 'POST' })),
    google(new NextRequest('https://shop.example/api/consumer/auth/google', { method: 'POST' })),
    apple(new NextRequest('https://shop.example/api/consumer/auth/apple', { method: 'POST' })),
    signout(new NextRequest('https://shop.example/api/consumer/auth/signout', { method: 'POST' })),
    getCredits(new NextRequest('https://shop.example/api/consumer/credits')),
    getKeyHistory(new NextRequest('https://shop.example/api/consumer/keys/history')),
    restoreCredits(new NextRequest('https://shop.example/api/consumer/credits/restore', { method: 'POST' })),
    getMarketIntel(
      new NextRequest('https://shop.example/api/consumer/listings/mc-listing-1/market-intel'),
      { params: Promise.resolve({ id: 'mc-listing-1' }) },
    ),
  ]);

  assert.equal(responses.length, AUTHENTICATED_SOURCES.length + 1);
  for (const response of responses) {
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.ok(response.status >= 400);
  }
});
