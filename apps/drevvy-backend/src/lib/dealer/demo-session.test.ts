import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { DEMO_ROOFTOPS } from './demo-org';

import {
  demoSessionSecret,
  isDemoDeskAllowed,
  openDemoDealerSession,
  readDemoAcceptance,
  sealDemoDealerSession,
} from './demo-session';

const SECRET = 'test-demo-session-secret';
const NOW = Date.parse('2026-10-28T16:00:00.000Z');
const HERE = dirname(fileURLToPath(import.meta.url));

test('demo desk is off in production and does not reuse another secret', () => {
  assert.equal(isDemoDeskAllowed({ NODE_ENV: 'development' }), true);
  assert.equal(isDemoDeskAllowed({ NODE_ENV: 'test' }), true);
  assert.equal(isDemoDeskAllowed({ NODE_ENV: 'production', VERCEL_ENV: 'preview' }), true);
  assert.equal(isDemoDeskAllowed({}), false);
  assert.equal(isDemoDeskAllowed({ NODE_ENV: undefined }), false);
  assert.equal(isDemoDeskAllowed({ NODE_ENV: '' }), false);
  assert.equal(isDemoDeskAllowed({ NODE_ENV: '   ' }), false);
  assert.equal(isDemoDeskAllowed({ VERCEL_ENV: 'preview' }), false);
  assert.equal(isDemoDeskAllowed({ VERCEL_ENV: 'development' }), false);
  assert.equal(isDemoDeskAllowed({ VERCEL_ENV: 'production' }), false);
  assert.equal(isDemoDeskAllowed({ NODE_ENV: 'production' }), false);
  assert.equal(isDemoDeskAllowed({ NODE_ENV: 'production', VERCEL_ENV: 'production' }), false);
  assert.equal(isDemoDeskAllowed({ NODE_ENV: 'development', VERCEL_ENV: 'production' }), false);

  assert.equal(demoSessionSecret({}), null);
  assert.equal(demoSessionSecret({ DEMO_DESK_SECRET: 'short' }), null);
  assert.equal(demoSessionSecret({ CRON_SECRET: SECRET }), null);
  assert.equal(demoSessionSecret({ SUPABASE_JWT_SECRET: SECRET }), null);
  assert.equal(demoSessionSecret({ DEMO_DESK_SECRET: SECRET }), null);
  assert.equal(
    demoSessionSecret({ DEMO_DESK_SECRET: SECRET, NODE_ENV: 'test', CRON_SECRET: 'other-secret-value' }),
    SECRET,
  );
  assert.equal(demoSessionSecret({ DEMO_DESK_SECRET: SECRET, VERCEL_ENV: 'production' }), null);
  assert.equal(demoSessionSecret({ DEMO_DESK_SECRET: SECRET, NODE_ENV: 'production' }), null);
  assert.equal(
    demoSessionSecret({ DEMO_DESK_SECRET: SECRET, NODE_ENV: 'production', VERCEL_ENV: 'preview' }),
    SECRET,
  );

  const source = readFileSync(join(HERE, 'demo-session.ts'), 'utf8');
  assert.equal(source.includes('SUPABASE_JWT_SECRET'), false);
  assert.equal(source.includes('CRON_SECRET'), false);
  assert.match(source, /DEMO_DESK_SECRET/);

  const session = readFileSync(join(HERE, 'session.ts'), 'utf8');
  const pageSession = session.slice(
    session.indexOf('export async function loadDealerPageSession'),
    session.indexOf('export async function requireDealerPageSession'),
  );
  assert.match(pageSession, /isDemoDeskAllowed\(\)/);
  assert.match(pageSession, /if \(!isDemoDeskAllowed\(\)\) return null/);

  const actions = readFileSync(join(HERE, '../../app/dealer/demo-actions.ts'), 'utf8');
  const accept = actions.slice(
    actions.indexOf('export async function acceptDemoOnboarding'),
    actions.indexOf('export async function signOutDealer'),
  );
  assert.match(accept, /isDemoDeskAllowed\(\)/);
  const gate = accept.indexOf('isDemoDeskAllowed');
  const issued = accept.indexOf('DEMO_DEALER_COOKIE');
  assert.ok(gate >= 0 && issued > gate);
});

