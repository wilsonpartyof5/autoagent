import assert from 'node:assert/strict';
import test from 'node:test';

import type { SupabaseClient } from '@supabase/supabase-js';

import { handleRevenueCatWebhook, recordRevenueCatDelivery } from './revenuecat-webhook-handler';

const USER = '11111111-1111-4111-8111-111111111111';

type AuditRow = Record<string, unknown>;

function auditClient(options?: {
  grant?: boolean;
  reverse?: { reversed: boolean; alreadyReversed: boolean };
  failAudit?: boolean;
}) {
  const rows = new Map<string, AuditRow>();
  const client = {
    from(table: string) {
      if (table === 'shopper_credits') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: null, error: null }),
            }),
          }),
        };
      }
      if (table !== 'drevvy_revenuecat_events') {
        throw new Error(`unexpected table ${table}`);
      }
      return {
        upsert: async (row: AuditRow) => {
          if (options?.failAudit) return { error: { code: '57014', message: 'canceling statement' } };
          const id = String(row.rc_event_id);
          const previous = rows.get(id);
          rows.set(id, previous ? { ...previous, ...row, received_at: previous.received_at } : { ...row, received_at: 'first' });
          return { error: null };
        },
      };
    },
    rpc: async (name: string) => {
      if (name === 'purchase_credits_atomic' && options?.grant !== false) {
        return {
          data: [{
            granted: true,
            already_granted: false,
            balance: 5,
            lifetime_purchased: 5,
            lifetime_used: 0,
            lifetime_refunded: 0,
            already_granted_elsewhere: false,
          }],
          error: null,
        };
      }
      if (name === 'reverse_purchase_atomic') {
        const reversed = options?.reverse?.reversed === true;
        return {
          data: [{
            reversed,
            already_reversed: options?.reverse?.alreadyReversed === true,
            balance: reversed ? 0 : 5,
            lifetime_purchased: 5,
            lifetime_used: 0,
            lifetime_refunded: reversed ? 5 : 0,
          }],
          error: null,
        };
      }
      return { data: null, error: { message: 'unknown rpc' } };
    },
  };
  return { client: client as unknown as SupabaseClient, rows };
}

function productionPurchase() {
  return new Response(JSON.stringify({
    subscriber: {
      non_subscriptions: {
        drevvy_keys_5: [{
          id: 'rc_purchase_1',
          store_transaction_id: 'txn_audit',
          is_sandbox: false,
          store: 'app_store',
          period_type: 'normal',
        }],
      },
    },
  }), { status: 200 });
}

function request(event: Record<string, unknown>, authorization = 'secret'): Request {
  return new Request('http://localhost/api/webhooks/revenuecat', {
    method: 'POST',
    headers: { authorization, 'content-type': 'application/json' },
    body: JSON.stringify({ event }),
  });
}

test('an authenticated webhook stores one audit row and a repeat keeps that event id', async () => {
  const { client, rows } = auditClient();
  const event = {
    id: 'evt_audit_1',
    type: 'NON_RENEWING_PURCHASE',
    app_user_id: USER,
    product_id: 'drevvy_keys_5',
    transaction_id: 'txn_audit',
    environment: 'PRODUCTION',
    store: 'app_store',
    period_type: 'normal',
  };
  const deps = {
    secret: 'webhook-secret-do-not-store',
    supabase: client,
    apiKey: 'rc-secret-do-not-store',
    fetchImpl: (async () => productionPurchase()) as typeof fetch,
  };
  const first = await handleRevenueCatWebhook(request(event, 'webhook-secret-do-not-store'), deps);
  const second = await handleRevenueCatWebhook(request(event, 'webhook-secret-do-not-store'), deps);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(rows.size, 1);
  const row = rows.get('evt_audit_1');
  assert.equal(row?.rc_event_id, 'evt_audit_1');
  assert.equal(row?.consumer_user_id, USER);
  assert.equal(row?.event_type, 'NON_RENEWING_PURCHASE');
  assert.equal(row?.transaction_id, 'txn_audit');
  assert.equal(row?.environment, 'PRODUCTION');
  const payload = row?.payload as { outcome?: string; app_user_id?: string };
  assert.equal(payload.outcome, 'granted');
  assert.equal(payload.app_user_id, USER);
  const stored = JSON.stringify(row);
  assert.equal(stored.includes('webhook-secret-do-not-store'), false);
  assert.equal(stored.includes('rc-secret-do-not-store'), false);
  assert.equal(stored.includes('authorization'), false);
  assert.equal(stored.includes('Bearer'), false);
});

test('an unauthenticated webhook does not write an audit row', async () => {
  const { client, rows } = auditClient();
  const response = await handleRevenueCatWebhook(request({
    id: 'evt_unauth',
    type: 'NON_RENEWING_PURCHASE',
    app_user_id: USER,
  }, 'nope'), {
    secret: 'webhook-secret-do-not-store',
    supabase: client,
  });
  assert.equal(response.status, 401);
  assert.equal(rows.size, 0);
});

test('a refund with no prior grant is audited as ignored and stores no secret', async () => {
  const { client, rows } = auditClient({
    reverse: { reversed: false, alreadyReversed: false },
  });
  const recorded = await recordRevenueCatDelivery(client, {
    id: 'evt_refund_missing',
    type: 'REFUND',
    app_user_id: USER,
    transaction_id: 'txn_never',
  }, { applied: 'ignored', credits: null, retryable: false });
  assert.equal(recorded, true);
  const row = rows.get('evt_refund_missing');
  assert.equal((row?.payload as { outcome?: string }).outcome, 'ignored');
  assert.equal(JSON.stringify(row).includes('authorization'), false);

  const response = await handleRevenueCatWebhook(request({
    id: 'evt_refund_missing',
    type: 'REFUND',
    app_user_id: USER,
    product_id: 'drevvy_keys_5',
    transaction_id: 'txn_never',
  }, 'webhook-secret-do-not-store'), {
    secret: 'webhook-secret-do-not-store',
    supabase: client,
    apiKey: 'rc-secret-do-not-store',
    fetchImpl: (async () => new Response(JSON.stringify({
      subscriber: { non_subscriptions: {} },
    }), { status: 200 })) as typeof fetch,
  });
  assert.equal(response.status, 200);
  assert.equal(rows.size, 1);
});

test('a failed audit write retries instead of dropping the delivery', async () => {
  const { client } = auditClient({ failAudit: true });
  const response = await handleRevenueCatWebhook(request({
    id: 'evt_audit_down',
    type: 'TRANSFER',
    app_user_id: USER,
  }, 'webhook-secret-do-not-store'), {
    secret: 'webhook-secret-do-not-store',
    supabase: client,
  });
  assert.equal(response.status, 500);
});
