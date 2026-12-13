import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import type { LookupFunction } from 'node:net';
import path from 'node:path';
import { describe, it } from 'node:test';

import { createHttpFetcher } from '../src/research/job';
import { assertDealerPageUrl } from '../src/research/urls';
import {
  SsrfError,
  assertPageFetchUrl,
  assertPublicResolution,
  createPinnedDispatcher,
  createPinnedLookup,
  fetchPublicText,
  guardFetchPause,
  isBlockedAddress,
  outboundUrlAllowed,
  type HostLookup,
} from '../src/net/ssrf';

const publicLookup: HostLookup = async () => ['8.8.8.8'];

describe('expanded non-global ranges', () => {
  it('blocks multicast, site-local, Teredo, local NAT64, IETF, and benchmark ranges', () => {
    const blocked: Array<[string, string]> = [
      ['ff00::/8', 'ff00::1'],
      ['ff00::/8', 'ff02::1'],
      ['ff00::/8', 'ffff::1'],
      ['fec0::/10', 'fec0::1'],
      ['fec0::/10', 'feff::1'],
      ['2001::/32', '2001::1'],
      ['2001::/32', '2001:0:4136:e378:8000:63bf:3fff:fdd2'],
      ['64:ff9b:1::/48', '64:ff9b:1::1'],
      ['64:ff9b:1::/48', '64:ff9b:1:ffff::1'],
      ['192.0.0.0/24', '192.0.0.0'],
      ['192.0.0.0/24', '192.0.0.8'],
      ['192.0.0.0/24', '192.0.0.255'],
      ['198.18.0.0/15', '198.18.0.1'],
      ['198.18.0.0/15', '198.19.255.254'],
    ];
    for (const [prefix, address] of blocked) {
      assert.equal(isBlockedAddress(address), true, `${prefix} ${address}`);
    }
    const allowed: Array<[string, string]> = [
      ['ff00::/8', 'fe00::1'],
      ['fec0::/10', 'fbff::1'],
      ['2001::/32', '2001:1::1'],
      ['2001::/32', '2001:4860:4860::8888'],
      ['64:ff9b:1::/48', '64:ff9b:2::1'],
      ['64:ff9b::/96', '64:ff9b:2::8.8.8.8'],
      ['192.0.0.0/24', '192.0.1.1'],
      ['192.0.0.0/24', '192.0.2.1'],
      ['198.18.0.0/15', '198.17.255.255'],
      ['198.18.0.0/15', '198.20.0.1'],
    ];
    for (const [prefix, address] of allowed) {
      assert.equal(isBlockedAddress(address), false, `${prefix} neighbor ${address}`);
    }
  });
});