test('demo session cookie round-trips and rejects tampering', () => {
  assert.equal(demoSessionSecret({}), null);
  assert.equal(demoSessionSecret({ CRON_SECRET: 'short' }), null);
  assert.equal(demoSessionSecret({ SUPABASE_JWT_SECRET: SECRET }), null);
  assert.equal(demoSessionSecret({ DEMO_DESK_SECRET: SECRET }), null);
  assert.equal(demoSessionSecret({ DEMO_DESK_SECRET: SECRET, NODE_ENV: 'test' }), SECRET);

  const token = sealDemoDealerSession(SECRET, NOW);
  const session = openDemoDealerSession(token, SECRET, NOW + 1000);
  assert.equal(session?.source, 'demo');
  assert.equal(session?.email, 'derek@lakesidehonda.com');
  assert.equal(session?.role, 'owner_gm');

  assert.equal(openDemoDealerSession(token, SECRET, NOW + 13 * 60 * 60 * 1000), null);
  assert.equal(openDemoDealerSession(token, 'another-secret-value', NOW), null);
  assert.equal(openDemoDealerSession(`${token}x`, SECRET, NOW), null);
  assert.equal(openDemoDealerSession('not-a-token', SECRET, NOW), null);
  assert.equal(openDemoDealerSession(undefined, SECRET, NOW), null);
});

test('a signed cookie cannot grant a live membership or a real rooftop', () => {
  const body = Buffer.from(JSON.stringify({
    v: 1,
    exp: NOW + 60_000,
    userId: 'real-user',
    source: 'live',
    email: 'owner@real-dealer.com',
    role: 'owner_gm',
    rooftops: [{ id: '11111111-1111-4111-8111-111111111111', role: 'owner_gm' }],
    acceptance: {
      fixture: true,
      legalAcceptance: false,
      liveWrite: false,
      persistence: 'isolated-demo',
      termsVersion: 'v2026.10',
      acceptor: 'demo-derek-patel',
      chargedCents: 0,
      rooftopIds: ['lakeside', '11111111-1111-4111-8111-111111111111'],
      commitments: ['message-only', 'itemized-otd'],
      acceptedAt: '2026-11-05T22:00:00.000Z',
      email: 'owner@real-dealer.com',
    },
  }), 'utf8').toString('base64url');
  const token = `${body}.${createHmac('sha256', SECRET).update(body).digest('base64url')}`;
  const session = openDemoDealerSession(token, SECRET, NOW);
  assert.equal(session?.source, 'demo');
  assert.equal(session?.userId, 'demo-derek-patel');
  assert.equal(session?.email, 'derek@lakesidehonda.com');
  assert.deepEqual(session?.rooftops.map((rooftop) => rooftop.id), DEMO_ROOFTOPS.map((rooftop) => rooftop.id));
  const acceptance = readDemoAcceptance(token, SECRET, NOW);
  assert.deepEqual(acceptance?.rooftopIds, ['lakeside']);
  assert.equal(acceptance?.legalAcceptance, false);
  assert.equal(JSON.stringify(acceptance).includes('real-dealer'), false);
  assert.equal(JSON.stringify(acceptance).includes('11111111'), false);

  const legalBody = Buffer.from(JSON.stringify({
    v: 1,
    exp: NOW + 60_000,
    acceptance: {
      fixture: true,
      legalAcceptance: true,
      liveWrite: true,
      persistence: 'isolated-demo',
      termsVersion: 'v2026.10',
      acceptor: 'demo-derek-patel',
      chargedCents: 0,
      rooftopIds: ['lakeside'],
      commitments: ['message-only', 'itemized-otd'],
    },
  }), 'utf8').toString('base64url');
  const legal = `${legalBody}.${createHmac('sha256', SECRET).update(legalBody).digest('base64url')}`;
  assert.equal(readDemoAcceptance(legal, SECRET, NOW), null);
  assert.equal(openDemoDealerSession(legal, SECRET, NOW)?.source, 'demo');
  assert.equal(openDemoDealerSession(legal, SECRET, NOW)?.userId, 'demo-derek-patel');
});
