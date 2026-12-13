import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { NextRequest } from 'next/server';

import { deskSurfaceAllowed, isExactAdminHost, middleware, requestHostname } from '../../middleware';

const HERE = dirname(fileURLToPath(import.meta.url));

test('admin host match is the exact desk hostname', () => {
  assert.equal(requestHostname('Admin.Drevvy.com:443'), 'admin.drevvy.com');
  assert.equal(requestHostname('admin.drevvy.com.'), 'admin.drevvy.com');
  assert.equal(requestHostname('[::1]:3000'), '::1');
  assert.equal(requestHostname('[::1]'), '::1');
  assert.equal(requestHostname('[2001:db8::1]:443'), '2001:db8::1');
  assert.equal(requestHostname('[::ffff:127.0.0.1]:80'), '::ffff:127.0.0.1');
  assert.equal(requestHostname('[admin.drevvy.com]'), '[admin.drevvy.com]');
  assert.equal(requestHostname('[admin.drevvy.com]:443'), '[admin.drevvy.com]:443');
  assert.equal(requestHostname('[127.0.0.1]'), '[127.0.0.1]');
  assert.equal(isExactAdminHost('[admin.drevvy.com]'), false);
  assert.equal(isExactAdminHost('[admin.drevvy.com]:443'), false);
  assert.equal(isExactAdminHost('admin.drevvy.com'), true);
  assert.equal(isExactAdminHost('admin.drevvy.com:443'), true);
  assert.equal(isExactAdminHost('admin.evil.com'), false);
  assert.equal(isExactAdminHost('notadmin.drevvy.com'), false);
  assert.equal(isExactAdminHost('admin.drevvy.com.evil.com'), false);
  assert.equal(isExactAdminHost('drevvy.com'), false);
  assert.equal(isExactAdminHost('www.drevvy.com'), false);
  assert.equal(isExactAdminHost('api.drevvy.com'), false);
});

test('desk surfaces stay off marketing and API hosts', () => {
  const production = { NODE_ENV: 'production', VERCEL_ENV: 'production' };
  const preview = { NODE_ENV: 'production', VERCEL_ENV: 'preview' };
  const development = { NODE_ENV: 'development' };

  for (const host of ['drevvy.com', 'www.drevvy.com', 'api.drevvy.com', 'admin.evil.com', '[admin.drevvy.com]', '[admin.drevvy.com]:443']) {
    assert.equal(deskSurfaceAllowed(host, production), false, host);
    assert.equal(deskSurfaceAllowed(host, preview), false, host);
    assert.equal(deskSurfaceAllowed(host, development), false, host);
  }

  assert.equal(deskSurfaceAllowed('admin.drevvy.com', production), true);
  assert.equal(deskSurfaceAllowed('localhost:3000', development), true);
  assert.equal(deskSurfaceAllowed('127.0.0.1:3000', development), true);
  assert.equal(deskSurfaceAllowed('[::1]:3000', development), true);
  assert.equal(deskSurfaceAllowed('localhost:3000', production), false);
  assert.equal(deskSurfaceAllowed('autoagent-git-feature.vercel.app', preview), true);
  assert.equal(deskSurfaceAllowed('autoagent.vercel.app', production), false);
  assert.equal(deskSurfaceAllowed('autoagent.vercel.app', { NODE_ENV: 'production' }), false);
  assert.equal(deskSurfaceAllowed('vercel.app', preview), false);
});

function deskRequest(url: string, host: string) {
  return middleware(new NextRequest(url, { headers: { host } }));
}

test('middleware blocks admin and dealer pages on public hosts and leaves dev hosts alone', async () => {
  const blockedDealer = await deskRequest('https://www.drevvy.com/dealer/inbox', 'www.drevvy.com');
  assert.equal(blockedDealer.status, 404);
  const blockedAdmin = await deskRequest('https://api.drevvy.com/admin', 'api.drevvy.com');
  assert.equal(blockedAdmin.status, 404);
  const blockedApex = await deskRequest('https://drevvy.com/dealer', 'drevvy.com');
  assert.equal(blockedApex.status, 404);
  const spoofed = await deskRequest('https://admin.drevvy.com.evil.com/admin/ops', 'admin.drevvy.com.evil.com');
  assert.equal(spoofed.status, 404);

  const env = process.env as Record<string, string | undefined>;
  const previousNode = env.NODE_ENV;
  const previousVercel = env.VERCEL_ENV;
  try {
    env.NODE_ENV = 'development';
    delete env.VERCEL_ENV;
    const localDealer = await deskRequest('http://127.0.0.1:3000/dealer/login', '127.0.0.1:3000');
    assert.equal(localDealer.status, 200);
    env.NODE_ENV = 'production';
    env.VERCEL_ENV = 'preview';
    const previewDealer = await deskRequest(
      'https://autoagent-git-feature.vercel.app/dealer/onboarding/terms',
      'autoagent-git-feature.vercel.app',
    );
    assert.equal(previewDealer.status, 200);
    env.VERCEL_ENV = 'production';
    const productionLocal = await deskRequest('http://127.0.0.1:3000/dealer/login', '127.0.0.1:3000');
    assert.equal(productionLocal.status, 404);
    const productionDesk = await deskRequest('https://admin.drevvy.com/dealer/inbox', 'admin.drevvy.com');
    assert.equal(productionDesk.status, 200);
    const productionPreviewHost = await deskRequest(
      'https://autoagent.vercel.app/admin',
      'autoagent.vercel.app',
    );
    assert.equal(productionPreviewHost.status, 404);
  } finally {
    if (previousNode === undefined) delete env.NODE_ENV;
    else env.NODE_ENV = previousNode;
    if (previousVercel === undefined) delete env.VERCEL_ENV;
    else env.VERCEL_ENV = previousVercel;
  }

  const source = readFileSync(join(HERE, '../../middleware.ts'), 'utf8');
  assert.equal(source.includes('Math.random'), false);
  assert.match(source, /crypto\.randomUUID\(\)/);
  assert.equal(source.includes("host.startsWith('admin.')"), false);
  assert.equal(source.includes("host.includes('admin.')"), false);
});
