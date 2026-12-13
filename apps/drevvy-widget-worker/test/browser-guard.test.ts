import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { guardPlaywrightRoute, type GuardedBrowserRoute } from '../src/chat/playwright-page';
import { MAX_RESPONSE_BYTES, type HostLookup } from '../src/net/ssrf';

const publicLookup: HostLookup = async () => ['8.8.8.8'];

type Hop = {
  status: number;
  location?: string;
  body?: string;
  headers?: Record<string, string>;
};

type FetchCall = {
  url?: string;
  maxRedirects?: number;
  timeout?: number;
  headers?: Record<string, string>;
};

function harness(options: {
  url: string;
  hops: Record<string, Hop>;
  resourceType?: string;
  headers?: Record<string, string>;
}) {
  const fetched: FetchCall[] = [];
  const aborted: string[] = [];
  const fulfilled: Array<{ status?: number; body: string; headers?: Record<string, string> }> = [];
  const continued: string[] = [];
  const route: GuardedBrowserRoute = {
    request: () => ({
      url: () => options.url,
      resourceType: () => options.resourceType ?? 'document',
      headers: () => options.headers ?? {},
    }),
    fetch: async (init) => {
      fetched.push(init);
      const hop = init.url ? options.hops[init.url] : undefined;
      if (!hop) {
        return {
          status: () => 500,
          headers: () => ({}),
          body: async () => Buffer.from('unexpected'),
        };
      }
      return {
        status: () => hop.status,
        headers: () => ({
          connection: 'close',
          'transfer-encoding': 'chunked',
          'content-encoding': 'gzip',
          ...(hop.location ? { location: hop.location } : {}),
          ...(hop.headers ?? {}),
        }),
        body: async () => Buffer.from(hop.body ?? ''),
      };
    },
    abort: async (code) => {
      aborted.push(code ?? '');
    },
    continue: async () => {
      continued.push('continue');
    },
    fulfill: async (init) => {
      const body = typeof init.body === 'string' ? init.body : (init.body?.toString('utf8') ?? '');
      fulfilled.push({ status: init.status, body, headers: init.headers });
    },
  };
  return { route, fetched, aborted, fulfilled, continued };
}

