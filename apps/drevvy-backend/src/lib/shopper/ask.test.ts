import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import type OpenAI from 'openai';

import { ConsumerAuthError } from '@/lib/consumer/auth';
import { listingCarLimitWindows } from '@/lib/marketcheck/listing-car-limit';
import type { LiveSearchFilters, LiveVehicle } from '@/lib/marketcheck/mcp-adapter';
import { DiscoverApiError } from '@/lib/public-discover/errors';
import { MemoryRateLimitStore } from '@/lib/public-discover/rate-limit';
import { publicListingsContainForbiddenKey } from '@/lib/public-discover/allowlist';
import { parseDiscoverSearchBody } from '@/lib/public-discover/schema';
import { deterministicParse, parseAskQuery } from '@/lib/query/deterministic-parse';
import { geocodeLocation, scrubShopperMessage, toMapboxPlace } from '@/lib/query/parse-inventory-query';
import { canonicalResolveLogRecord, upstreamErrorLog } from '@/lib/query/resolve-canonical-filters';
import { classifyProviderFailure } from '@/lib/query/shopper-openai';
import type { CanonicalFilters } from '@/lib/query/resolve-canonical-filters';

import {
  ASK_CONVERSATION_INFO,
  ASK_GLOBAL_PER_DAY,
  ASK_GLOBAL_PER_MINUTE,
  ASK_USER_PER_MINUTE,
  AskError,
  askLimitWindows,
  allowAskFilterFields,
  enforceAskLimit,
  handleConsumerAsk,
  issueAskConversationId,
  roundAskCoordinate,
  shopperHasDealerMembership,
  type AskHandlerDeps,
} from './ask';
import { askChatLimitWindows } from './ask-chat-rate-limit';
import { dealPhotoLimitWindows } from './deal-photos';
import { dealPostLimitWindows, otdPostLimitWindows } from './off-network-lookup-limit';
import { savedCarListLimitWindows, savedCarSaveLimitWindows } from './saved-car-rate-limit';
import { shopperMessageLimitWindows, shopperReadLimitWindow } from './thread-rate-limit';
import {
  ASK_OPENAI_BASE_URL,
  ASK_PARSE_MAX_TOKENS,
  askNativeModel,
  callAskModel,
  type AskModelContext,
  type AskModelResult,
} from './ask-model';

const HERE = dirname(fileURLToPath(import.meta.url));
const USER = '11111111-2222-4333-8444-555555555555';
const OTHER = '99999999-8888-4777-8666-555555555555';
const FORT_MILL = '150s under $45k in fort mill South Carolina';
const GENERATED = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const SIGNING = 'test-signing-secret-value';
const PEPPER = 'test-ip-pepper';

function vehicle(): LiveVehicle {
  return {
    id: 'listing-f150',
    vin: '1FTEW1EP5MFA00001',
    year: 2022,
    make: 'Ford',
    model: 'F-150',
    trim: 'XLT',
    condition: 'used',
    price: 42995,
    miles: 21000,
    bodyType: 'Pickup',
    primaryPhotoUrl: 'https://cdn.example.com/f150.jpg',
    photoUrls: ['https://cdn.example.com/f150.jpg'],
    location: {
      latitude: 35.01,
      longitude: -80.95,
      dealerName: 'Secret Motors',
      dealerCity: 'Fort Mill',
      dealerState: 'SC',
      dealerPhone: '803-555-0199',
      email: 'sales@secret.test',
    } as LiveVehicle['location'],
  };
}

function askRequest(
  body: unknown,
  authorization = 'Bearer shopper-jwt',
  ip = '203.0.113.10',
  forwardedFor = ip,
): Request {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-vercel-forwarded-for': ip,
    'x-forwarded-for': forwardedFor,
  };
  if (authorization) headers.authorization = authorization;
  return new Request('https://api.drevvy.com/api/consumer/ask', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

function testEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    SUPABASE_JWT_SECRET: SIGNING,
    DREVVY_IP_HASH_PEPPER: PEPPER,
    ...extra,
  };
}

function harness(overrides: AskHandlerDeps = {}) {
  const calls: LiveSearchFilters[] = [];
  const points: Array<{ latitude: number; longitude: number }> = [];
  const lines: string[] = [];
  const deps: AskHandlerDeps = {
    requireAuth: async () => ({ userId: USER }),
    dealerLookup: async () => false,
    store: new MemoryRateLimitStore(),
    env: testEnv(),
    nowMs: 1_700_000_000_000,
    uuid: () => GENERATED,
    geocode: async (text: string) => ({ raw: text, lat: 35.0076, lng: -80.945, source: 'geocode' }),
    resolveCanonical: async (filters: CanonicalFilters) => ({ canonicalFilters: filters }),
    search: async (params) => {
      calls.push(params.filters ?? {});
      points.push({ latitude: params.latitude, longitude: params.longitude });
      return { vehicles: [vehicle()], numFound: 3 };
    },
    log: (line) => { lines.push(line); },
    origin: 'https://api.drevvy.com',
    ...overrides,
  };
  return { calls, points, lines, deps };
}

async function errorBody(response: Response) {
  const body = await response.json() as {
    success?: boolean;
    error?: { code?: string; message?: string };
  };
  return body;
}

function assertConsumerError(body: Awaited<ReturnType<typeof errorBody>>, code: string) {
  assert.deepEqual(Object.keys(body).sort(), ['error', 'success']);
  assert.equal(body.success, false);
  assert.ok(body.error);
  assert.deepEqual(Object.keys(body.error).sort(), ['code', 'message']);
  assert.equal(body.error.code, code);
  assert.equal(typeof body.error.message, 'string');
  assert.ok((body.error.message ?? '').length > 0);
  const serialized = JSON.stringify(body);
  assert.equal(serialized.includes('stack'), false);
  assert.equal(serialized.includes('Bearer'), false);
}

test('colloquial trucks, prices, and places parse without a model', () => {
  const fortMill = deterministicParse(FORT_MILL);
  assert.equal(fortMill.filters.make, 'Ford');
  assert.equal(fortMill.filters.model, 'F-150');
  assert.equal(fortMill.filters.maxPrice, 45000);
  assert.equal(fortMill.filters.locationText, 'Fort Mill, SC');

  assert.equal(deterministicParse('f150s').filters.model, 'F-150');
  assert.equal(deterministicParse('f-150s').filters.model, 'F-150');
  assert.equal(deterministicParse('250s').filters.model, 'F-250');
  assert.equal(deterministicParse('f250s').filters.model, 'F-250');
  assert.equal(deterministicParse('350s').filters.model, 'F-350');
  assert.equal(deterministicParse('f350s').filters.make, 'Ford');

  const silverado = deterministicParse('silverados under 45k');
  assert.equal(silverado.filters.make, 'Chevrolet');
  assert.equal(silverado.filters.model, 'Silverado');
  assert.equal(silverado.filters.maxPrice, 45000);

  const ram = deterministicParse('rams near 29708');
  assert.equal(ram.filters.make, 'RAM');
  assert.equal(ram.filters.model, '1500');
  assert.equal(ram.filters.locationText, '29708');

  const tundra = deterministicParse('tundras under 45,000');
  assert.equal(tundra.filters.make, 'Toyota');
  assert.equal(tundra.filters.model, 'Tundra');
  assert.equal(tundra.filters.maxPrice, 45000);

  assert.equal(deterministicParse('under $45k').filters.maxPrice, 45000);
  assert.equal(deterministicParse('a truck for 45k').filters.maxPrice, 45000);
  assert.equal(deterministicParse('in charlotte north carolina').filters.locationText, 'Charlotte, NC');
});

