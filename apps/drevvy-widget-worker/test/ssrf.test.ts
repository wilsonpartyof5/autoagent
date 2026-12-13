import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import { createHttpFetcher } from '../src/research/job';
import { assertDealerPageUrl } from '../src/research/urls';
import {
  SsrfError,
  assertPageFetchUrl,
  assertPublicResolution,
  fetchPublicText,
  isBlockedAddress,
  outboundUrlAllowed,
  type HostLookup,
} from '../src/net/ssrf';

const publicLookup: HostLookup = async () => ['8.8.8.8'];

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
    ];
    for (const address of blocked) {
      assert.equal(isBlockedAddress(address), true, address);
    }
    const allowed = ['8.8.8.8', '1.1.1.1', '172.15.0.1', '172.32.0.1', '100.63.255.255', '100.128.0.1', 'fec0::1', '2001:4860:4860::8888'];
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
    assert.match(playwright, /page\.route\('\*\*\/\*'/);
    assert.match(playwright, /outboundUrlAllowed/);
    assert.match(playwright, /route\.abort\('blockedbyclient'\)/);

    const job = readFileSync(path.join(__dirname, '../src/research/job.ts'), 'utf8');
    assert.match(job, /fetchPublicText/);
    assert.equal(job.includes("redirect: 'follow'"), false);
    const urls = readFileSync(path.join(__dirname, '../src/research/urls.ts'), 'utf8');
    assert.match(urls, /assertPublicHostname/);
  });
});
