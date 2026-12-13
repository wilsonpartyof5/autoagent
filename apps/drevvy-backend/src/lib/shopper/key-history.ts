/**
 * GET /api/consumer/keys/history
 *
 * Ledger table: public.shopper_credit_events, newest first, scoped to the
 * signed-in shopper. Columns read: id, user_id, event_type, amount, deal_id,
 * listing_id, spend_kind, refund_reason, idempotency_key, created_at.
 *
 * shopper_credit_events has no balance_after column. A purchase or starter
 * grant can repay shopper_credits.clawback_shortfall, and a purchase reversal
 * can leave part of the pack on clawback_shortfall, so summing amount does
 * not reproduce shopper_credits.balance. balanceAfter is null.
 *
 * delta is the signed amount stored on the row. purchase and starter_grant
 * add keys. use removes one. refund returns keys, except a purchase reversal
 * (idempotency_key prefix purchase_reversal:), which removes keys.
 * user_id and idempotency_key are not returned. Pack prices, key_kind,
 * vdp_match_id, and clawback_shortfall are not read.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { NextResponse } from 'next/server';

import {
  ConsumerAuthError,
  consumerAuthErrorResponse,
} from '@/lib/consumer/auth';
import { privateNoStore } from '@/lib/http/private-no-store';

export const KEY_HISTORY_COLUMNS = [
  'id',
  'user_id',
  'event_type',
  'amount',
  'deal_id',
  'listing_id',
  'spend_kind',
  'refund_reason',
  'idempotency_key',
  'created_at',
].join(', ');

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 50;
const MAX_CURSOR_LENGTH = 512;

const EVENT_TYPES = new Set(['purchase', 'use', 'refund', 'starter_grant']);
const SPEND_KINDS = new Set(['market_save', 'dealer_conversation']);
const REFUND_REASONS = new Set([
  'no_reply_7d',
  'sold',
  'dealer_declined',
  'dealer_opted_out',
  'admin',
]);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|[+-](\d{2}):(\d{2}))$/;
const LISTING_ID = /^[A-Za-z0-9._:-]{1,200}$/;
const PURCHASE_REFERENCE = /^(?:purchase|purchase_reversal):([A-Za-z0-9._:-]{1,200})$/;

export class KeyHistoryError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message);
    this.name = 'KeyHistoryError';
  }
}

export type KeyHistoryCursor = {
  createdAt: string;
  id: string;
};

export type KeyHistoryItem = {
  id: string;
  type: string;
  delta: number;
  balanceAfter: number | null;
  reason: string;
  referenceId: string | null;
  createdAt: string;
};

export type KeyHistoryPage = {
  items: KeyHistoryItem[];
  nextCursor: string | null;
  hasMore: boolean;
};

export type KeyHistoryDeps = {
  requireAuth: (request: Request) => Promise<{ userId: string }>;
  supabase: () => SupabaseClient;
};

type CreditEventQuery = {
  or: (filters: string) => CreditEventQuery;
  order: (
    column: string,
    options: { ascending: boolean },
  ) => CreditEventQuery;
  limit: (count: number) => PromiseLike<{
    data: unknown;
    error: { message?: string } | null;
  }>;
};

type KeyHistoryReader = {
  from: (table: string) => {
    select: (columns: string) => {
      eq: (column: string, value: string) => CreditEventQuery;
    };
  };
};

export function canonicalUuid(value: string): string | null {
  const id = value.toLowerCase();
  return UUID.test(id) ? id : null;
}

/** UTC timestamp with 6 fractional digits, so keyset text matches time order. */
export function canonicalCreditTimestamp(value: string): string | null {
  const match = TIMESTAMP.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fraction = (match[7] ?? '').padEnd(6, '0');
  const zone = match[8];
  if (year < 1970 || year > 9999 || month < 1 || month > 12) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year
    || probe.getUTCMonth() !== month - 1
    || probe.getUTCDate() !== day
  ) {
    return null;
  }

  let offsetMinutes = 0;
  if (zone !== 'Z') {
    const sign = zone.startsWith('-') ? -1 : 1;
    const offsetHour = Number(match[9]);
    const offsetMinute = Number(match[10]);
    if (offsetHour > 23 || offsetMinute > 59) return null;
    offsetMinutes = sign * (offsetHour * 60 + offsetMinute);
  }

  const utc = new Date(
    Date.UTC(year, month - 1, day, hour, minute, second) - offsetMinutes * 60_000,
  );
  if (Number.isNaN(utc.getTime())) return null;
  return formatUtcTimestamp(utc, fraction);
}

export function parseKeyHistoryLimit(raw: string | null): number {
  if (raw === null) return DEFAULT_LIMIT;
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new KeyHistoryError(
      'limit must be an integer from 1 to 50.',
      400,
      'invalid_limit',
    );
  }
  const limit = Number(raw);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw new KeyHistoryError(
      'limit must be an integer from 1 to 50.',
      400,
      'invalid_limit',
    );
  }
  return limit;
}