describe('playwright redirect guard', () => {
  it('aborts a one-hop redirect from a public page to a private address', async () => {
    const start = 'https://a.example/start';
    const { route, fetched, aborted, fulfilled } = harness({
      url: start,
      hops: {
        [start]: { status: 302, location: 'http://10.1.2.3/secret' },
      },
    });
    await guardPlaywrightRoute(route, publicLookup);
    assert.deepEqual(fetched.map((call) => call.url), [start]);
    assert.equal(fetched[0]?.maxRedirects, 0);
    assert.equal(fetched[0]?.timeout, 15_000);
    assert.deepEqual(fulfilled, []);
    assert.deepEqual(aborted, ['blockedbyclient']);
  });

  it('aborts a redirect location whose backslash normalizes to a private host', async () => {
    const start = 'https://a.example/start';
    const { route, fetched, aborted, fulfilled } = harness({
      url: start,
      hops: {
        [start]: { status: 302, location: '/\\169.254.169.254/latest/meta-data/' },
      },
    });
    await guardPlaywrightRoute(route, publicLookup);
    assert.deepEqual(fetched.map((call) => call.url), [start]);
    assert.equal(fetched.some((call) => call.url?.includes('169.254.169.254')), false);
    assert.deepEqual(fulfilled, []);
    assert.deepEqual(aborted, ['blockedbyclient']);
  });

  it('aborts a two-hop chain that ends at the metadata address without fulfilling', async () => {
    const start = 'https://a.example/start';
    const next = 'https://b.example/next';
    const metadata = 'http://169.254.169.254/latest/meta-data/';
    const { route, fetched, aborted, fulfilled } = harness({
      url: start,
      hops: {
        [start]: { status: 302, location: next },
        [next]: { status: 302, location: metadata },
        [metadata]: { status: 200, body: 'meta' },
      },
    });
    await guardPlaywrightRoute(route, publicLookup);
    assert.deepEqual(fetched.map((call) => call.url), [start, next]);
    assert.equal(fetched.every((call) => call.maxRedirects === 0), true);
    assert.deepEqual(fulfilled, []);
    assert.deepEqual(aborted, ['blockedbyclient']);
  });

  it('fulfills only the final 200 after a public redirect', async () => {
    const start = 'https://a.example/start';
    const page = 'https://b.example/page';
    const { route, fetched, aborted, fulfilled } = harness({
      url: start,
      headers: { cookie: 'session=secret', authorization: 'Bearer tok', accept: 'text/html' },
      hops: {
        [start]: { status: 302, location: page, body: 'go' },
        [page]: { status: 200, body: 'dealer-ok', headers: { 'content-type': 'text/html' } },
      },
    });
    await guardPlaywrightRoute(route, publicLookup);
    assert.deepEqual(fetched.map((call) => call.url), [start, page]);
    assert.equal(fetched[0]?.headers, undefined);
    assert.equal(fetched[1]?.headers?.cookie, undefined);
    assert.equal(fetched[1]?.headers?.authorization, undefined);
    assert.equal(fetched[1]?.headers?.accept, 'text/html');
    assert.deepEqual(aborted, []);
    assert.equal(fulfilled.length, 1);
    assert.equal(fulfilled[0]?.status, 200);
    assert.equal(fulfilled[0]?.body, 'dealer-ok');
    assert.equal(fulfilled[0]?.headers?.connection, undefined);
    assert.equal(fulfilled[0]?.headers?.['transfer-encoding'], undefined);
    assert.equal(fulfilled[0]?.headers?.['content-encoding'], undefined);
    assert.equal(fulfilled[0]?.headers?.location, undefined);
    assert.equal(fulfilled[0]?.headers?.['content-type'], 'text/html');
    assert.equal(fulfilled[0]?.headers?.['content-length'], String(Buffer.byteLength('dealer-ok')));
  });

  it('aborts when a redirect chain exceeds five hops', async () => {
    const urls = Array.from({ length: 8 }, (_unused, index) => `https://a.example/hop/${index}`);
    const hops: Record<string, Hop> = {};
    for (let index = 0; index < urls.length - 1; index += 1) {
      hops[urls[index]] = { status: 302, location: urls[index + 1] };
    }
    hops[urls[urls.length - 1]] = { status: 200, body: 'too-far' };
    const { route, fetched, aborted, fulfilled } = harness({ url: urls[0], hops });
    await guardPlaywrightRoute(route, publicLookup);
    assert.deepEqual(fetched.map((call) => call.url), urls.slice(0, 6));
    assert.equal(fetched.some((call) => call.url === urls[6]), false);
    assert.deepEqual(fulfilled, []);
    assert.deepEqual(aborted, ['blockedbyclient']);
  });

  it('follows five redirects and fulfills only the final 200', async () => {
    const urls = Array.from({ length: 6 }, (_unused, index) => `https://a.example/ok/${index}`);
    const hops: Record<string, Hop> = {};
    for (let index = 0; index < urls.length - 1; index += 1) {
      hops[urls[index]] = { status: 302, location: urls[index + 1] };
    }
    hops[urls[5]] = { status: 200, body: 'final' };
    const { route, fetched, aborted, fulfilled } = harness({ url: urls[0], hops });
    await guardPlaywrightRoute(route, publicLookup);
    assert.deepEqual(fetched.map((call) => call.url), urls);
    assert.deepEqual(aborted, []);
    assert.equal(fulfilled.length, 1);
    assert.equal(fulfilled[0]?.status, 200);
    assert.equal(fulfilled[0]?.body, 'final');
  });

  it('aborts a redirect that is missing a location', async () => {
    const start = 'https://a.example/start';
    const { route, fetched, aborted, fulfilled } = harness({
      url: start,
      hops: { [start]: { status: 302 } },
    });
    await guardPlaywrightRoute(route, publicLookup);
    assert.deepEqual(fetched.map((call) => call.url), [start]);
    assert.deepEqual(fulfilled, []);
    assert.deepEqual(aborted, ['blockedbyclient']);
  });

  it('aborts a final response that exceeds the byte cap', async () => {
    const start = 'https://a.example/big';
    const { route, aborted, fulfilled } = harness({
      url: start,
      hops: { [start]: { status: 200, body: 'x'.repeat(MAX_RESPONSE_BYTES + 1) } },
    });
    await guardPlaywrightRoute(route, publicLookup);
    assert.deepEqual(fulfilled, []);
    assert.deepEqual(aborted, ['blockedbyclient']);
  });
});
