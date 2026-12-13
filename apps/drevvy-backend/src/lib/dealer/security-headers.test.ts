import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const HERE = dirname(fileURLToPath(import.meta.url));

type Header = { key: string; value: string };
type HeaderRule = { source: string; headers: Header[] };

test('security headers hide the framework banner and frame the desk', async () => {
  const config = require(join(HERE, '../../../next.config.js')) as {
    poweredByHeader?: boolean;
    headers: () => Promise<HeaderRule[]>;
  };
  assert.equal(config.poweredByHeader, false);
  const rules = await config.headers();
  const all = rules.find((rule) => rule.source === '/:path*');
  assert.ok(all);
  const values = Object.fromEntries(all.headers.map((header) => [header.key, header.value]));
  assert.equal(values['X-Content-Type-Options'], 'nosniff');
  assert.equal(values['Referrer-Policy'], 'strict-origin-when-cross-origin');
  assert.equal(values['Permissions-Policy'], 'camera=(), microphone=(), geolocation=()');
  assert.equal(values['Strict-Transport-Security'], 'max-age=63072000; includeSubDomains');

  for (const source of ['/dealer', '/dealer/:path*', '/admin', '/admin/:path*']) {
    const rule = rules.find((item) => item.source === source);
    assert.ok(rule, source);
    const desk = Object.fromEntries(rule.headers.map((header) => [header.key, header.value]));
    assert.equal(desk['X-Frame-Options'], 'DENY', source);
    assert.match(desk['Content-Security-Policy'], /frame-ancestors 'none'/, source);
    assert.match(desk['Content-Security-Policy'], /script-src 'self' 'unsafe-inline' 'unsafe-eval'/, source);
    assert.match(desk['Content-Security-Policy'], /style-src 'self' 'unsafe-inline'/, source);
  }
});
