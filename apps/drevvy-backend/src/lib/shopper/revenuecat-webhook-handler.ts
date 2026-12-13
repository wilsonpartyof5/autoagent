import { NextResponse } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  applyRevenueCatEvent,
  isConsumerUserId,
  webhookAuthorized,
  type RevenueCatApplyDeps,
  type RevenueCatApplyResult,
  type RevenueCatWebhookEvent,
} from '@/lib/shopper/credit-purchases';

const AUDIT_TABLE = 'drevvy_revenuecat_events';

export async function handleRevenueCatWebhook(
  request: Request,
  deps: {
    secret: string | undefined;
    supabase: SupabaseClient;
  } & RevenueCatApplyDeps,
): Promise<NextResponse> {
  if (!webhookAuthorized(request.headers.get('authorization'), deps.secret)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = await request.json().catch(() => null) as { event?: RevenueCatWebhookEvent } | null;
  const event = body?.event;
  if (!event || typeof event !== 'object') {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }

  const result = await applyRevenueCatEvent(deps.supabase, event, {
    apiKey: deps.apiKey,
    fetchImpl: deps.fetchImpl,
    env: deps.env,
    sandboxCap: deps.sandboxCap,
    now: deps.now,
  });
  const recorded = await recordRevenueCatDelivery(deps.supabase, event, result);
  if (!recorded || result.retryable) {
    return NextResponse.json({ error: 'Credit update failed' }, { status: 500 });
  }
  return NextResponse.json({ received: true });
}

function boundedText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max) return null;
  return trimmed;
}

function auditTransactionId(event: RevenueCatWebhookEvent): string | null {
  return boundedText(event.store_transaction_id, 256) ?? boundedText(event.transaction_id, 256);
}

/**
 * One row per RevenueCat event id. Payload is the non-secret metadata only.
 * Authorization headers and the raw webhook body are not stored.
 * A delivery with no event id is not written (the primary key is rc_event_id).
 */
export async function recordRevenueCatDelivery(
  supabase: SupabaseClient,
  event: RevenueCatWebhookEvent,
  result: RevenueCatApplyResult,
): Promise<boolean> {
  const eventId = boundedText(event.id, 256);
  if (!eventId) return true;

  const appUserId = boundedText(event.app_user_id, 256);
  const environment = event.environment === 'SANDBOX' || event.environment === 'PRODUCTION'
    ? event.environment
    : null;
  const outcome = result.retryable ? 'retry' : result.applied;
  const transactionId = auditTransactionId(event);
  const productId = boundedText(event.product_id, 256);
  const payload = {
    id: eventId,
    type: boundedText(event.type, 64),
    app_user_id: appUserId,
    transaction_id: transactionId,
    product_id: productId,
    outcome,
  };

  try {
    const { error } = await supabase.from(AUDIT_TABLE).upsert({
      rc_event_id: eventId,
      consumer_user_id: appUserId && isConsumerUserId(appUserId) ? appUserId : null,
      event_type: boundedText(event.type, 64) ?? 'unknown',
      product_id: productId,
      store: boundedText(event.store, 64),
      environment,
      period_type: boundedText(event.period_type, 64),
      transaction_id: transactionId,
      payload,
    }, { onConflict: 'rc_event_id' });
    if (error) {
      console.error(JSON.stringify({
        event: 'revenuecat_audit_unrecorded',
        code: error.code ?? 'unknown',
      }));
      return false;
    }
    return true;
  } catch {
    console.error(JSON.stringify({
      event: 'revenuecat_audit_unrecorded',
      code: 'throw',
    }));
    return false;
  }
}