test('a missing model credential and a failed model call keep the pre-parse', async () => {
  const missing = await parseAskQuery(FORT_MILL, { env: {} });
  assert.equal(missing?.filters.make, 'Ford');
  assert.equal(missing?.filters.model, 'F-150');
  assert.equal(missing?.filters.maxPrice, 45000);

  let called = false;
  const failed = await parseAskQuery(FORT_MILL, {
    env: { AI_GATEWAY_API_KEY: 'gw-test' },
    parseWithModel: async () => {
      called = true;
      throw new Error('model down jane@example.com');
    },
  });
  assert.equal(called, true);
  assert.equal(failed?.filters.model, 'F-150');
  assert.equal(failed?.filters.locationText, 'Fort Mill, SC');

  const overridden = await parseAskQuery('150s under $45k', {
    env: { AI_GATEWAY_API_KEY: 'gw-test' },
    parseWithModel: async () => ({
      filters: { model: '150s', maxPrice: 1 },
      explicitFields: ['model', 'maxPrice'],
      confidence: 0.4,
    }),
  });
  assert.equal(overridden?.filters.make, 'Ford');
  assert.equal(overridden?.filters.model, 'F-150');
  assert.equal(overridden?.filters.maxPrice, 1);
});

test('discover rejects a dollar sign in a name and Ask sends parsed filters', async () => {
  assert.throws(
    () => parseDiscoverSearchBody({
      latitude: 35.0076,
      longitude: -80.945,
      filters: { make: '$45k' },
    }),
    (error: unknown) => error instanceof DiscoverApiError && error.code === 'INVALID_FILTERS',
  );

  const { calls, deps } = harness();
  const response = await handleConsumerAsk(askRequest({ message: FORT_MILL }), deps);
  assert.equal(response.status, 200);
  const body = await response.json() as {
    filters: { make: string; model: string; maxPrice: number; location: string };
    listings: Array<Record<string, unknown>>;
    total: number;
    reply: string;
    conversationId: string;
  };
  assert.equal(body.filters.make, 'Ford');
  assert.equal(body.filters.model, 'F-150');
  assert.equal(body.filters.maxPrice, 45000);
  assert.equal(body.filters.location, 'Fort Mill, SC');
  assert.equal(JSON.stringify(body.filters).includes('$'), false);
  assert.equal(JSON.stringify(calls[0]).includes(FORT_MILL), false);
  assert.equal(calls[0]?.make, 'Ford');
  assert.equal(calls[0]?.model, 'F-150');
  assert.equal(calls[0]?.maxPrice, 45000);
  assert.equal(body.total, 3);
  assert.equal(body.conversationId, issueAskConversationId(USER, SIGNING, () => GENERATED));
  const listing = JSON.stringify(body.listings);
  assert.equal(listing.includes('Secret Motors'), false);
  assert.equal(listing.includes('803-555-0199'), false);
  assert.equal(listing.includes('sales@secret.test'), false);
  assert.equal(listing.includes('dealerName'), false);
  assert.equal(listing.includes('dealer_name'), false);
  assert.equal(publicListingsContainForbiddenKey(body.listings), false);
  assert.equal(typeof body.listings[0]?.dist, 'number');
  assert.equal(body.reply.includes('803-555-0199'), false);
  assert.equal(body.reply.includes('sales@secret.test'), false);
});

test('ask errors use the consumer error object', async () => {
  const missing = await handleConsumerAsk(new Request('https://api.drevvy.com/api/consumer/ask', { method: 'POST' }));
  assert.equal(missing.status, 401);
  assertConsumerError(await errorBody(missing), 'unauthorized');

  const dealer = harness({ dealerLookup: async () => true });
  const rejected = await handleConsumerAsk(askRequest({ message: FORT_MILL }), dealer.deps);
  assert.equal(rejected.status, 403);
  assertConsumerError(await errorBody(rejected), 'dealer_account');
  assert.equal(dealer.calls.length, 0);

  const shared = harness({
    requireAuth: async () => {
      throw new ConsumerAuthError('The inventory search key is not a consumer sign-in.', 401, 'shared_key_rejected');
    },
  });
  const sharedResponse = await handleConsumerAsk(askRequest({ message: FORT_MILL }, 'Bearer shared-key'), shared.deps);
  assert.equal(sharedResponse.status, 401);
  assertConsumerError(await errorBody(sharedResponse), 'unauthorized');

  const invalid = harness();
  const bad = await handleConsumerAsk(askRequest({ message: '' }), invalid.deps);
  assert.equal(bad.status, 400);
  assertConsumerError(await errorBody(bad), 'invalid_request');

  const long = harness();
  const tooLong = await handleConsumerAsk(askRequest({ message: 'a'.repeat(501) }), long.deps);
  assert.equal(tooLong.status, 400);
  assertConsumerError(await errorBody(tooLong), 'invalid_request');

  const coords = harness();
  const half = await handleConsumerAsk(askRequest({ message: 'trucks', lat: 35.1 }), coords.deps);
  assert.equal(half.status, 400);
  assertConsumerError(await errorBody(half), 'invalid_request');

  const zip = harness();
  const badZip = await handleConsumerAsk(askRequest({ message: 'trucks', zip: 'abc' }), zip.deps);
  assert.equal(badZip.status, 400);
  assertConsumerError(await errorBody(badZip), 'invalid_request');

  const thread = harness();
  const badThread = await handleConsumerAsk(askRequest({ message: FORT_MILL, conversationId: 12 }), thread.deps);
  assert.equal(badThread.status, 400);
  assertConsumerError(await errorBody(badThread), 'invalid_request');

  const unavailable = harness({
    parse: async () => null,
  });
  const hello = await handleConsumerAsk(askRequest({ message: 'hello there' }), unavailable.deps);
  assert.equal(hello.status, 503);
  assertConsumerError(await errorBody(hello), 'ask_unavailable');
  assert.equal(unavailable.calls.length, 0);
});

