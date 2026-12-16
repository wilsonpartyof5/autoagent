import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { demoDealerSession } from './demo-session';
import {
  demoRooftopTable,
  deskMode,
  LIVE_ROOFTOP_STORED_GAP,
  LIVE_SETTINGS_NAME,
  LIVE_SETTINGS_NOTIFICATIONS,
  LIVE_TEAM_READY,
  liveRooftopDetails,
  liveRooftops,
  liveTeamRoster,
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
    key: 'self',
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

test('a live roster groups coworkers and leaves their email addresses out', () => {
  const people = liveTeamRoster([
    {
      userId: 'user-rep',
      displayName: 'Rep',
      dealershipId: 'roof-b',
      dealershipName: 'South Store',
      role: 'salesperson',
    },
    {
      userId: 'user-qa',
      displayName: 'Ignored',
      dealershipId: 'roof-qa',
      dealershipName: 'QA Glass Desk',
      role: 'salesperson',
    },
    {
      userId: 'user-qa',
      displayName: 'Ignored',
      dealershipId: 'roof-b',
      dealershipName: 'South Store',
      role: 'gm',
    },
    {
      userId: 'user-rep',
      displayName: 'Rep',
      dealershipId: 'roof-qa',
      dealershipName: 'QA Glass Desk',
      role: 'gm',
    },
  ], { userId: 'user-qa', displayName: 'Qa' });
  assert.deepEqual(people, [
    {
      key: 'user-qa',
      name: 'Qa',
      role: 'GM / General Manager',
      rooftops: 'QA Glass Desk, South Store',
      status: 'Signed in',
    },
    {
      key: 'user-rep',
      name: 'Rep',
      role: 'GM / General Manager',
      rooftops: 'South Store, QA Glass Desk',
      status: 'On the account',
    },
  ]);
  const packed = JSON.stringify(people);
  assert.equal(packed.includes('@'), false);
  for (const token of FAKE) {
    assert.equal(packed.includes(token), false, token);
  }
});

test('live rooftop details keep stored website and ZIP and do not invent hours or fees', () => {
  const session = sessionFromUser(
    { id: 'user-qa', email: 'qa.glass@drevvy.com' },
    [{ id: 'roof-qa', name: 'QA Glass Desk', role: 'gm' }],
  );
  const rows = liveRooftopDetails(session, [
    { id: 'roof-other', websiteUrl: 'https://other.example', zip: '00000' },
    { id: 'roof-qa', websiteUrl: '  https://qa.example  ', zip: '  ' },
  ]);
  assert.deepEqual(rows, [{
    id: 'roof-qa',
    name: 'QA Glass Desk',
    role: 'GM / General Manager',
    website: 'https://qa.example',
    zip: null,
  }]);
  assert.equal(JSON.stringify(rows).includes('Mon'), false);
  assert.equal(JSON.stringify(rows).includes('$'), false);
  assert.match(LIVE_ROOFTOP_STORED_GAP, /Hours and doc fees are not stored/);
  assert.match(LIVE_ROOFTOP_STORED_GAP, /Inventory is not connected on this page/);
  assert.match(LIVE_SETTINGS_NAME, /not stored/);
  assert.match(LIVE_SETTINGS_NOTIFICATIONS, /Not saved/);
  assert.match(LIVE_TEAM_READY, /Email addresses are not listed here/);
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
  assert.match(rooftops, /LIVE_ROOFTOP_STORED_GAP/);
  assert.equal(rooftops.includes('Not connected yet'), false);
  assert.match(rooftops, /Not stored/);
  assert.match(roles, /deskMode/);
  assert.match(roles, /href="\/dealer\/team"/);
  assert.match(roles, /Team page/);
  assert.equal(/not connected/i.test(roles), false);
  assert.match(team, /loadLiveTeamRoster/);
  assert.match(settings, /showsPlaceholderCard/);
  assert.match(settings, /Not connected yet/);
  assert.match(settings, /LIVE_SETTINGS_NAME/);
  assert.match(settings, /LIVE_SETTINGS_NOTIFICATIONS/);
  assert.match(settings, /disabled=\{live\}/);
  assert.equal(settings.includes('for this page only'), false);
  assert.equal(settings.includes('DEMO_TEAM'), false);
});
