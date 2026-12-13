import assert from 'node:assert/strict';
import test from 'node:test';

import { handleDiscoverListing, handleDiscoverSearch } from '../public-discover/handlers';
import { MemoryRateLimitStore } from '../public-discover/rate-limit';
import { listSavedCars, type SavedCarRepository, type SavedCarRow } from '../shopper/saved-cars';
import { resetMarketCheckCacheForTests } from './cache-policy';
import { fetchMarketCheckListing } from './listing-car';
import { getVehicleDetailMcp, searchActiveCarsMcp } from './mcp-adapter';
import { McpQuotaError, McpRateLimitError } from './mcp-client';

const SECRET = 'test-marketcheck-key-do-not-ship';
const VIN = '1HGCM82633A004352';
const QUOTA_MESSAGE = 'Live vehicle inventory is temporarily unavailable. Please try again later.';

const QUOTA_ENVELOPE = {
  success: false,
  status_code: 429,
  message: 'Monthly API quota exhausted',
};

const RATE_ENVELOPE = {
  success: false,
  status_code: 429,
  message: 'Rate limit exceeded',
};

function rpc(payload: unknown): unknown {
  return {
    jsonrpc: '2.0',
    id: 1,
    result: {
      isError: false,
      content: [{ type: 'text', text: JSON.stringify(payload) }],
    },
  };
}