test('a conversation id is signed for this shopper and is not stored', async () => {
  const expected = issueAskConversationId(USER, SIGNING, () => GENERATED);
  const generated = harness();
  const first = await handleConsumerAsk(askRequest({ message: FORT_MILL }), generated.deps);
  const firstBody = await first.json() as { conversationId: string };
  assert.equal(first.status, 200);
  assert.equal(firstBody.conversationId, expected);
  assert.equal(firstBody.conversationId.startsWith(`${GENERATED}.`), true);
  assert.equal(firstBody.conversationId.includes(USER), false);

  const echoed = harness();
  const second = await handleConsumerAsk(
    askRequest({ message: FORT_MILL, conversationId: firstBody.conversationId }),
    echoed.deps,
  );
  const secondBody = await second.json() as { conversationId: string };
  assert.equal(secondBody.conversationId, firstBody.conversationId);

  const malformed = harness();
  const replaced = await handleConsumerAsk(
    askRequest({ message: FORT_MILL, conversationId: 'not-a-uuid' }),
    malformed.deps,
  );
  const replacedBody = await replaced.json() as { conversationId: string };
  assert.equal(replaced.status, 200);
  assert.equal(replacedBody.conversationId, expected);

  const stolen = issueAskConversationId(OTHER, SIGNING, () => GENERATED);
  const mismatch = harness();
  const forbidden = await handleConsumerAsk(
    askRequest({ message: FORT_MILL, conversationId: stolen }),
    mismatch.deps,
  );
  assert.equal(forbidden.status, 403);
  assertConsumerError(await errorBody(forbidden), 'conversation_forbidden');
  assert.equal(mismatch.calls.length, 0);

  const unsigned = harness({ env: testEnv({ SUPABASE_JWT_SECRET: '', CRON_SECRET: '' }) });
  const down = await handleConsumerAsk(askRequest({ message: FORT_MILL }), unsigned.deps);
  assert.equal(down.status, 503);
  assertConsumerError(await errorBody(down), 'ask_unavailable');

  const source = readFileSync(join(HERE, 'ask.ts'), 'utf8');
  const route = readFileSync(join(HERE, '../../app/api/consumer/ask/route.ts'), 'utf8');
  const rawMac = createHmac('sha256', SIGNING).update(`${USER}.${GENERATED}`).digest('hex');
  const issued = issueAskConversationId(USER, SIGNING, () => GENERATED);
  assert.notEqual(issued.split('.')[1], rawMac);
  const rawKey = harness();
  const rawRejected = await handleConsumerAsk(
    askRequest({ message: FORT_MILL, conversationId: `${GENERATED}.${rawMac}` }),
    rawKey.deps,
  );
  assert.equal(rawRejected.status, 403);
  assertConsumerError(await errorBody(rawRejected), 'conversation_forbidden');

  assert.match(source, /createHmac\('sha256'/);
  assert.match(source, /hkdfSync\('sha256'/);
  assert.match(source, /SUPABASE_JWT_SECRET/);
  assert.match(source, /CRON_SECRET/);
  assert.equal(source.includes(ASK_CONVERSATION_INFO), true);
  assert.match(route, /not written to the database/);
  assert.equal(source.includes('.insert('), false);
  assert.equal(source.includes('.upsert('), false);
  assert.equal(source.includes('.delete('), false);
  assert.equal(route.includes('.insert('), false);
});

test('authenticated ask is not blocked by the old hourly or daily caps', async () => {
  const windows = askLimitWindows(USER, '203.0.113.10', testEnv());
  assert.deepEqual(
    windows.map((window) => [window.bucket.replace(/[0-9a-f]{64}/, '*'), window.limit]),
    [
      ['ask:u:*:m', ASK_USER_PER_MINUTE],
      ['ask:global:m', ASK_GLOBAL_PER_MINUTE],
      ['ask:global:d', ASK_GLOBAL_PER_DAY],
    ],
  );
  assert.equal(windows.some((window) => window.bucket.endsWith(':h') || window.bucket.startsWith('ask:ip:')), false);
  assert.equal(windows.some((window) => window.bucket.startsWith('ask:u:') && window.bucket.endsWith(':d')), false);
  for (const window of windows) {
    assert.equal(window.bucket.length >= 8 && window.bucket.length <= 180, true, window.bucket);
  }
  const limiter = readFileSync(join(HERE, 'ask.ts'), 'utf8');
  assert.match(limiter, /window\.bucket\.length < 8/);
  assert.equal(limiter.includes("'ask:g:m'"), false);
  assert.equal(limiter.includes("'ask:g:d'"), false);

  const store = new MemoryRateLimitStore();
  const start = 1_700_000_060_000;
  // One request a minute for 101 minutes is over the old 100/day cap and
  // never spends the 30/minute burst or the 300/minute global breaker.
  for (let i = 0; i < 101; i += 1) {
    await enforceAskLimit({
      userId: USER,
      ip: '203.0.113.10',
      nowMs: start + i * 60_000,
      store,
      env: testEnv(),
    });
  }

  const { deps } = harness({ store: new MemoryRateLimitStore() });
  // 21 in one minute is over the old 20/hour cap and under the minute burst.
  for (let i = 0; i < 21; i += 1) {
    const response = await handleConsumerAsk(askRequest({ message: FORT_MILL }), deps);
    assert.equal(response.status, 200);
  }
});

test('ask per-user minute burst trips at 31 and skips paid work', async () => {
  const nowMs = 1_700_000_060_000;
  const env = testEnv();
  const inner = new MemoryRateLimitStore();
  const hits: string[] = [];
  const store = {
    async hit(bucket: string, windowStartMs: number, windowMs: number, limit: number, atMs: number) {
      hits.push(bucket);
      return inner.hit(bucket, windowStartMs, windowMs, limit, atMs);
    },
  };
  for (let i = 0; i < ASK_USER_PER_MINUTE; i += 1) {
    await enforceAskLimit({ userId: USER, ip: '203.0.113.10', nowMs, store, env });
  }
  await assert.rejects(
    () => enforceAskLimit({ userId: USER, ip: '203.0.113.10', nowMs, store, env }),
    (error: unknown) => {
      assert.ok(error instanceof AskError);
      assert.equal(error.status, 429);
      assert.equal(error.code, 'rate_limited');
      assert.equal(error.message, 'Slow down a little. Try again in a minute.');
      assert.equal(error.retryAfter, 40);
      return true;
    },
  );
  assert.equal(hits.filter((bucket) => bucket.startsWith('ask:u:')).length, ASK_USER_PER_MINUTE + 1);
  assert.equal(hits.filter((bucket) => bucket === 'ask:global:m').length, ASK_USER_PER_MINUTE);
  assert.equal(hits.filter((bucket) => bucket === 'ask:global:d').length, ASK_USER_PER_MINUTE);

  let searches = 0;
  const { deps } = harness({
    store: new MemoryRateLimitStore(),
    nowMs,
    search: async () => {
      searches += 1;
      return { vehicles: [vehicle()], numFound: 1 };
    },
  });
  for (let i = 0; i < ASK_USER_PER_MINUTE; i += 1) {
    const response = await handleConsumerAsk(askRequest({ message: FORT_MILL }), deps);
    assert.equal(response.status, 200);
  }
  const blocked = await handleConsumerAsk(askRequest({ message: FORT_MILL }), deps);
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get('Retry-After'), '40');
  assertConsumerError(await errorBody(blocked), 'rate_limited');
  assert.equal(searches, ASK_USER_PER_MINUTE);
});

test('ask global breaker counts authenticated traffic', async () => {
  const nowMs = 1_700_000_060_000;
  const env = testEnv();
  const hits: string[] = [];
  const counting = {
    async hit(bucket: string, windowStartMs: number, windowMs: number, limit: number) {
      hits.push(bucket);
      return {
        allowed: true,
        count: 1,
        limit,
        remaining: Math.max(0, limit - 1),
        resetAtMs: windowStartMs + windowMs,
      };
    },
  };
  await enforceAskLimit({ userId: USER, ip: '203.0.113.10', nowMs, store: counting, env });
  assert.deepEqual(hits.filter((bucket) => bucket.startsWith('ask:global:')), ['ask:global:m', 'ask:global:d']);
  assert.equal(hits.some((bucket) => bucket.startsWith('ask:u:') && bucket.endsWith(':m')), true);

  const store = new MemoryRateLimitStore();
  for (let i = 0; i < ASK_GLOBAL_PER_MINUTE; i += 1) {
    const userId = `aaaaaaaa-bbbb-4ccc-8ddd-${String(i).padStart(12, '0')}`;
    await enforceAskLimit({ userId, ip: '203.0.113.10', nowMs, store, env });
  }
  const globalHits: string[] = [];
  const wrapped = {
    async hit(bucket: string, windowStartMs: number, windowMs: number, limit: number, atMs: number) {
      globalHits.push(bucket);
      return store.hit(bucket, windowStartMs, windowMs, limit, atMs);
    },
  };
  await assert.rejects(
    () => enforceAskLimit({
      userId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      ip: '198.51.100.9',
      nowMs,
      store: wrapped,
      env,
    }),
    (error: unknown) => {
      assert.ok(error instanceof AskError);
      assert.equal(error.status, 429);
      assert.equal(error.code, 'rate_limited');
      assert.equal(typeof error.retryAfter, 'number');
      assert.ok((error.retryAfter ?? 0) >= 1);
      return true;
    },
  );
  assert.deepEqual(globalHits, [
    globalHits[0],
    'ask:global:m',
  ]);
  assert.match(globalHits[0] ?? '', /^ask:u:[0-9a-f]{64}:m$/);
  assert.equal(globalHits.includes('ask:global:d'), false);

  const dayStore = {
    async hit(bucket: string, windowStartMs: number, windowMs: number, limit: number) {
      const blocked = bucket === 'ask:global:d';
      return {
        allowed: !blocked,
        count: blocked ? limit + 1 : 1,
        limit,
        remaining: blocked ? 0 : Math.max(0, limit - 1),
        resetAtMs: windowStartMs + windowMs,
      };
    },
  };
  const { deps } = harness({ store: dayStore, nowMs });
  const blocked = await handleConsumerAsk(askRequest({ message: FORT_MILL }), deps);
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get('Retry-After')) >= 1);
  assertConsumerError(await errorBody(blocked), 'rate_limited');
});