export function encodeKeyHistoryCursor(createdAt: string, id: string): string {
  const canonicalCreatedAt = canonicalCreditTimestamp(createdAt);
  const canonicalId = canonicalUuid(id);
  if (!canonicalCreatedAt || !canonicalId) {
    throw new KeyHistoryError('cursor is not valid.', 400, 'invalid_cursor');
  }
  return Buffer.from(
    JSON.stringify({ createdAt: canonicalCreatedAt, id: canonicalId }),
    'utf8',
  ).toString('base64url');
}

export function parseKeyHistoryCursor(raw: string | null): KeyHistoryCursor | null {
  if (raw === null) return null;
  if (raw.length === 0 || raw.length > MAX_CURSOR_LENGTH || !/^[A-Za-z0-9_-]+$/.test(raw)) {
    throw new KeyHistoryError('cursor is not valid.', 400, 'invalid_cursor');
  }
  const json = Buffer.from(raw, 'base64url').toString('utf8');
  if (Buffer.from(json, 'utf8').toString('base64url') !== raw) {
    throw new KeyHistoryError('cursor is not valid.', 400, 'invalid_cursor');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new KeyHistoryError('cursor is not valid.', 400, 'invalid_cursor');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new KeyHistoryError('cursor is not valid.', 400, 'invalid_cursor');
  }
  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 2 || !keys.includes('createdAt') || !keys.includes('id')) {
    throw new KeyHistoryError('cursor is not valid.', 400, 'invalid_cursor');
  }
  if (typeof record.createdAt !== 'string' || typeof record.id !== 'string') {
    throw new KeyHistoryError('cursor is not valid.', 400, 'invalid_cursor');
  }
  const createdAt = canonicalCreditTimestamp(record.createdAt);
  const id = canonicalUuid(record.id);
  if (!createdAt || !id) {
    throw new KeyHistoryError('cursor is not valid.', 400, 'invalid_cursor');
  }
  return { createdAt, id };
}

/**
 * Rows that sort after the cursor in `created_at DESC, id DESC`.
 * The next page is those rows. The cursor row itself is not included.
 */
export function isBeyondKeysetCursor(
  row: { createdAt: string; id: string },
  cursor: KeyHistoryCursor,
): boolean {
  const createdAt = canonicalCreditTimestamp(row.createdAt);
  const cursorAt = canonicalCreditTimestamp(cursor.createdAt);
  const id = canonicalUuid(row.id);
  const cursorId = canonicalUuid(cursor.id);
  if (!createdAt || !cursorAt || !id || !cursorId) return false;
  if (createdAt < cursorAt) return true;
  if (createdAt > cursorAt) return false;
  return id < cursorId;
}

/** PostgREST `or` filter. Equivalent to isBeyondKeysetCursor. */
export function keysetOrFilter(cursor: KeyHistoryCursor): string {
  const createdAt = canonicalCreditTimestamp(cursor.createdAt);
  const id = canonicalUuid(cursor.id);
  if (!createdAt || !id || createdAt !== cursor.createdAt || id !== cursor.id) {
    throw new KeyHistoryError('cursor is not valid.', 400, 'invalid_cursor');
  }
  const quoted = quoteFilterValue(createdAt);
  return `created_at.lt.${quoted},and(created_at.eq.${quoted},id.lt.${id})`;
}

export function toKeyHistoryItem(row: unknown, userId: string): KeyHistoryItem {
  const scope = canonicalUuid(userId);
  if (!scope || !row || typeof row !== 'object') invalidHistory('shape');
  const record = row as Record<string, unknown>;
  const id = typeof record.id === 'string' ? canonicalUuid(record.id) : null;
  const owner = typeof record.user_id === 'string' ? canonicalUuid(record.user_id) : null;
  const createdAt = typeof record.created_at === 'string'
    ? canonicalCreditTimestamp(record.created_at)
    : null;
  const eventType = typeof record.event_type === 'string' ? record.event_type : '';
  const amount = positiveAmount(record.amount);
  const idempotencyKey = typeof record.idempotency_key === 'string'
    ? record.idempotency_key
    : '';
  if (!id || owner !== scope || !createdAt || !EVENT_TYPES.has(eventType) || amount === null) {
    invalidHistory('columns');
  }
  if (idempotencyKey.length === 0 || idempotencyKey.length > 500) {
    invalidHistory('idempotency');
  }

  return {
    id,
    type: eventType,
    delta: signedDelta(eventType, amount, idempotencyKey),
    balanceAfter: null,
    reason: historyReason(eventType, record.spend_kind, record.refund_reason, idempotencyKey),
    referenceId: historyReference(record.deal_id, record.listing_id, idempotencyKey),
    createdAt,
  };
}

