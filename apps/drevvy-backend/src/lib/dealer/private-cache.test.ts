import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { NextRequest, NextResponse } from 'next/server';

import { PRIVATE_NO_STORE, privateNoStore } from '@/lib/http/private-no-store';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '../..');

const AUTHENTICATED_ROUTES = [
  'app/api/dealer/v1/inbox/route.ts',
  'app/api/dealer/v1/leads/[leadId]/route.ts',
  'app/api/consumer/deals/route.ts',
  'app/api/consumer/deals/[id]/messages/route.ts',
  'app/api/consumer/keys/conversation/route.ts',
  'app/api/consumer/keys/market-save/route.ts',
  'app/api/consumer/saved-cars/route.ts',
  'app/api/consumer/saved-cars/[listingId]/route.ts',
  'app/api/consumer/listings/network/route.ts',
  'app/api/consumer/ask/route.ts',
];

test('privateNoStore sets Cache-Control private, no-store', () => {
  const response = privateNoStore(NextResponse.json({ ok: true }));
  assert.equal(PRIVATE_NO_STORE, 'private, no-store');
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
});

test('authenticated dealer and shopper routes send private, no-store', async () => {
  const desk = readFileSync(join(HERE, 'desk-api.ts'), 'utf8');
  assert.match(desk, /privateNoStore/);
  assert.match(desk, /DealerDeskQueryError/);
  assert.match(desk, /status: 503/);

  for (const relative of AUTHENTICATED_ROUTES) {
    const source = readFileSync(join(ROOT, relative), 'utf8');
    assert.match(source, /privateNoStore/, relative);
  }

  const ask = readFileSync(join(ROOT, 'app/api/consumer/ask/route.ts'), 'utf8');
  const discover = readFileSync(join(ROOT, 'app/api/public/discover/search/route.ts'), 'utf8');
  assert.match(ask, /export const maxDuration = 30;/);
  assert.match(discover, /export const maxDuration = 30;/);

  const inboxDesk = readFileSync(join(ROOT, 'components/dealer/inbox-desk.tsx'), 'utf8');
  assert.match(inboxDesk, /\/api\/dealer\/v1\/leads\/\$\{encodeURIComponent\(id\)\}/);
  assert.match(inboxDesk, /cache: 'no-store'/);

  const { POST: postDeal } = await import('@/app/api/consumer/deals/route');
  const { GET: getMessages, POST: postMessages } = await import('@/app/api/consumer/deals/[id]/messages/route');
  const { POST: postConversationKey } = await import('@/app/api/consumer/keys/conversation/route');
  const { POST: postMarketSave } = await import('@/app/api/consumer/keys/market-save/route');
  const { GET: listSaved, POST: saveCar } = await import('@/app/api/consumer/saved-cars/route');
  const { DELETE: deleteSaved } = await import('@/app/api/consumer/saved-cars/[listingId]/route');
  const { POST: postNetwork } = await import('@/app/api/consumer/listings/network/route');
  const { POST: postAsk } = await import('@/app/api/consumer/ask/route');
  const { GET: getInbox } = await import('@/app/api/dealer/v1/inbox/route');
  const { GET: getLead } = await import('@/app/api/dealer/v1/leads/[leadId]/route');

  const anonymous = new Request('https://shop.example/api/consumer/deals', { method: 'POST' });
  const responses = await Promise.all([
    postDeal(anonymous as never),
    getMessages(
      new Request('https://shop.example/api/consumer/deals/deal-1/messages') as never,
      { params: Promise.resolve({ id: 'deal-1' }) },
    ),
    postMessages(
      new Request('https://shop.example/api/consumer/deals/deal-1/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ body: 'hello' }),
      }) as never,
      { params: Promise.resolve({ id: 'deal-1' }) },
    ),
    postConversationKey(new Request('https://shop.example/api/consumer/keys/conversation', { method: 'POST' }) as never),
    postMarketSave(new Request('https://shop.example/api/consumer/keys/market-save', { method: 'POST' }) as never),
    listSaved(new Request('https://shop.example/api/consumer/saved-cars') as never),
    saveCar(new Request('https://shop.example/api/consumer/saved-cars', { method: 'POST' }) as never),
    deleteSaved(
      new Request('https://shop.example/api/consumer/saved-cars/mc-1', { method: 'DELETE' }) as never,
      { params: Promise.resolve({ listingId: 'mc-1' }) },
    ),
    postNetwork(new Request('https://shop.example/api/consumer/listings/network', { method: 'POST' }) as never),
    postAsk(new NextRequest('https://shop.example/api/consumer/ask', { method: 'POST' })),
    getInbox(new Request('https://shop.example/api/dealer/v1/inbox')),
    getLead(
      new Request('https://shop.example/api/dealer/v1/leads/conv_tucson'),
      { params: Promise.resolve({ leadId: 'conv_tucson' }) },
    ),
  ]);
  for (const response of responses) {
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
  }
});