test('durable buckets touched by signed-in limits are 8 to 180 characters', () => {
  const buckets = [
    ...askLimitWindows(USER, '0.0.0.0', testEnv()).map((window) => window.bucket),
    ...askChatLimitWindows(USER, 'read').map((window) => window.bucket),
    ...askChatLimitWindows(USER, 'write').map((window) => window.bucket),
    ...askChatLimitWindows(USER, 'delete').map((window) => window.bucket),
    ...savedCarListLimitWindows(USER).map((window) => window.bucket),
    ...savedCarSaveLimitWindows(USER).map((window) => window.bucket),
    ...shopperMessageLimitWindows(USER, 'listing-1').map((window) => window.bucket),
    shopperReadLimitWindow(USER, 'messages').bucket,
    shopperReadLimitWindow(USER, 'chips').bucket,
    ...dealPostLimitWindows(USER).map((window) => window.bucket),
    ...otdPostLimitWindows(USER).map((window) => window.bucket),
    ...listingCarLimitWindows('0.0.0.0').map((window) => window.bucket),
    ...dealPhotoLimitWindows(USER).map((window) => window.bucket),
    'disc:search:g:m',
    'disc:search:g:d',
    'disc:detail:g:m',
    'disc:detail:g:d',
    'disc:search:ip:0.0.0.0:m',
    'disc:search:ip:0.0.0.0:d',
    'disc:detail:ip:0.0.0.0:m',
    'disc:detail:ip:0.0.0.0:d',
    'photo:ip:0.0.0.0:m',
    'photo:ip:0.0.0.0:d',
  ];
  for (const bucket of buckets) {
    assert.equal(bucket.length >= 8 && bucket.length <= 180, true, bucket);
  }
  assert.equal(buckets.includes('ask:global:m'), true);
  assert.equal(buckets.includes('ask:global:d'), true);
  assert.equal(buckets.includes('ask:g:m'), false);
  assert.equal(buckets.includes('ask:g:d'), false);
});

test('ask limiter fails closed in production and preview when the counter is down', async () => {
  const store = {
    async hit() {
      throw new Error('connect ECONNREFUSED');
    },
  };
  for (const vercel of ['production', 'preview'] as const) {
    await assert.rejects(
      () => enforceAskLimit({
        userId: USER,
        ip: '203.0.113.10',
        nowMs: 1_700_000_060_000,
        store,
        env: testEnv({ NODE_ENV: 'production', VERCEL_ENV: vercel }),
      }),
      (error: unknown) => error instanceof AskError && error.status === 503 && error.code === 'ask_unavailable',
    );
  }
});

test('ask logs a user hash, status, and latency only', async () => {
  const { lines, deps } = harness();
  const message = `${FORT_MILL} from Dana Blake jane@example.com`;
  const leaked: string[] = [];
  const originals = { log: console.log, error: console.error, warn: console.warn };
  console.log = (...args: unknown[]) => { leaked.push(args.map(String).join(' ')); };
  console.error = (...args: unknown[]) => { leaked.push(args.map(String).join(' ')); };
  console.warn = (...args: unknown[]) => { leaked.push(args.map(String).join(' ')); };
  let response: Response;
  try {
    response = await handleConsumerAsk(
      askRequest({ message, lat: 41.40338, lng: -81.90944, zip: '44114' }, 'Bearer eyJhbGciOi-secret-jwt'),
      deps,
    );
  } finally {
    console.log = originals.log;
    console.error = originals.error;
    console.warn = originals.warn;
  }
  assert.equal(response.status, 200);
  const line = lines.find((entry) => {
    try { return (JSON.parse(entry) as { event?: string }).event === 'consumer_ask'; }
    catch { return false; }
  }) ?? '';
  const applied = lines.find((entry) => entry.includes('"ask_filters_applied"')) ?? '';
  assert.equal(line.length > 0, true);
  assert.equal(applied.includes('latitude'), false);
  assert.equal(applied.includes('longitude'), false);
  const logged = lines.join('\n');
  assert.equal(logged.includes(message), false);
  assert.equal(logged.includes('Dana'), false);
  assert.equal(logged.includes('jane@example.com'), false);
  assert.equal(logged.includes('41.40338'), false);
  assert.equal(logged.includes('-81.90944'), false);
  assert.equal(logged.includes('44114'), false);
  assert.equal(line.includes('Dana'), false);
  assert.equal(line.includes('jane@example.com'), false);
  assert.equal(line.includes('eyJhbGciOi-secret-jwt'), false);
  assert.equal(line.includes('Bearer'), false);
  assert.equal(line.includes(USER), false);
  assert.equal(line.includes('Secret Motors'), false);
  assert.equal(line.includes('41.40338'), false);
  assert.equal(line.includes('-81.90944'), false);
  assert.equal(line.includes('44114'), false);
  const consoleText = leaked.join('\n');
  assert.equal(consoleText.includes(message), false);
  assert.equal(consoleText.includes('41.40338'), false);
  assert.equal(consoleText.includes('-81.90944'), false);
  assert.equal(consoleText.includes('44114'), false);
  assert.equal(consoleText.includes('jane@example.com'), false);
  const parsed = JSON.parse(line) as {
    event: string;
    user: string;
    status: number;
    latencyMs: number;
    provider: string;
  };
  assert.deepEqual(Object.keys(parsed).sort(), ['event', 'latencyMs', 'listings', 'marketcheck', 'provider', 'status', 'user']);
  assert.equal((parsed as { marketcheck?: string }).marketcheck, 'search_active_cars');
  assert.equal((parsed as { listings?: number }).listings, 1);
  assert.equal(parsed.event, 'consumer_ask');
  assert.equal(parsed.provider, 'parser');
  assert.equal(parsed.status, 200);
  assert.equal(typeof parsed.latencyMs, 'number');
  assert.match(parsed.user, /^[0-9a-f]{12}$/);
});

