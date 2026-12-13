import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  dealerDisplayName,
  dealerInitials,
  dealerPreviewEnabled,
  highestDealerRole,
  dealerRooftopApiAllowed,
  isLiveDealerSession,
  mapDealerRole,
  pageSessionDecision,
  platformAdminWithoutRooftop,
  sessionFromUser,
  sessionRooftopIds,
} from './session';
import { dealerHomePath } from './dealer-home';
import { demoDealerSession } from './demo-session';

const HERE = dirname(fileURLToPath(import.meta.url));

test('dealer preview is off in production even with ADMIN_PREVIEW', () => {
  assert.equal(dealerPreviewEnabled({ NODE_ENV: 'production', ADMIN_PREVIEW: '1' }), false);
  assert.equal(dealerPreviewEnabled({ NODE_ENV: 'development', ADMIN_PREVIEW: '1' }), true);
  assert.equal(dealerPreviewEnabled({ NODE_ENV: 'development', DEALER_PREVIEW: '1' }), true);
  assert.equal(dealerPreviewEnabled({ NODE_ENV: 'development' }), false);
});

test('membership roles map onto the six canonical rooftop roles', () => {
  assert.equal(mapDealerRole('owner'), 'owner');
  assert.equal(mapDealerRole('GM'), 'gm');
  assert.equal(mapDealerRole('owner/gm'), 'gm');
  assert.equal(mapDealerRole('owner_gm'), 'gm');
  assert.equal(mapDealerRole('sales_manager'), 'gsm');
  assert.equal(mapDealerRole('bdc'), 'internet_rep');
  assert.equal(mapDealerRole('bdc_manager'), 'internet_lead');
  assert.equal(mapDealerRole('salesperson'), 'salesperson');
  assert.equal(highestDealerRole(['salesperson', 'gm', 'internet_rep']), 'gm');
  assert.equal(highestDealerRole(['salesperson', 'owner']), 'owner');
});

test('session rooftop filter stays inside memberships', () => {
  const session = sessionFromUser(
    { id: 'user-1', email: 'maya@lakesidehonda.com' },
    [
      { id: 'roof-a', name: 'Lakeside Honda', role: 'owner' },
      { id: 'roof-b', name: 'Midtown Toyota', role: 'gm' },
    ],
  );
  assert.equal(session.role, 'owner');
  assert.equal(session.source, 'live');
  assert.equal(session.canSwitchAllRooftops, true);
  assert.equal(session.displayName, 'Maya');
  assert.equal(session.initials, 'MA');
  assert.deepEqual(sessionRooftopIds(session, 'all'), ['roof-a', 'roof-b']);
  assert.deepEqual(sessionRooftopIds(session, 'roof-a'), ['roof-a']);
  assert.deepEqual(sessionRooftopIds(session, 'missing'), []);
});

test('display names do not leak an email domain', () => {
  assert.equal(dealerDisplayName('derek.patel@store.com'), 'Derek');
  assert.equal(dealerInitials('Maya R.', 'maya@lakesidehonda.com'), 'MR');
  assert.equal(dealerInitials('Maya', 'maya@lakesidehonda.com'), 'MA');
});

test('demo desk session opens the pages and live membership still wins', () => {
  const live = sessionFromUser(
    { id: 'user-1', email: 'dustin@drevvy.com' },
    [{ id: 'roof-live', name: 'Live Rooftop', role: 'salesperson' }],
  );
  const demo = demoDealerSession();
  assert.equal(demo.source, 'demo');
  assert.equal(demo.displayName, 'Derek Patel');
  assert.deepEqual(demo.rooftops.map((rooftop) => rooftop.id), ['lakeside', 'midtown', 'airport']);
  assert.equal(isLiveDealerSession(demo), false);
  assert.equal(demo.platformAdmin, false);
  assert.equal(isLiveDealerSession(live), true);
  assert.equal(live.platformAdmin, false);

  const withLive = pageSessionDecision(live, demo, false);
  assert.equal(withLive.redirectToLogin, false);
  assert.equal(withLive.session?.source, 'live');
  assert.equal(withLive.session?.userId, 'user-1');

  const demoOnly = pageSessionDecision(null, demo, false);
  assert.equal(demoOnly.redirectToLogin, false);
  assert.equal(demoOnly.session?.source, 'demo');

  const signedOut = pageSessionDecision(null, null, false);
  assert.equal(signedOut.redirectToLogin, true);
  assert.equal(signedOut.session, null);

  const preview = pageSessionDecision(null, null, true);
  assert.equal(preview.redirectToLogin, false);
  assert.equal(preview.session, null);
});