describe('blocked addresses', () => {
  it('blocks loopback, private, link-local, CGNAT, ULA, and IPv4-mapped addresses', () => {
    const blocked = [
      '127.0.0.1',
      '127.255.255.1',
      '10.1.2.3',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.20',
      '169.254.169.254',
      '100.64.0.1',
      '100.127.255.254',
      '0.0.0.0',
      '::1',
      '::',
      'fe80::1',
      'febf::1',
      'fc00::1',
      'fd12:3456::1',
      '::ffff:8.8.8.8',
      '::ffff:7f00:1',
      '::ffff:127.0.0.1',
      '::8.8.8.8',
      '::808:808',
      '::7f00:1',
      '64:ff9b::8.8.8.8',
      '64:ff9b::808:808',
      '64:ff9b::1',
      '2002::1',
      '2002:c0a8:1::',
      '192.0.0.192',
      '192.0.0.1',
      '192.0.0.255',
      '198.18.0.1',
      '198.19.255.254',
      '224.0.0.1',
      '239.255.255.255',
      '240.0.0.1',
      '255.255.255.255',
      'ff00::1',
      'ff02::1',
      'ffff::1',
      'fec0::1',
      'feff::1',
      '2001::1',
      '2001:0:1::1',
      '64:ff9b:1::1',
      '64:ff9b:1:ffff::1',
    ];
    for (const address of blocked) {
      assert.equal(isBlockedAddress(address), true, address);
    }
    const allowed = [
      '8.8.8.8',
      '1.1.1.1',
      '172.15.0.1',
      '172.32.0.1',
      '100.63.255.255',
      '100.128.0.1',
      'fe00::1',
      'fbff::1',
      '2001:1::1',
      '2001:4860:4860::8888',
      '64:ff9b:2::1',
      '192.0.1.1',
      '192.0.2.1',
      '198.17.255.255',
      '198.20.0.1',
    ];
    for (const address of allowed) {
      assert.equal(isBlockedAddress(address), false, address);
    }
  });

  it('rejects private, loopback, metadata, and credentialed dealer URLs before DNS', () => {
    const rejected = [
      'http://127.0.0.1/',
      'http://127.1/',
      'http://2130706433/',
      'http://0x7f000001/',
      'http://0177.0.0.1/',
      'http://10.0.0.5/latest',
      'http://192.168.0.2/',
      'http://172.16.5.5/',
      'http://169.254.169.254/latest/meta-data/',
      'http://100.64.1.1/',
      'http://[::1]/',
      'http://[fe80::1]/',
      'http://[fc00::1]/',
      'http://[::ffff:8.8.8.8]/',
      'http://[::8.8.8.8]/',
      'http://[64:ff9b::8.8.8.8]/',
      'http://[2002::1]/',
      'http://192.0.0.192/',
      'http://192.0.0.1/',
      'http://192.0.0.8/',
      'http://198.18.0.1/',
      'http://198.19.255.254/',
      'http://[ff02::1]/',
      'http://[fec0::1]/',
      'http://[2001::1]/',
      'http://[64:ff9b:1::1]/',
      'http://224.0.0.1/',
      'http://240.0.0.1/',
      'http://255.255.255.255/',
      'http://localhost/admin',
      'http://metadata.google.internal/',
      'https://user:pass@dealer.example/vdp',
      'file:///etc/passwd',
      'http://0/',
    ];
    for (const target of rejected) {
      assert.throws(() => assertPageFetchUrl(target), SsrfError, target);
      if (target.startsWith('http:') || target.startsWith('https:')) {
        assert.throws(() => assertDealerPageUrl(target), Error, target);
      }
    }
    assert.doesNotThrow(() => assertPageFetchUrl('http://[2001:4860:4860::8888]/'));
    assert.doesNotThrow(() => assertPageFetchUrl('http://192.0.2.1/'));
    assert.doesNotThrow(() => assertPageFetchUrl('http://198.20.0.1/'));
    const dealer = assertDealerPageUrl('http://www.example-motors.test/inventory/civic');
    assert.equal(dealer.protocol, 'http:');
    assert.equal(assertPageFetchUrl('https://8.8.8.8/vdp').hostname, '8.8.8.8');
  });
});