test('a dealer membership is the same user_dealerships check, and ask spends no keys', async () => {
  assert.equal(await shopperHasDealerMembership(USER, async () => true), true);
  assert.equal(await shopperHasDealerMembership(USER, async () => false), false);

  const source = readFileSync(join(HERE, 'ask.ts'), 'utf8');
  const route = readFileSync(join(HERE, '../../app/api/consumer/ask/route.ts'), 'utf8');
  const search = readFileSync(join(HERE, '../query/inventory-search.ts'), 'utf8');
  for (const text of [source, route, search]) {
    assert.equal(text.includes('spendMarketSaveKey'), false);
    assert.equal(text.includes('consume_credit'), false);
    assert.equal(text.includes('getMarketCheckPrice'), false);
    assert.equal(text.includes('market-intel'), false);
  }
  assert.match(source, /user_dealerships/);
  assert.match(source, /requireConsumerAuth/);
  assert.match(source, /callAskModel|askModel/);
  const askModelSource = readFileSync(join(HERE, 'ask-model.ts'), 'utf8');
  assert.match(askModelSource, /OPENAI_API_KEY/);
  assert.match(askModelSource, /gpt-6-astra|shopperOpenAIModel/);
  assert.equal(askModelSource.includes('SHOPPING_MODEL'), false);
  const model = readFileSync(join(HERE, '../query/shopper-openai.ts'), 'utf8');
  assert.match(model, /https:\/\/api\.openai\.com\/v1/);
  assert.match(model, /max_output_tokens/);
  assert.equal(search.includes('getMarketCheckPrice'), false);
  assert.match(search, /searchActiveCarsMcp/);
});

test('authenticated ask does not count the old per-IP hourly bucket', async () => {
  const ip = '203.0.113.50';
  const windows = askLimitWindows(USER, ip, testEnv());
  assert.equal(windows.some((window) => window.bucket.startsWith('ask:ip:') || window.bucket.endsWith(':h')), false);
  const hits: string[] = [];
  const store = {
    async hit(bucket: string, windowStartMs: number, windowMs: number, limit: number) {
      hits.push(bucket);
      return {
        allowed: true,
        count: 1,
        limit,
        remaining: Math.max(0, limit - 1),
        resetAtMs: windowStartMs + windowMs,
      };
    },
  };
  for (let i = 0; i < 3; i += 1) {
    const userId = `22222222-2222-4222-8222-${String(i).padStart(12, '0')}`;
    const { deps } = harness({ store, requireAuth: async () => ({ userId }) });
    const response = await handleConsumerAsk(askRequest({ message: FORT_MILL }, 'Bearer shopper-jwt', ip), deps);
    assert.equal(response.status, 200);
  }
  assert.equal(hits.some((bucket) => bucket.startsWith('ask:ip:') || bucket.endsWith(':h')), false);
  assert.equal(hits.filter((bucket) => bucket === 'ask:global:m').length, 3);
  assert.equal(hits.filter((bucket) => bucket === 'ask:global:d').length, 3);
  const userBuckets = new Set(hits.filter((bucket) => bucket.startsWith('ask:u:')));
  assert.equal(userBuckets.size, 3);
});

test('the model reply and the listings omit dealer phone, email, and name', async () => {
  const { deps } = harness({
    reply: async () => 'Call Secret Motors at 803-555-0199 or sales@secret.test today.',
  });
  const response = await handleConsumerAsk(askRequest({ message: FORT_MILL }), deps);
  assert.equal(response.status, 200);
  const body = await response.json() as { reply: string; listings: Array<Record<string, unknown>> };
  assert.equal(body.reply.includes('803-555-0199'), false);
  assert.equal(body.reply.includes('sales@secret.test'), false);
  assert.equal(body.reply.includes('Secret Motors'), false);
  const listing = JSON.stringify(body.listings);
  assert.equal(listing.includes('803-555-0199'), false);
  assert.equal(listing.includes('sales@secret.test'), false);
  assert.equal(listing.includes('Secret Motors'), false);
  assert.equal(publicListingsContainForbiddenKey(body.listings), false);
});