test('a platform admin with no rooftop opens global messaging, not the per-dealer API', () => {
  const admin = sessionFromUser({ id: 'fixture-admin', email: '' }, [], true);
  assert.equal(admin.platformAdmin, true);
  assert.equal(admin.source, 'live');
  assert.equal(admin.rooftops.length, 0);
  assert.equal(platformAdminWithoutRooftop(admin), true);
  assert.equal(dealerRooftopApiAllowed(admin), false);
  assert.equal(dealerHomePath(admin), '/dealer/global');

  const dealer = sessionFromUser(
    { id: 'fixture-dealer', email: '' },
    [{ id: 'roof-1', name: 'North Motors', role: 'salesperson' }],
    false,
  );
  assert.equal(dealer.platformAdmin, false);
  assert.equal(platformAdminWithoutRooftop(dealer), false);
  assert.equal(dealerRooftopApiAllowed(dealer), true);
  assert.equal(dealerHomePath(dealer), '/dealer/inbox');

  const both = sessionFromUser(
    { id: 'fixture-admin', email: '' },
    [{ id: 'roof-1', name: 'North Motors', role: 'owner' }],
    true,
  );
  assert.equal(both.platformAdmin, true);
  assert.equal(dealerRooftopApiAllowed(both), true);
  assert.equal(dealerHomePath(both), '/dealer/inbox');
  assert.equal(platformAdminWithoutRooftop(null), false);
});

test('dealer API routes use requireDealerApi and never requireAdmin', () => {
  const routeFiles = [
    '../../app/api/dealer/v1/inbox/route.ts',
    '../../app/api/dealer/v1/analytics/route.ts',
    '../../app/api/dealer/v1/billing/route.ts',
    '../../app/api/dealer/v1/leads/[leadId]/route.ts',
    '../../app/api/dealer/v1/leads/[leadId]/messages/route.ts',
    '../../app/api/dealer/v1/leads/[leadId]/numbers/route.ts',
    '../../app/api/dealer/v1/leads/[leadId]/sold/route.ts',
  ];
  for (const file of routeFiles) {
    const source = readFileSync(join(HERE, file), 'utf8');
    assert.match(source, /withDealerApi|requireDealerApi/, file);
    assert.equal(source.includes('requireAdmin'), false, file);
    assert.equal(source.includes('telnyx'), false, file);
  }

  const sessionRoute = readFileSync(join(HERE, '../../app/api/dealer/v1/session/route.ts'), 'utf8');
  assert.match(sessionRoute, /requireDeskSession/);
  assert.equal(sessionRoute.includes('requireAdmin'), false);
  assert.equal(sessionRoute.includes('withDealerApi'), false);
  assert.equal(sessionRoute.includes('ADMIN_EMAILS'), false);

  const sessionSource = readFileSync(join(HERE, 'session.ts'), 'utf8');
  const apiStart = sessionSource.indexOf('export async function requireDealerApi');
  const apiEnd = sessionSource.indexOf('export function dealerAuthErrorResponse');
  const api = sessionSource.slice(apiStart, apiEnd);
  assert.equal(api.includes('DEMO_DEALER_COOKIE'), false);
  assert.equal(api.includes('openDemoDealerSession'), false);
  assert.equal(api.includes('loadDemoDealerSession'), false);

  const desk = readFileSync(join(HERE, 'desk-data.ts'), 'utf8');
  const inbox = desk.slice(desk.indexOf('export async function loadDeskInbox'), desk.indexOf('export async function loadDeskConversation'));
  assert.ok(inbox.indexOf('isLiveDealerSession') >= 0);
  assert.ok(inbox.indexOf('isLiveDealerSession') < inbox.indexOf('threadFixtureEnabled'));
  assert.ok(inbox.indexOf('rooftops.length === 0') >= 0);
  assert.ok(inbox.indexOf('rooftops.length === 0') < inbox.indexOf('allInboxItems'));
});