describe('guarded fetch', () => {
  it('re-checks DNS on each redirect and stops at a private hop', async () => {
    const lookedUp: string[] = [];
    const fetched: string[] = [];
    const lookup: HostLookup = async (hostname) => {
      lookedUp.push(hostname);
      if (hostname === 'rebind.example') return ['10.1.2.3'];
      if (hostname === 'metadata.example') return ['169.254.169.254', '8.8.8.8'];
      return ['1.1.1.1'];
    };
    const fetchImpl: typeof fetch = async (input, init) => {
      fetched.push(String(input));
      assert.equal(init?.redirect, 'manual');
      const url = String(input);
      if (url.startsWith('https://dealer.example/start')) {
        return new Response(null, { status: 302, headers: { location: 'https://rebind.example/secret' } });
      }
      throw new Error(`unexpected fetch ${url}`);
    };
    await assert.rejects(
      () => fetchPublicText('https://dealer.example/start', { timeoutMs: 1_000, lookup, fetchImpl }),
      SsrfError,
    );
    assert.deepEqual(fetched, ['https://dealer.example/start']);
    assert.deepEqual(lookedUp, ['dealer.example', 'rebind.example']);

    fetched.length = 0;
    await assert.rejects(
      () => fetchPublicText('https://metadata.example/meta', { timeoutMs: 1_000, lookup, fetchImpl }),
      SsrfError,
    );
    assert.deepEqual(fetched, []);
  });

  it('follows at most five redirects and keeps the final public URL', async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async (input) => {
      calls += 1;
      const url = new URL(String(input));
      const step = Number(url.pathname.slice(1));
      if (step < 5) {
        return new Response(null, { status: 302, headers: { location: `https://dealer.example/${step + 1}` } });
      }
      return new Response('ok', { status: 200, headers: { 'content-type': 'text/html' } });
    };
    const result = await fetchPublicText('https://dealer.example/0', {
      timeoutMs: 1_000,
      lookup: publicLookup,
      fetchImpl,
    });
    assert.equal(result.finalUrl, 'https://dealer.example/5');
    assert.equal(result.text, 'ok');
    assert.equal(calls, 6);

    calls = 0;
    const looping: typeof fetch = async (input) => {
      calls += 1;
      const url = new URL(String(input));
      const step = Number(url.pathname.slice(1));
      return new Response(null, { status: 302, headers: { location: `https://dealer.example/${step + 1}` } });
    };
    await assert.rejects(
      () => fetchPublicText('https://dealer.example/0', { timeoutMs: 1_000, lookup: publicLookup, fetchImpl: looping }),
      /Too many redirects/,
    );
    assert.equal(calls, 6);
  });

  it('honors Content-Length and does not buffer past the byte cap', async () => {
    let pulledBytes = 0;
    const huge = new Response(
      new ReadableStream({
        pull(controller) {
          pulledBytes += 1024;
          if (pulledBytes > 16_384) {
            controller.error(new Error('read past the advertised cap'));
            return;
          }
          controller.enqueue(new Uint8Array(1024));
        },
      }),
      { status: 200, headers: { 'content-length': '2000000' } },
    );
    const fetchImpl: typeof fetch = async () => huge;
    await assert.rejects(
      () => fetchPublicText('https://dealer.example/big', { timeoutMs: 1_000, lookup: publicLookup, fetchImpl }),
      /size cap/,
    );
    assert.ok(pulledBytes < 16_384);

    const chunk = new Uint8Array(1_000);
    chunk.fill(97);
    let reads = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        reads += 1;
        if (reads > 4) {
          controller.close();
          return;
        }
        controller.enqueue(chunk);
      },
    });
    const capped: typeof fetch = async () => new Response(stream, { status: 200 });
    const result = await fetchPublicText('https://dealer.example/stream', {
      timeoutMs: 1_000,
      lookup: publicLookup,
      fetchImpl: capped,
      maxBytes: 2_500,
    });
    assert.equal(Buffer.byteLength(result.text), 2_500);
    assert.ok(reads < 5);
  });

  it('does not resolve a literal private address', async () => {
    let lookups = 0;
    const lookup: HostLookup = async () => {
      lookups += 1;
      return ['8.8.8.8'];
    };
    await assert.rejects(() => assertPublicResolution('127.0.0.1', lookup), SsrfError);
    assert.equal(lookups, 0);
    await assertPublicResolution('8.8.8.8', lookup);
    assert.equal(lookups, 0);
    await assertPublicResolution('dealer.example', lookup);
    assert.equal(lookups, 1);
  });
});

function readPinned(init: Parameters<typeof fetch>[1]): Promise<string[]> {
  const lookup = (init as { dispatcher?: { lookup?: LookupFunction } } | undefined)?.dispatcher?.lookup;
  assert.ok(lookup);
  return new Promise((resolve, reject) => {
    lookup('metadata.google.internal', { all: true }, (error, address) => {
      if (error) {
        reject(error);
        return;
      }
      assert.ok(Array.isArray(address));
      resolve(address.map((record) => record.address));
    });
  });
}