test('ask verifies the shopper JWT with Supabase getUser and does not decode it', async () => {
  const auth = readFileSync(join(HERE, '../consumer/auth.ts'), 'utf8');
  const source = readFileSync(join(HERE, 'ask.ts'), 'utf8');
  const route = readFileSync(join(HERE, '../../app/api/consumer/ask/route.ts'), 'utf8');
  assert.match(auth, /auth\.getUser\(/);
  assert.match(source, /requireConsumerAuth/);
  const getUserAt = auth.indexOf('auth.getUser(');
  const decodeAt = auth.search(/jwt\.decode|jsonwebtoken|atob\(/);
  assert.ok(getUserAt >= 0);
  assert.equal(decodeAt, -1);
  assert.equal(/jwt\.decode|jsonwebtoken|atob\(/.test(source), false);
  assert.equal(/jwt\.decode|jsonwebtoken|atob\(/.test(route), false);

  const hits: string[] = [];
  const server = createServer((req, res) => {
    hits.push(req.url ?? '');
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ message: 'invalid JWT' }));
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('test auth server did not bind');
  const previousUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const previousKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  process.env.NEXT_PUBLIC_SUPABASE_URL = `http://127.0.0.1:${address.port}`;
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ sub: 'attacker-shopper', role: 'authenticated' })).toString('base64url');
  try {
    const response = await handleConsumerAsk(new Request('https://api.drevvy.com/api/consumer/ask', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${header}.${payload}.sig`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ message: FORT_MILL }),
    }));
    assert.equal(response.status, 401);
    const body = await errorBody(response);
    assertConsumerError(body, 'unauthorized');
    assert.equal(JSON.stringify(body).includes('attacker-shopper'), false);
    assert.ok(hits.some((url) => url.includes('/auth/v1/user')));
  } finally {
    if (previousUrl == null) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    else process.env.NEXT_PUBLIC_SUPABASE_URL = previousUrl;
    if (previousKey == null) delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = previousKey;
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
});

test('chat-search still requires the shared key and keeps its shopping model', async () => {
  const route = readFileSync(join(HERE, '../../app/api/query/chat-search/route.ts'), 'utf8');
  assert.match(route, /function validateApiKey/);
  assert.match(route, /INVENTORY_SEARCH_API_KEY/);
  assert.match(route, /parseQueryWithOpenAI\(/);
  assert.match(route, /completeShopperText|shopperOpenAIModel/);
  assert.equal(route.includes('SHOPPING_MODEL'), false);
  assert.match(route, /redactShopperDealerIdentity\(/);
  assert.match(route, /searchResolvedInventory\(/);
  const authIndex = route.indexOf('if (!validateApiKey(request))');
  const parseIndex = route.indexOf('parseQueryWithOpenAI(');
  assert.ok(authIndex >= 0 && parseIndex > authIndex);

  const { POST } = await import('../../app/api/query/chat-search/route');
  const response = await POST(new Request('https://api.drevvy.com/api/query/chat-search', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: 'suv near charlotte' }),
  }) as never);
  assert.equal(response.status, 401);
  const body = await response.json() as { success: boolean; error: { code: string } };
  assert.equal(body.success, false);
  assert.equal(body.error.code, 'UNAUTHORIZED');
});

test('shopper text is scrubbed before the model and Mapbox sees city, state, or ZIP', async () => {
  const raw = '150s under $45k at 123 Main Street in fort mill South Carolina. Email jane@example.com or call 803-555-0199.';
  const scrubbed = scrubShopperMessage(raw);
  assert.equal(scrubbed.includes('jane@example.com'), false);
  assert.equal(scrubbed.includes('803-555-0199'), false);
  assert.equal(scrubbed.includes('123 Main Street'), false);
  assert.match(scrubbed, /\[redacted\]/);
  assert.match(scrubbed, /fort mill South Carolina/i);
  assert.equal(toMapboxPlace('123 Main Street, Fort Mill, SC'), 'Fort Mill, SC');
  assert.equal(toMapboxPlace('jane@example.com near 29708'), '29708');
  assert.equal(toMapboxPlace('Fort Mill, SC'), 'Fort Mill, SC');
  assert.equal(toMapboxPlace('123 Main Street'), null);

  let seen = '';
  const parsed = await parseAskQuery(raw, {
    env: { AI_GATEWAY_API_KEY: 'gw-test' },
    parseWithModel: async (message) => {
      seen = message;
      return { filters: {}, explicitFields: [], confidence: 0 };
    },
  });
  assert.equal(seen.includes('jane@example.com'), false);
  assert.equal(seen.includes('803-555-0199'), false);
  assert.equal(seen.includes('123 Main Street'), false);
  assert.equal(parsed?.filters.locationText, 'Fort Mill, SC');
  assert.equal(parsed?.filters.make, 'Ford');
});

test('a reply that talks about negotiating or contacting a dealer falls back to the count', async () => {
  const phrases = [
    'We can negotiate with the dealer.',
    'Please contact the dealer for details.',
    'You should call the dealer.',
    'Email the dealer about this truck.',
    'Text the dealer to confirm.',
    'call/email/text the dealer',
  ];
  for (const phrase of phrases) {
    const { deps } = harness({ reply: async () => phrase });
    const response = await handleConsumerAsk(askRequest({ message: FORT_MILL }), deps);
    const body = await response.json() as { reply: string };
    assert.equal(response.status, 200, phrase);
    assert.equal(/negotiat/i.test(body.reply), false, phrase);
    assert.equal(/contact the dealer/i.test(body.reply), false, phrase);
    assert.equal(/\b(?:call|email|text) the dealer\b/i.test(body.reply), false, phrase);
    assert.match(body.reply, /Found 3 Ford F-150s/, phrase);
  }
});

test('a body over 8KB is refused before it is parsed', async () => {
  const { calls, deps } = harness();
  const response = await handleConsumerAsk(new Request('https://api.drevvy.com/api/consumer/ask', {
    method: 'POST',
    headers: {
      authorization: 'Bearer shopper-jwt',
      'content-type': 'application/json',
      'content-length': '9000',
      'x-forwarded-for': '203.0.113.10',
    },
    body: JSON.stringify({ message: FORT_MILL }),
  }), deps);
  assert.equal(response.status, 413);
  assertConsumerError(await errorBody(response), 'invalid_request');
  assert.equal(calls.length, 0);
});

test('one bad filter is dropped and the rest are searched', async () => {
  const { calls, deps } = harness({
    parse: async () => ({
      filters: {
        make: 'jane@example.com',
        model: 'F-150',
        maxPrice: 45000,
        locationText: '123 Main Street, Fort Mill, SC',
      },
      explicitFields: ['make', 'model', 'maxPrice', 'locationText'],
      confidence: 0.8,
    }),
  });
  const response = await handleConsumerAsk(askRequest({ message: 'anything' }), deps);
  assert.equal(response.status, 200);
  const body = await response.json() as { filters: { make?: string; model?: string; location?: string } };
  assert.equal(body.filters.make, undefined);
  assert.equal(body.filters.model, 'F-150');
  assert.equal(body.filters.location, 'Fort Mill, SC');
  assert.equal(calls[0]?.make, undefined);
  assert.equal(calls[0]?.model, 'F-150');
  assert.equal(JSON.stringify(body.filters).includes('Main Street'), false);
  assert.equal(JSON.stringify(body.filters).includes('@'), false);

  const long = 'A'.repeat(90);
  const allowed = allowAskFilterFields({
    filters: { model: 'F-150', locationText: `${long}, SC` },
    explicitFields: ['model', 'locationText'],
    confidence: 1,
  });
  assert.equal((allowed.filters.locationText ?? '').length <= 80, true);
  assert.equal(allowed.filters.model, 'F-150');
});

test('ask rounds coordinates to two decimals before MarketCheck', async () => {
  assert.equal(roundAskCoordinate(35.0076), 35.01);
  assert.equal(roundAskCoordinate(-80.946), -80.95);
  const gps = harness();
  const fromGps = await handleConsumerAsk(
    askRequest({ message: '150s under 45k', lat: 35.0076, lng: -80.946 }),
    gps.deps,
  );
  assert.equal(fromGps.status, 200);
  assert.deepEqual(gps.points[0], { latitude: 35.01, longitude: -80.95 });

  const geocoded = harness({
    geocode: async () => ({ raw: 'Fort Mill, SC', lat: 35.00764, lng: -80.94612, source: 'geocode' }),
  });
  const fromPlace = await handleConsumerAsk(askRequest({ message: FORT_MILL }), geocoded.deps);
  assert.equal(fromPlace.status, 200);
  assert.deepEqual(geocoded.points[0], { latitude: 35.01, longitude: -80.95 });

  const search = readFileSync(join(HERE, '../query/inventory-search.ts'), 'utf8');
  const discover = readFileSync(join(HERE, '../public-discover/handlers.ts'), 'utf8');
  assert.equal(search.includes('roundAskCoordinate'), false);
  assert.equal(discover.includes('roundAskCoordinate'), false);
});

test('mapbox geocoding can be aborted and resolver logs omit shopper text', async () => {
  const previous = process.env.MAPBOX_ACCESS_TOKEN;
  process.env.MAPBOX_ACCESS_TOKEN = 'mapbox-test-token';
  const controller = new AbortController();
  const original = globalThis.fetch;
  let seen: AbortSignal | null | undefined;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    seen = init?.signal;
    return new Response(JSON.stringify({ features: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  try {
    await geocodeLocation('Fort Mill, SC', { signal: controller.signal });
    assert.equal(seen, controller.signal);
  } finally {
    globalThis.fetch = original;
    if (previous == null) delete process.env.MAPBOX_ACCESS_TOKEN;
    else process.env.MAPBOX_ACCESS_TOKEN = previous;
  }

  const record = canonicalResolveLogRecord({
    latencyMs: 4,
    facetSource: 'mcp',
    fields: {
      make: { intent: 'jane@example.com', resolved: 'jane@example.com', source: 'fallback', confidence: 0.5 },
    },
  });
  assert.equal(JSON.stringify(record).includes('jane@example.com'), false);
  assert.deepEqual(record.fields, [{ field: 'make', source: 'fallback' }]);
  const failure = new Error('shopper said jane@example.com');
  (failure as Error & { code: string }).code = 'E_TEST';
  const logged = upstreamErrorLog('canonical_resolver_error', failure);
  assert.equal(JSON.stringify(logged).includes('jane@example.com'), false);
  assert.equal(logged.name, 'Error');
  assert.equal(logged.code, 'E_TEST');
  const source = readFileSync(join(HERE, '../query/resolve-canonical-filters.ts'), 'utf8');
  assert.equal(source.includes('err.message'), false);
  assert.equal(source.includes('intent: v.intent'), false);
  const search = readFileSync(join(HERE, '../query/inventory-search.ts'), 'utf8');
  assert.match(search, /timeoutMs: input.upstreamTimeoutMs/);
  assert.match(source, /AbortSignal\.timeout\(options\.timeoutMs\)/);
});

test('ask checks content-length, then the rate limit, then the dealer, then the model', async () => {
  const source = readFileSync(join(HERE, 'ask.ts'), 'utf8');
  const handler = source.slice(source.indexOf('export async function handleConsumerAsk'));
  const lengthAt = handler.indexOf("headers.get('content-length')");
  const rateAt = handler.indexOf('enforceAskLimit(');
  const dealerAt = handler.indexOf('shopperHasDealerMembership(');
  const modelAt = handler.indexOf('parseAskQuery(');
  assert.ok(lengthAt >= 0 && rateAt > lengthAt && dealerAt > rateAt && modelAt > dealerAt);

  let lookups = 0;
  const { calls, deps } = harness({
    dealerLookup: async () => {
      lookups += 1;
      return true;
    },
  });
  const oversized = await handleConsumerAsk(new Request('https://api.drevvy.com/api/consumer/ask', {
    method: 'POST',
    headers: {
      authorization: 'Bearer shopper-jwt',
      'content-type': 'application/json',
      'content-length': '9000',
      'x-forwarded-for': '203.0.113.10',
    },
    body: JSON.stringify({ message: FORT_MILL }),
  }), deps);
  assert.equal(oversized.status, 413);
  assert.equal(lookups, 0);
  assert.equal(calls.length, 0);
});

test('a rotated x-forwarded-for does not create an Ask IP bucket', async () => {
  const hits: string[] = [];
  const store = {
    async hit(bucket: string, windowStartMs: number, windowMs: number, limit: number) {
      hits.push(bucket);
      return {
        allowed: true,
        count: 1,
        limit,
        remaining: Math.max(0, limit - 1),
        resetAtMs: windowStartMs + windowMs,
      };
    },
  };
  const { deps } = harness({
    store,
    requireAuth: async () => ({ userId: '55555555-5555-4555-8555-000000000001' }),
  });
  const response = await handleConsumerAsk(
    askRequest({ message: FORT_MILL }, 'Bearer shopper-jwt', '203.0.113.77', '198.51.100.4'),
    deps,
  );
  assert.equal(response.status, 200);
  assert.equal(hits.some((bucket) => bucket.startsWith('ask:ip:')), false);
  assert.equal(hits.some((bucket) => bucket.includes('198.51.100.4') || bucket.includes('203.0.113.77')), false);
  assert.equal(hits.includes('ask:global:m'), true);
  assert.equal(hits.includes('ask:global:d'), true);
});

test('discover schema drops one bad field before the resolver', async () => {
  let seen = '';
  const { deps } = harness({
    parse: async () => ({
      filters: {
        make: 'Ford, Truck',
        model: 'F-150',
        maxPrice: 45000,
        locationText: '123 Main Street, Fort Mill, SC',
      },
      explicitFields: ['make', 'model', 'maxPrice', 'locationText'],
      confidence: 0.8,
    }),
    resolveCanonical: async (filters) => {
      seen = JSON.stringify(filters);
      return { canonicalFilters: filters };
    },
  });
  const response = await handleConsumerAsk(askRequest({ message: 'anything' }), deps);
  assert.equal(response.status, 200);
  assert.equal(seen.includes('Ford, Truck'), false);
  assert.match(seen, /F-150/);
  const body = await response.json() as { filters: { location?: string; model?: string; make?: string } };
  assert.equal(body.filters.make, undefined);
  assert.equal(body.filters.model, 'F-150');
  assert.equal(body.filters.location, 'Fort Mill, SC');
  assert.equal((body.filters.location ?? '').length <= 80, true);
});

type ModelAttempt = { kind: string; model?: string; maxTokens?: number; hasSignal: boolean; baseURL: string };

function trackingClient(calls: ModelAttempt[]): OpenAI {
  return {
    responses: {
      create: async (
        body: {
          model?: string;
          max_output_tokens?: number;
          max_tokens?: number;
          temperature?: number;
          text?: { format?: { type?: string; strict?: boolean; schema?: unknown } };
        },
        opts?: { signal?: AbortSignal },
      ) => {
        const parsing = body.text?.format?.type === 'json_schema';
        calls.push({
          kind: parsing ? 'parse' : 'reply',
          model: body.model,
          maxTokens: body.max_output_tokens,
          hasSignal: Boolean(opts?.signal) && opts?.signal?.aborted === false,
          baseURL: '',
        });
        assert.equal('max_tokens' in body, false);
        assert.equal(body.temperature, undefined);
        if (parsing) {
          assert.equal(body.text?.format?.strict, true);
          assert.equal(JSON.stringify(body.text?.format?.schema).includes('nullable'), false);
          return {
            output_text: JSON.stringify({
              filters: {
                make: null, model: null, minPrice: null, maxPrice: null, year: null,
                minYear: null, maxYear: null, condition: null, maxMiles: null, bodyType: null,
                exteriorColor: null, interiorColor: null, trim: null, drivetrain: null,
                fuelType: null, seatingCapacity: null, powertrainType: null, locationText: null,
              },
              explicitFields: [],
            }),
          };
        }
        return { output_text: 'Three Ford F-150s are listed nearby, including one at $42,995.' };
      },
    },
  } as unknown as OpenAI;
}

function scriptedAskModel(
  steps: Array<'401' | 'ok' | '500' | 'network'>,
  calls: ModelAttempt[],
): NonNullable<AskHandlerDeps['askModel']> {
  const client = trackingClient(calls);
  return (env, run) => callAskModel(env, async (ctx) => {
    const step = steps.shift();
    calls.push({
      kind: 'attempt',
      model: ctx.model,
      hasSignal: ctx.signal.aborted === false,
      baseURL: ctx.baseURL,
    });
    if (step === '401') {
      const error = new Error('unauthorized');
      error.name = 'AuthenticationError';
      (error as Error & { status: number }).status = 401;
      throw error;
    }
    if (step === 'network') throw Object.assign(new TypeError('fetch failed'), { code: 'ECONNRESET' });
    if (step === '500') throw Object.assign(new Error('down'), { status: 500 });
    return run({ ...ctx, client });
  }, { createClient: () => client, timeoutMs: 8_000 });
}

test('ask uses OpenAI direct, then the parser', async () => {
  assert.equal(askNativeModel({}), 'gpt-6-astra');
  assert.equal(askNativeModel({ OPENAI_MODEL: 'gpt-4o' }), 'gpt-4o');
  assert.equal(ASK_PARSE_MAX_TOKENS, 800);
  assert.deepEqual(classifyProviderFailure(Object.assign(new Error('unauthorized'), { name: 'AuthenticationError', status: 401 })), {
    status: 401,
    code: 'invalid_api_key',
  });
  assert.equal(classifyProviderFailure(Object.assign(new Error('missing'), { status: 404, code: 'model_not_found' })).code, 'model_not_found');
  assert.equal(classifyProviderFailure(Object.assign(new Error('slow'), { name: 'TimeoutError' })).code, 'timeout');

  const named = await callAskModel({ OPENAI_API_KEY: 'sk-test', OPENAI_MODEL: 'gpt-4o' }, async (ctx) => ctx.model);
  assert.equal(named.ok && named.value, 'gpt-4o');

  const missing = await callAskModel(testEnv(), async () => 'should-not-run');
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.reason, 'unavailable');

  const gatewayOnly = await callAskModel({ AI_GATEWAY_API_KEY: 'gw-test' }, async () => 'should-not-run');
  assert.equal(gatewayOnly.ok, false);

  const timeout = new Error('timed out');
  timeout.name = 'TimeoutError';
  let timeoutCalls = 0;
  const timedOut = await callAskModel(
    { AI_GATEWAY_API_KEY: 'gw-test', OPENAI_API_KEY: 'sk-test' },
    async () => {
      timeoutCalls += 1;
      throw timeout;
    },
  );
  assert.equal(timedOut.ok, false);
  assert.equal(timeoutCalls, 1);

  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
  try {
    const openaiCalls: ModelAttempt[] = [];
    const openai = harness({
      env: testEnv({ AI_GATEWAY_API_KEY: 'gw-test', OPENAI_API_KEY: 'sk-test' }),
      askModel: scriptedAskModel(['ok', 'ok'], openaiCalls),
    });
    const openaiResponse = await handleConsumerAsk(askRequest({ message: FORT_MILL }), openai.deps);
    assert.equal(openaiResponse.status, 200);
    const openaiBody = await openaiResponse.json() as { reply: string };
    assert.match(openaiBody.reply, /Three Ford F-150s are listed nearby/);
    assert.equal(openai.lines.map((entry) => JSON.parse(entry) as { event?: string; provider?: string }).find((entry) => entry.event === 'consumer_ask')?.provider, 'openai');
    const openaiAttempts = openaiCalls.filter((call) => call.kind === 'attempt');
    assert.deepEqual(openaiAttempts.map((call) => call.model), ['gpt-6-astra', 'gpt-6-astra']);
    assert.deepEqual(openaiAttempts.map((call) => call.baseURL), [ASK_OPENAI_BASE_URL, ASK_OPENAI_BASE_URL]);
    const openaiParse = openaiCalls.find((call) => call.kind === 'parse');
    assert.equal(openaiParse?.maxTokens, ASK_PARSE_MAX_TOKENS);
    assert.equal(openaiParse?.hasSignal, true);
    assert.equal(openaiCalls.find((call) => call.kind === 'reply')?.hasSignal, true);
    assert.equal(warnings.some((line) => line.includes('sk-test')), false);

    const failed = harness({
      env: testEnv({ OPENAI_API_KEY: 'sk-test' }),
      askModel: scriptedAskModel(['401', '500'], []),
    });
    const failedResponse = await handleConsumerAsk(askRequest({ message: FORT_MILL }), failed.deps);
    assert.equal(failedResponse.status, 200);
    const failedBody = await failedResponse.json() as { reply: string };
    assert.match(failedBody.reply, /Ford F-150/);
    assert.equal(failedBody.reply.includes('42182'), false);
    assert.equal(failed.lines.map((entry) => JSON.parse(entry) as { event?: string; provider?: string }).find((entry) => entry.event === 'consumer_ask')?.provider, 'parser');
    const providerError = warnings.map((line) => {
      try { return JSON.parse(line) as { event?: string; code?: string; model?: string; provider?: string }; }
      catch { return null; }
    }).find((line) => line?.event === 'consumer_ask_provider_error');
    assert.equal(providerError?.provider, 'openai');
    assert.equal(providerError?.model, 'gpt-6-astra');
    assert.equal(providerError?.code, 'invalid_api_key');
    assert.equal(warnings.some((line) => line.includes('consumer_ask_parser_fallback')), true);
    assert.equal(warnings.some((line) => line.includes('sk-test') || line.includes(FORT_MILL)), false);

    const unavailable = harness({
      env: testEnv({ AI_GATEWAY_API_KEY: 'gw-test' }),
      askModel: scriptedAskModel(['401'], []),
    });
    const down = await handleConsumerAsk(askRequest({ message: 'hello there' }), unavailable.deps);
    assert.equal(down.status, 503);
    assertConsumerError(await errorBody(down), 'ask_unavailable');
    assert.equal(JSON.parse(unavailable.lines[0] ?? '{}').provider, 'parser');
  } finally {
    console.warn = originalWarn;
  }
});

test('ask overlaps the body read with dealer membership and parses only for a shopper', async () => {
  let dealerFinished = false;
  let bodyRead = false;
  let parseCalls = 0;
  let releaseDealer: () => void = () => undefined;
  const dealerGate = new Promise<void>((resolve) => {
    releaseDealer = resolve;
  });
  const request = askRequest({ message: FORT_MILL });
  const originalJson = request.json.bind(request);
  request.json = async () => {
    bodyRead = true;
    assert.equal(dealerFinished, false);
    return originalJson();
  };
  const overlapped = harness({
    dealerLookup: async () => {
      await dealerGate;
      dealerFinished = true;
      return false;
    },
    parse: async () => {
      parseCalls += 1;
      assert.equal(dealerFinished, true);
      return {
        filters: {
          make: 'Ford',
          model: 'F-150',
          maxPrice: 45000,
          locationText: 'Fort Mill, SC',
        },
        explicitFields: ['make', 'model', 'maxPrice', 'locationText'],
        confidence: 1,
      };
    },
  });
  const pending = handleConsumerAsk(request, overlapped.deps);
  for (let attempt = 0; attempt < 20 && !bodyRead; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  assert.equal(bodyRead, true);
  assert.equal(parseCalls, 0);
  assert.equal(dealerFinished, false);
  releaseDealer();
  const response = await pending;
  assert.equal(response.status, 200);
  assert.equal(parseCalls, 1);
  assert.equal(overlapped.calls.length, 1);

  const dealer = harness({
    dealerLookup: async () => true,
    parse: async () => {
      parseCalls += 1;
      return null;
    },
  });
  const rejected = await handleConsumerAsk(askRequest({ message: FORT_MILL }), dealer.deps);
  assert.equal(rejected.status, 403);
  assertConsumerError(await errorBody(rejected), 'dealer_account');
  assert.equal(dealer.calls.length, 0);
  assert.equal(parseCalls, 1);

  const down = harness({
    dealerLookup: async () => {
      throw new Error('user_dealerships down');
    },
    parse: async () => {
      parseCalls += 1;
      return null;
    },
  });
  const unavailable = await handleConsumerAsk(new Request('https://api.drevvy.com/api/consumer/ask', {
    method: 'POST',
    headers: {
      authorization: 'Bearer shopper-jwt',
      'content-type': 'application/json',
      'content-length': '1',
      'x-forwarded-for': '203.0.113.10',
    },
    body: '{',
  }), down.deps);
  assert.equal(unavailable.status, 503);
  assertConsumerError(await errorBody(unavailable), 'ask_unavailable');
  assert.equal(parseCalls, 1);

  const downWithBody = harness({
    dealerLookup: async () => {
      throw new Error('user_dealerships down');
    },
    parse: async () => {
      parseCalls += 1;
      return null;
    },
  });
  const unavailableBody = await handleConsumerAsk(askRequest({ message: FORT_MILL }), downWithBody.deps);
  assert.equal(unavailableBody.status, 503);
  assertConsumerError(await errorBody(unavailableBody), 'ask_unavailable');
  assert.equal(parseCalls, 1);
});
