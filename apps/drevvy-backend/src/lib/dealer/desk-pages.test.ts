import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { demoDealerSession } from './demo-session';
import {
  demoRooftopTable,
  deskMode,
  liveRooftops,
  resolveGlassRooftops,
  showsPlaceholderCard,
  teamMembers,
} from './desk-pages';
import { sessionFromUser } from './session';

const HERE = dirname(fileURLToPath(import.meta.url));
const FAKE = ['Maya', 'Derek', 'Lena', 'Chris', 'Tasha', 'Omar', 'Lakeside', 'Midtown', 'Airport', '4242'];

test('a live account lists the signed-in person and real rooftops only', () => {
  const session = sessionFromUser(
    { id: 'user-qa', email: 'qa.glass@drevvy.com' },
    [{ id: 'roof-qa', name: 'QA Glass Desk', role: 'gm' }],
  );
  assert.equal(deskMode(session), 'live');
  const team = teamMembers(session);
  assert.deepEqual(team, [{
    name: 'Qa',
    role: 'GM / General Manager',
    rooftops: 'QA Glass Desk',
    status: 'Signed in',
  }]);
  assert.deepEqual(liveRooftops(session), [{
    id: 'roof-qa',
    name: 'QA Glass Desk',
    role: 'GM / General Manager',
  }]);
  const packed = JSON.stringify({ team, rooftops: liveRooftops(session) });
  for (const token of FAKE) {
    assert.equal(packed.includes(token), false, token);
  }
  assert.equal(showsPlaceholderCard({ source: 'live', paymentMethod: null }), false);
  assert.equal(showsPlaceholderCard({
    source: 'live',
    paymentMethod: { placeholder: true },
  }), false);
});

test('demo and unauthenticated preview keep labelled fixture rows', () => {
  assert.equal(deskMode(null), 'demo');
  assert.equal(deskMode(demoDealerSession()), 'demo');
  assert.equal(teamMembers(null).some((row) => row.name === 'Maya R.'), true);
  assert.equal(demoRooftopTable().groupName, 'Lakeside Auto Group');
  assert.equal(demoRooftopTable().rows.some((row) => row.name === 'Lakeside Honda'), true);
  assert.equal(showsPlaceholderCard({
    source: 'mock',
    paymentMethod: { placeholder: true },
  }), true);
  assert.equal(showsPlaceholderCard({ source: 'mock', paymentMethod: null }), false);
});

test('the rooftop switcher does not invent demo stores for a live account', () => {
  const live = [{ id: 'roof-qa', name: 'QA Glass Desk' }];
  assert.deepEqual(resolveGlassRooftops(live, false), live);
  assert.deepEqual(resolveGlassRooftops(live, true), live);
  assert.deepEqual(resolveGlassRooftops([], false), []);
  assert.deepEqual(resolveGlassRooftops(undefined, false), []);
  assert.equal(
    resolveGlassRooftops([], true).some((row) => row.name === 'Lakeside Honda'),
    true,
  );
});

test('live management pages do not render the fixture constants', () => {
  const team = readFileSync(join(HERE, '../../app/dealer/(desk)/team/page.tsx'), 'utf8');
  const rooftops = readFileSync(join(HERE, '../../app/dealer/(desk)/rooftops/page.tsx'), 'utf8');
  const roles = readFileSync(join(HERE, '../../app/dealer/(desk)/roles/page.tsx'), 'utf8');
  const settings = readFileSync(join(HERE, '../../components/dealer/settings-panel.tsx'), 'utf8');
  assert.equal(team.includes('DEMO_TEAM'), false);
  assert.equal(team.includes('DEMO_ROOFTOPS'), false);
  assert.match(team, /TeamInvites/);
  assert.equal(team.includes('Send invite'), false);
  assert.equal(rooftops.includes('DEMO_ROOFTOPS'), false);
  assert.equal(rooftops.includes('DEMO_GROUP'), false);
  assert.match(rooftops, /Not connected yet/);
  assert.match(roles, /deskMode/);
  assert.match(settings, /showsPlaceholderCard/);
  assert.match(settings, /Not connected yet/);
  assert.equal(settings.includes('DEMO_TEAM'), false);
});