describe('redirect hops', () => {
  it('fails a redirect response and a redirect hop aimed at a private target', async () => {
    assert.equal(
      await guardFetchPause({
        request: { url: 'http://169.254.169.254/latest/meta-data/' },
        redirectedRequestId: 'req-1',
      } as { request: { url: string } }),
      'fail',
    );
    assert.equal(
      await guardFetchPause({
        request: { url: 'http://10.1.2.3/secret' },
        redirectedRequestId: 'req-1',
      } as { request: { url: string } }),
      'fail',
    );
    assert.equal(
      await guardFetchPause({
        request: { url: 'https://dealer.example/start' },
        responseStatusCode: 302,
        responseHeaders: [{ name: 'Location', value: 'http://169.254.169.254/latest/meta-data/' }],
      }),
      'fail',
    );
    assert.equal(
      await guardFetchPause({
        request: { url: 'https://dealer.example/start' },
        responseStatusCode: 302,
        responseHeaders: [{ name: 'Location', value: 'http://10.0.0.8/secret' }],
      }),
      'fail',
    );
    assert.equal(
      await guardFetchPause({
        request: { url: 'https://dealer.example/start' },
        responseStatusCode: 302,
        responseHeaders: [{ name: 'Location', value: 'https://rebind.example/secret' }],
      }, async (hostname) => (hostname === 'rebind.example' ? ['169.254.169.254'] : ['1.1.1.1'])),
      'fail',
    );
    assert.equal(
      await guardFetchPause({
        request: { url: 'https://dealer.example/start' },
        responseStatusCode: 302,
      }),
      'fail',
    );
    assert.equal(
      await guardFetchPause({
        request: { url: 'https://dealer.example/start' },
        responseStatusCode: 302,
        responseHeaders: [{ name: 'Location', value: '/inventory' }],
      }, publicLookup),
      'continue-response',
    );
    assert.equal(
      await guardFetchPause({
        request: { url: 'https://cdn.dealer.example/app.js' },
        responseStatusCode: 200,
      }, publicLookup),
      'continue-response',
    );
    assert.equal(
      await guardFetchPause({ request: { url: 'https://dealer.example/vdp' } }, publicLookup),
      'continue-request',
    );
  });
});