export async function readKeyHistory(
  supabase: SupabaseClient,
  userId: string,
  input: { limit: number; cursor: KeyHistoryCursor | null },
): Promise<KeyHistoryPage> {
  const scope = canonicalUuid(userId);
  if (!scope) invalidHistory('user');
  const reader = supabase as unknown as KeyHistoryReader;
  let query = reader
    .from('shopper_credit_events')
    .select(KEY_HISTORY_COLUMNS)
    .eq('user_id', scope);
  if (input.cursor) query = query.or(keysetOrFilter(input.cursor));

  const { data, error } = await query
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(input.limit + 1);

  if (error) {
    console.error(JSON.stringify({
      event: 'key_history_read_failed',
      message: typeof error.message === 'string' ? error.message : 'unknown',
    }));
    throw new KeyHistoryError(
      'Could not load key history.',
      500,
      'key_history_unavailable',
    );
  }
  if (!Array.isArray(data)) invalidHistory('payload');

  const rows = data.map(row => toKeyHistoryItem(row, scope));
  const items = rows.slice(0, input.limit);
  const last = items[items.length - 1];
  const hasMore = rows.length > input.limit;
  return {
    items,
    nextCursor: hasMore && last ? encodeKeyHistoryCursor(last.createdAt, last.id) : null,
    hasMore,
  };
}

export async function handleGetKeyHistory(
  request: Request,
  deps: KeyHistoryDeps,
): Promise<NextResponse> {
  try {
    const auth = await deps.requireAuth(request);
    const url = new URL(request.url);
    const limit = parseKeyHistoryLimit(url.searchParams.get('limit'));
    const cursor = parseKeyHistoryCursor(url.searchParams.get('cursor'));
    const page = await readKeyHistory(deps.supabase(), auth.userId, { limit, cursor });
    return privateNoStore(NextResponse.json(page));
  } catch (error) {
    if (error instanceof KeyHistoryError) {
      return privateNoStore(keyHistoryErrorResponse(error));
    }
    if (error instanceof ConsumerAuthError) {
      return privateNoStore(consumerAuthErrorResponse(error));
    }
    console.error(JSON.stringify({
      event: 'key_history_failed',
      message: error instanceof Error ? error.message : 'unknown',
    }));
    return privateNoStore(keyHistoryErrorResponse(new KeyHistoryError(
      'Could not load key history.',
      500,
      'key_history_unavailable',
    )));
  }
}

function keyHistoryErrorResponse(error: KeyHistoryError): NextResponse {
  return NextResponse.json(
    { success: false, error: { code: error.code, message: error.message } },
    { status: error.status },
  );
}

function invalidHistory(reason: string): never {
  console.error(JSON.stringify({ event: 'key_history_row_invalid', reason }));
  throw new KeyHistoryError(
    'Could not load key history.',
    500,
    'key_history_unavailable',
  );
}

function positiveAmount(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) return null;
  if (!Number.isSafeInteger(value)) return null;
  return value;
}

function signedDelta(eventType: string, amount: number, idempotencyKey: string): number {
  if (eventType === 'purchase' || eventType === 'starter_grant') return amount;
  if (eventType === 'use') return -amount;
  if (eventType === 'refund') {
    return idempotencyKey.startsWith('purchase_reversal:') ? -amount : amount;
  }
  return invalidHistory('event_type');
}

function historyReason(
  eventType: string,
  spendKind: unknown,
  refundReason: unknown,
  idempotencyKey: string,
): string {
  if (eventType === 'purchase') return 'purchase';
  if (eventType === 'starter_grant') return 'starter_grant';
  if (eventType === 'use') {
    return typeof spendKind === 'string' && SPEND_KINDS.has(spendKind) ? spendKind : 'use';
  }
  if (eventType !== 'refund') invalidHistory('event_type');
  if (idempotencyKey.startsWith('purchase_reversal:')) return 'purchase_reversal';
  if (typeof refundReason === 'string' && REFUND_REASONS.has(refundReason)) return refundReason;
  return 'refund';
}

function historyReference(
  dealId: unknown,
  listingId: unknown,
  idempotencyKey: string,
): string | null {
  if (dealId != null && dealId !== '') {
    if (typeof dealId !== 'string') invalidHistory('deal_id');
    const id = canonicalUuid(dealId);
    if (!id) invalidHistory('deal_id');
    return id;
  }
  if (typeof listingId === 'string' && LISTING_ID.test(listingId)) return listingId;
  const purchase = PURCHASE_REFERENCE.exec(idempotencyKey);
  return purchase?.[1] ?? null;
}

function quoteFilterValue(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function formatUtcTimestamp(utc: Date, fraction: string): string {
  const pad = (value: number, width = 2) => String(value).padStart(width, '0');
  const year = pad(utc.getUTCFullYear(), 4);
  const month = pad(utc.getUTCMonth() + 1);
  const day = pad(utc.getUTCDate());
  const hour = pad(utc.getUTCHours());
  const minute = pad(utc.getUTCMinutes());
  const second = pad(utc.getUTCSeconds());
  return `${year}-${month}-${day}T${hour}:${minute}:${second}.${fraction}Z`;
}
