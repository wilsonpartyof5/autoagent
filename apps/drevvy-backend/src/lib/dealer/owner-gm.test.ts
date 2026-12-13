import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { errorStatus } from './mock';
import { authorizeBilling, authorizeMarkSold } from './rooftop-auth';
import { sessionFromUser } from './session';

const HERE = dirname(fileURLToPath(import.meta.url));

function mixedSession() {
  return sessionFromUser(
    { id: 'user-1', email: 'gm@example.com' },
    [
      { id: 'roof-a', name: 'Rooftop A', role: 'owner_gm' },
      { id: 'roof-b', name: 'Rooftop B', role: 'salesperson' },
    ],
  );
}

test('billing and mark-sold use the rooftop role, not the highest role', async () => {
  const session = mixedSession();
  assert.equal(session.role, 'owner_gm');

  const deniedBilling = authorizeBilling(
    session,
    'https://desk.local/api/dealer/v1/billing?rooftopId=roof-b',
  );
  assert.equal(deniedBilling.ok, false);
  if (deniedBilling.ok) return;
  assert.equal(deniedBilling.response.status, 403);
  assert.equal((await deniedBilling.response.json()).error, 'forbidden');

  const allowedBilling = authorizeBilling(
    session,
    'https://desk.local/api/dealer/v1/billing?rooftopId=roof-a',
  );
  assert.equal(allowedBilling.ok, true);
  if (!allowedBilling.ok) return;
  assert.deepEqual(allowedBilling.rooftopIds, ['roof-a']);

  const ownedOnly = authorizeBilling(session, 'https://desk.local/api/dealer/v1/billing');
  assert.equal(ownedOnly.ok, true);
  if (!ownedOnly.ok) return;
  assert.deepEqual(ownedOnly.rooftopIds, ['roof-a']);

  const deniedSold = authorizeMarkSold(session, 'roof-b');
  assert.equal(deniedSold?.status, 403);
  assert.equal((await deniedSold?.json())?.error, 'forbidden');
  assert.equal(authorizeMarkSold(session, 'roof-a'), null);
  assert.equal(errorStatus('forbidden'), 403);

  const salesperson = sessionFromUser(
    { id: 'user-2', email: 'sales@example.com' },
    [{ id: 'roof-b', name: 'Rooftop B', role: 'salesperson' }],
  );
  const noBilling = authorizeBilling(salesperson, 'https://desk.local/api/dealer/v1/billing');
  assert.equal(noBilling.ok, false);
  if (noBilling.ok) return;
  assert.equal(noBilling.response.status, 403);

  const billingRoute = readFileSync(join(HERE, '../../app/api/dealer/v1/billing/route.ts'), 'utf8');
  assert.match(billingRoute, /authorizeBilling\(session, request\.url\)/);
  assert.match(billingRoute, /gate\.rooftopIds/);
  assert.match(billingRoute, /\{\s*fresh:\s*true\s*\}/);
  assert.equal(billingRoute.includes('session.role'), false);

  const soldRoute = readFileSync(join(HERE, '../../app/api/dealer/v1/leads/[leadId]/sold/route.ts'), 'utf8');
  assert.match(soldRoute, /forbiddenRooftopResponse\(\)/);
  assert.match(soldRoute, /liveBilling\(session, \[result\.data\.rooftopId\]\)/);
  assert.match(soldRoute, /\{\s*fresh:\s*true\s*\}/);
  assert.equal(soldRoute.includes('session.role'), false);

  const store = readFileSync(join(HERE, 'live-store.ts'), 'utf8');
  const mark = store.slice(store.indexOf('export async function markLiveSold'), store.indexOf('export function parseInboxFilter'));
  assert.match(mark, /ownerGmOnRooftop\(session, conversation\.rooftopId\)/);
  assert.match(mark, /fail\('forbidden'\)/);
});