describe('pinned dispatcher', () => {
  it('returns the vetted addresses and ignores the lookup hostname', async () => {
    const lookup = createPinnedLookup(['1.1.1.1', '2001:4860:4860::8888']);
    const readAll = () => new Promise<Array<{ address: string; family: number }>>((resolve, reject) => {
      lookup('169.254.169.254.example', { all: true }, (error, address) => {
        if (error) {
          reject(error);
          return;
        }
        assert.ok(Array.isArray(address));
        resolve(address);
      });
    });
    const first = await readAll();
    const second = await readAll();
    assert.deepEqual(first, second);
    assert.deepEqual(first, [
      { address: '1.1.1.1', family: 4 },
      { address: '2001:4860:4860::8888', family: 6 },
    ]);
    const single = await new Promise<{ address: string; family?: number }>((resolve, reject) => {
      lookup('10.0.0.1', {}, (error, address, family) => {
        if (error) {
          reject(error);
          return;
        }
        assert.equal(typeof address, 'string');
        resolve({ address: address as string, family });
      });
    });
    assert.deepEqual(single, { address: '1.1.1.1', family: 4 });
  });

  it('rejects a request path that is not a single origin-relative target', () => {
    const dispatcher = createPinnedDispatcher(['8.8.8.8']);
    const rejected: string[] = [];
    const check = (path: string) => {
      const handled = dispatcher.dispatch(
        { path, origin: 'http://dealer.example', method: 'GET' },
        {
          onConnect() {
            throw new Error('should not connect');
          },
          onHeaders() {
            return false;
          },
          onData() {
            return false;
          },
          onComplete() {
            return undefined;
          },
          onError(error) {
            rejected.push(error.message);
          },
        },
      );
      assert.equal(handled, true);
    };
    check('169.254.169.254/latest');
    check('/has\r\nHost: 169.254.169.254');
    check('/has\nX: y');
    assert.equal(rejected.length, 3);
  });

  it('does not dial a loopback address hidden in a scheme-relative path', async () => {
    let hits = 0;
    const server = createServer((_req, res) => {
      hits += 1;
      res.writeHead(200, { connection: 'close' });
      res.end('loopback');
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const listening = server.address();
    assert.ok(listening && typeof listening === 'object');
    const port = listening.port;
    const lookup: HostLookup = async () => ['203.0.113.10'];
    try {
      const slash = fetchPublicText(`http://dealer.invalid//127.0.0.1:${port}/`, {
        timeoutMs: 500,
        lookup,
      });
      const backslash = fetchPublicText(`http://dealer.invalid/\\127.0.0.1:${port}/`, {
        timeoutMs: 500,
        lookup,
      });
      const results = await Promise.allSettled([slash, backslash]);
      assert.equal(hits, 0);
      for (const result of results) {
        assert.equal(result.status, 'rejected');
        if (result.status === 'rejected') {
          assert.ok(!(result.reason instanceof SsrfError));
        }
      }
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it('connects Node fetch to the pinned address and keeps the original host', async () => {
    const server = createServer((req, res) => {
      if (req.url === '/start') {
        res.writeHead(302, { location: '/next', connection: 'close' });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain', connection: 'close' });
      res.end(req.headers.host ?? '');
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const listening = server.address();
    assert.ok(listening && typeof listening === 'object');
    try {
      const dispatcher = createPinnedDispatcher(['127.0.0.1']);
      const next = await fetch(`http://dealer.invalid:${listening.port}/vdp`, {
        redirect: 'manual',
        dispatcher,
      } as unknown as Parameters<typeof fetch>[1]);
      assert.equal(next.status, 200);
      assert.equal(await next.text(), `dealer.invalid:${listening.port}`);
      const redirect = await fetch(`http://dealer.invalid:${listening.port}/start`, {
        redirect: 'manual',
        dispatcher,
      } as unknown as Parameters<typeof fetch>[1]);
      assert.equal(redirect.status, 302);
      assert.equal(redirect.headers.get('location'), '/next');
      await redirect.body?.cancel();
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it('pins each hop to the addresses vetted for that host', async () => {
    const lookedUp: string[] = [];
    const lookup: HostLookup = async (hostname) => {
      lookedUp.push(hostname);
      if (hostname === 'dealer.example') return ['1.1.1.1'];
      if (hostname === 'cdn.dealer.example') return ['8.8.8.8', '8.8.4.4'];
      return ['10.9.8.7'];
    };
    const pinned: Record<string, string[]> = {};
    const fetchImpl: typeof fetch = async (input, init) => {
      const host = new URL(String(input)).hostname;
      pinned[host] = await readPinned(init);
      pinned[`${host}-again`] = await readPinned(init);
      if (host === 'dealer.example') {
        return new Response(null, { status: 302, headers: { location: 'https://cdn.dealer.example/a' } });
      }
      return new Response('ok', { status: 200 });
    };
    const result = await fetchPublicText('https://dealer.example/start', {
      timeoutMs: 1_000,
      lookup,
      fetchImpl,
    });
    assert.equal(result.text, 'ok');
    assert.deepEqual(lookedUp, ['dealer.example', 'cdn.dealer.example']);
    assert.deepEqual(pinned['dealer.example'], ['1.1.1.1']);
    assert.deepEqual(pinned['dealer.example-again'], ['1.1.1.1']);
    assert.deepEqual(pinned['cdn.dealer.example'], ['8.8.8.8', '8.8.4.4']);
  });

  it('pins a literal public address without calling DNS again', async () => {
    let lookups = 0;
    const fetchImpl: typeof fetch = async (_input, init) => {
      assert.deepEqual(await readPinned(init), ['8.8.8.8']);
      return new Response('literal', { status: 200 });
    };
    const result = await fetchPublicText('https://8.8.8.8/vdp', {
      timeoutMs: 1_000,
      lookup: async () => {
        lookups += 1;
        return ['10.0.0.1'];
      },
      fetchImpl,
    });
    assert.equal(result.text, 'literal');
    assert.equal(lookups, 0);
  });
});

describe('abort timer and body cap', () => {
  it('keeps the abort timer active until the body finishes', async () => {
    const keepAlive = setTimeout(() => undefined, 2_000);
    try {
      const fetchImpl: typeof fetch = async (_input, init) => new Response(new ReadableStream({
        start(controller) {
          const timer = setTimeout(() => {
            controller.enqueue(new Uint8Array([97]));
            controller.close();
          }, 10_000);
          init?.signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            controller.error(init.signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
          }, { once: true });
        },
      }), { status: 200 });
      const started = Date.now();
      await assert.rejects(
        () => fetchPublicText('https://dealer.example/slow', {
          timeoutMs: 40,
          lookup: publicLookup,
          fetchImpl,
        }),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.equal(error.name, 'AbortError');
          return true;
        },
      );
      assert.ok(Date.now() - started < 1_000);
    } finally {
      clearTimeout(keepAlive);
    }
  });

  it('cancels the reader when the body reaches the cap exactly', async () => {
    let cancelled = false;
    const chunk = new Uint8Array(1_000);
    chunk.fill(97);
    let reads = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        reads += 1;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetchImpl: typeof fetch = async () => new Response(stream, { status: 200 });
    const result = await fetchPublicText('https://dealer.example/exact', {
      timeoutMs: 1_000,
      lookup: publicLookup,
      fetchImpl,
      maxBytes: 2_000,
    });
    assert.equal(Buffer.byteLength(result.text), 2_000);
    assert.equal(cancelled, true);
    assert.ok(reads < 4);
  });
});

describe('browser and research entry points', () => {
  it('blocks private browser targets and allows public https', async () => {
    assert.equal(await outboundUrlAllowed('http://169.254.169.254/', publicLookup), false);
    assert.equal(await outboundUrlAllowed('file:///etc/passwd', publicLookup), false);
    assert.equal(await outboundUrlAllowed('data:text/html,hi', async () => {
      throw new Error('lookup should not run');
    }), true);
    const lookedUp: string[] = [];
    assert.equal(
      await outboundUrlAllowed('https://cdn.dealer.example/app.js', async (hostname) => {
        lookedUp.push(hostname);
        return ['1.1.1.1', '192.168.0.1'];
      }),
      false,
    );
    assert.deepEqual(lookedUp, ['cdn.dealer.example']);
    assert.equal(await outboundUrlAllowed('wss://chat.dealer.example/socket', publicLookup), true);
    assert.equal(await outboundUrlAllowed('ws://169.254.169.254/', publicLookup), false);
    assert.equal(await outboundUrlAllowed('wss://10.0.0.5/socket', publicLookup), false);
    assert.equal(await outboundUrlAllowed('ws://[::1]/socket', publicLookup), false);
  });

  it('wires the research fetcher and the playwright page through the guard', async () => {
    let redirect: string | undefined;
    const page = await createHttpFetcher(1_000, {
      lookup: publicLookup,
      fetchImpl: async (_input, init) => {
        redirect = init?.redirect;
        return new Response('<html>dealer</html>', { status: 200 });
      },
    })('https://www.example-motors.test/inventory/civic');
    assert.equal(redirect, 'manual');
    assert.equal(page.status, 200);
    assert.match(page.html, /dealer/);

    const playwright = readFileSync(path.join(__dirname, '../src/chat/playwright-page.ts'), 'utf8');
    const goto = playwright.slice(playwright.indexOf('async goto'), playwright.indexOf('httpStatus'));
    assert.ok(goto.indexOf('assertPublicResolution') < goto.indexOf('page.goto'));
    assert.match(playwright, /serviceWorkers: 'block'/);
    assert.match(playwright, /routeWebSocket\(/);
    assert.match(playwright, /outboundUrlAllowed/);
    assert.match(playwright, /connectToServer\(\)/);
    assert.match(playwright, /page\.route\('\*\*\/\*'/);
    assert.match(playwright, /maxRedirects: 0/);
    assert.match(playwright, /assertPublicUrl/);
    assert.match(playwright, /guardPlaywrightRoute/);
    assert.match(playwright, /BROWSER_FETCH_TIMEOUT_MS/);
    assert.match(playwright, /MAX_RESPONSE_BYTES/);
    assert.match(playwright, /route\.abort\('blockedbyclient'\)/);
    assert.match(playwright, /route\.fulfill\(/);
    assert.equal(playwright.includes('route.fulfill({ response })'), false);
    assert.equal(playwright.includes('guardFetchPause'), false);
    assert.match(playwright, /resourceType\(\) === 'websocket'/);
    assert.match(playwright, /route\.continue\(\)/);
    const websocket = playwright.slice(playwright.indexOf('guardWebSocket'), playwright.indexOf('httpStatus'));
    assert.ok(websocket.indexOf('outboundUrlAllowed') < websocket.indexOf('connectToServer'));
    assert.match(websocket, /ws\.close/);

    const job = readFileSync(path.join(__dirname, '../src/research/job.ts'), 'utf8');
    assert.match(job, /fetchPublicText/);
    assert.equal(job.includes("redirect: 'follow'"), false);
    const urls = readFileSync(path.join(__dirname, '../src/research/urls.ts'), 'utf8');
    assert.match(urls, /assertPublicHostname/);
  });
});