function jsonRpc(payload: unknown): Response {
  return new Response(JSON.stringify(rpc(payload)), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function sseRpc(payload: unknown): Response {
  return new Response(`event: message\ndata: ${JSON.stringify(rpc(payload))}\n\n`, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function searchRequest(ip: string): Request {
  return new Request('https://api.drevvy.com/api/public/discover/search', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
    body: JSON.stringify({ latitude: 35.2271, longitude: -80.8431 }),
  });
}

function detailRequest(ip: string): Request {
  return new Request('https://api.drevvy.com/api/public/discover/listings/listing-live-1', {
    method: 'GET',
    headers: { 'x-forwarded-for': ip },
  });
}

async function withFetch(
  impl: () => Response | Promise<Response>,
  run: (errors: string[]) => Promise<void>,
) {
  const errors: string[] = [];
  const originalFetch = globalThis.fetch;
  const originalError = console.error;
  const previousKey = process.env.MARKETCHECK_API_KEY;
  process.env.MARKETCHECK_API_KEY = SECRET;
  resetMarketCheckCacheForTests();
  globalThis.fetch = (async () => impl()) as typeof fetch;
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(' '));
  };
  try {
    await run(errors);
  } finally {
    globalThis.fetch = originalFetch;
    console.error = originalError;
    resetMarketCheckCacheForTests();
    if (previousKey === undefined) delete process.env.MARKETCHECK_API_KEY;
    else process.env.MARKETCHECK_API_KEY = previousKey;
  }
}

async function readError(response: Response): Promise<{ status: number; code: string; message: string }> {
  const body = await response.json() as { error?: { code?: string; message?: string }; data?: unknown };
  assert.equal('data' in body, false);
  return {
    status: response.status,
    code: body.error?.code ?? '',
    message: body.error?.message ?? '',
  };
}

test('MCP HTTP 200 quota envelope is McpQuotaError and 503 UPSTREAM_QUOTA', async () => {
  for (const [label, respond] of [
    ['sse', () => sseRpc(QUOTA_ENVELOPE)],
    ['json', () => jsonRpc(QUOTA_ENVELOPE)],
  ] as const) {
    await withFetch(respond, async (errors) => {
      await assert.rejects(
        () => searchActiveCarsMcp({ latitude: 35.2271, longitude: -80.8431, radiusMiles: 25 }),
        (error: unknown) => error instanceof McpQuotaError,
        label,
      );
      assert.equal(errors.join('\n').includes('mc_mcp_search_empty_envelope'), false, label);
      const response = await handleDiscoverSearch(
        searchRequest(label === 'sse' ? '203.0.113.61' : '203.0.113.62'),
        { rateLimitStore: new MemoryRateLimitStore() },
      );
      const error = await readError(response);
      assert.equal(error.status, 503, label);
      assert.equal(error.code, 'UPSTREAM_QUOTA', label);
      assert.equal(error.message, QUOTA_MESSAGE, label);
    });
  }
});

test('MCP HTTP 200 rate-limit envelope is McpRateLimitError and 429 RATE_LIMITED', async () => {
  await withFetch(() => jsonRpc(RATE_ENVELOPE), async () => {
    await assert.rejects(
      () => searchActiveCarsMcp({ latitude: 35.2271, longitude: -80.8431, radiusMiles: 25 }),
      (error: unknown) => error instanceof McpRateLimitError && !(error instanceof McpQuotaError),
    );
    const response = await handleDiscoverSearch(
      searchRequest('203.0.113.63'),
      { rateLimitStore: new MemoryRateLimitStore() },
    );
    const error = await readError(response);
    assert.equal(error.status, 429);
    assert.equal(error.code, 'RATE_LIMITED');
    assert.equal(error.message, 'Inventory is busy. Please wait and try again.');
  });

  await withFetch(() => sseRpc(RATE_ENVELOPE), async () => {
    await assert.rejects(
      () => searchActiveCarsMcp({ latitude: 35.2271, longitude: -80.8431, radiusMiles: 25 }),
      (error: unknown) => error instanceof McpRateLimitError,
    );
  });
});

test('REST HTTP 429 quota exhaustion is McpQuotaError and 503 UPSTREAM_QUOTA', async () => {
  await withFetch(() => new Response(JSON.stringify({ message: 'Monthly API quota exhausted' }), {
    status: 429,
    headers: { 'content-type': 'application/json', 'retry-after': '3600' },
  }), async () => {
    await assert.rejects(
      () => fetchMarketCheckListing('listing-live-1'),
      (error: unknown) => error instanceof McpQuotaError && error.retryAfter === 3600,
    );
    const response = await handleDiscoverListing(
      detailRequest('203.0.113.64'),
      'listing-live-1',
      { rateLimitStore: new MemoryRateLimitStore() },
    );
    const error = await readError(response);
    assert.equal(error.status, 503);
    assert.equal(error.code, 'UPSTREAM_QUOTA');
    assert.equal(error.message, QUOTA_MESSAGE);
    assert.equal(response.headers.get('retry-after'), '3600');
  });
});

test('REST HTTP 429 without a quota message stays a rate limit', async () => {
  await withFetch(() => new Response(JSON.stringify({ message: 'Rate limit exceeded' }), {
    status: 429,
    headers: { 'content-type': 'application/json', 'retry-after': '15' },
  }), async () => {
    await assert.rejects(
      () => fetchMarketCheckListing('listing-live-1'),
      (error: unknown) => error instanceof McpRateLimitError
        && !(error instanceof McpQuotaError)
        && error.retryAfter === 15,
    );
  });
});

test('saved-cars detail lookup does not classify a quota envelope as not found', async () => {
  await withFetch(() => sseRpc(QUOTA_ENVELOPE), async (errors) => {
    await assert.rejects(
      () => getVehicleDetailMcp('listing-live-1', VIN, ['listing']),
      (error: unknown) => error instanceof McpQuotaError,
    );
    assert.equal(errors.join('\n').includes('mc_mcp_detail_not_found'), false);

    const repo = memoryRepo();
    repo.rows.push({
      userId: 'shopper-1',
      listingId: 'listing-live-1',
      vin: VIN,
      savedAt: '2026-10-14T12:00:00.000Z',
      movedToDealId: null,
    });
    await assert.rejects(
      () => listSavedCars('shopper-1', {
        repo,
        ownsDeal: async () => false,
        lookup: (listingId, vin) => getVehicleDetailMcp(listingId, vin ?? undefined, ['listing']),
        now: new Date('2026-10-14T12:00:00.000Z'),
      }),
      (error: unknown) => error instanceof McpQuotaError,
    );
    assert.equal(repo.rows.length, 1);
  });

  await withFetch(() => new Response(JSON.stringify({ message: 'Monthly API quota exhausted' }), {
    status: 429,
    headers: { 'content-type': 'application/json', 'retry-after': '90' },
  }), async (errors) => {
    await assert.rejects(
      () => getVehicleDetailMcp('listing-live-1', undefined, ['listing']),
      (error: unknown) => error instanceof McpQuotaError && error.retryAfter === 90,
    );
    assert.equal(errors.join('\n').includes('mc_mcp_detail_not_found'), false);
  });
});

function memoryRepo(): SavedCarRepository & { rows: SavedCarRow[] } {
  const rows: SavedCarRow[] = [];
  return {
    rows,
    async list(userId) {
      return rows.filter((row) => row.userId === userId);
    },
    async find(userId, listingId) {
      return rows.find((row) => row.userId === userId && row.listingId === listingId) ?? null;
    },
    async save(row) {
      rows.push(row);
      return row;
    },
    async remove() {
      return false;
    },
  };
}
