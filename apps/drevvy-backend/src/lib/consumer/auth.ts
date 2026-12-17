import { createClient, type SupabaseClient, type User } from '@supabase/supabase-js';
import { NextResponse } from 'next/server';
import { randomUUID } from 'crypto';

import {
  verifyBearerToken,
  type BearerAuthOptions,
  type BearerGetUserResult,
} from '@/lib/auth/verified-token-cache';
import { createAdminClient } from '@/lib/supabase/admin';

function parseBearerToken(authorization: string | null): string | null {
  if (!authorization) return null;
  const match = authorization.match(/^Bearer\s+(\S+)$/i);
  return match?.[1] ?? null;
}

export class ConsumerAuthError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message);
    this.name = 'ConsumerAuthError';
  }
}

export type ConsumerAuth = {
  token: string;
  userId: string;
  supabase: SupabaseClient;
};

export type PublicConsumerSession = {
  accessToken: string;
  refreshToken: string;
  expiresAt: number | null;
  consumerUserId: string;
};

const SHARED_KEY_MESSAGE = 'The inventory search key is not a consumer sign-in.';

export function rejectSharedInventoryCredential(
  authorization: string | null,
  apiKeyHeader: string | null,
  inventoryApiKey: string | undefined,
): ConsumerAuthError | null {
  if (!inventoryApiKey) return null;
  if (apiKeyHeader && apiKeyHeader === inventoryApiKey) {
    return new ConsumerAuthError(SHARED_KEY_MESSAGE, 401, 'shared_key_rejected');
  }
  const bearer = parseBearerToken(authorization);
  if (bearer && bearer === inventoryApiKey) {
    return new ConsumerAuthError(SHARED_KEY_MESSAGE, 401, 'shared_key_rejected');
  }
  return null;
}

export function publicConsumerSession(input: {
  accessToken?: string | null;
  refreshToken?: string | null;
  expiresAt?: number | null;
  userId?: string | null;
}): PublicConsumerSession {
  if (!input.accessToken || !input.refreshToken || !input.userId) {
    throw new ConsumerAuthError('Sign in did not return a session.', 502, 'session_missing');
  }
  return {
    accessToken: input.accessToken,
    refreshToken: input.refreshToken,
    expiresAt: input.expiresAt ?? null,
    consumerUserId: input.userId,
  };
}

export async function requireConsumerAuth(
  request: Request,
  options: BearerAuthOptions & { inventoryApiKey?: string } = {},
): Promise<ConsumerAuth> {
  const sharedKeyError = rejectSharedInventoryCredential(
    request.headers.get('authorization'),
    request.headers.get('x-api-key'),
    options.inventoryApiKey ?? process.env.INVENTORY_SEARCH_API_KEY,
  );
  if (sharedKeyError) throw sharedKeyError;

  const token = parseBearerToken(request.headers.get('authorization'));
  if (!token) {
    throw new ConsumerAuthError('Sign in is required.', 401, 'unauthorized');
  }

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const publishableKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!options.getUser && (!url || !publishableKey)) {
    throw new ConsumerAuthError('Consumer sign-in is not configured.', 503, 'service_unavailable');
  }

  const verified = await verifyBearerToken({
    token,
    fresh: options.fresh === true,
    nowMs: options.nowMs,
    cache: options.cache,
    getUser: options.getUser ?? ((value) => getConsumerUser(value, url!, publishableKey!)),
  });
  if (!verified) {
    throw new ConsumerAuthError('Your sign-in has expired. Please sign in again.', 401, 'unauthorized');
  }

  if (!url || !publishableKey) {
    return { token, userId: verified.userId, supabase: unconfiguredConsumerClient() };
  }

  const supabase = createClient(url, publishableKey, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { autoRefreshToken: false, persistSession: false },
  });
  return { token, userId: verified.userId, supabase };
}

/**
 * Discover and other public routes use this when a shopper JWT is optional.
 * No Authorization header returns null without calling auth.getUser.
 * A present header is checked with the same verifyBearerToken + auth.getUser
 * path as requireConsumerAuth. Invalid, expired, shared-key, or unverifiable
 * tokens return null so the caller keeps anonymous limits. This never throws
 * a 401.
 */
export async function optionalVerifiedShopper(
  request: Request,
  options: BearerAuthOptions & { inventoryApiKey?: string } = {},
): Promise<{ userId: string } | null> {
  const authorization = request.headers.get('authorization');
  if (!authorization || !authorization.trim()) return null;
  try {
    const sharedKeyError = rejectSharedInventoryCredential(
      authorization,
      request.headers.get('x-api-key'),
      options.inventoryApiKey ?? process.env.INVENTORY_SEARCH_API_KEY,
    );
    if (sharedKeyError) return null;
    const token = parseBearerToken(authorization);
    if (!token) return null;
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const publishableKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    if (!options.getUser && (!url || !publishableKey)) return null;
    const verified = await verifyBearerToken({
      token,
      fresh: options.fresh === true,
      nowMs: options.nowMs,
      cache: options.cache,
      getUser: options.getUser ?? ((value) => getConsumerUser(value, url!, publishableKey!)),
    });
    if (!verified?.userId) return null;
    return { userId: verified.userId };
  } catch {
    return null;
  }
}

/** Test seam only. Production returns 503 before this when sign-in is not configured. */
function unconfiguredConsumerClient(): SupabaseClient {
  return new Proxy({} as SupabaseClient, {
    get(_target, property) {
      if (property === 'then') return undefined;
      throw new ConsumerAuthError('Consumer sign-in is not configured.', 503, 'service_unavailable');
    },
  });
}

async function getConsumerUser(
  token: string,
  url: string,
  publishableKey: string,
): Promise<BearerGetUserResult> {
  const supabase = createClient(url, publishableKey, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const {
    data: { user },
    error,
  } = await supabase.auth.getUser(token);
  return { user, error };
}

export function consumerAuthErrorResponse(error: unknown): NextResponse {
  if (error instanceof ConsumerAuthError) {
    return NextResponse.json(
      { success: false, error: { code: error.code, message: error.message } },
      { status: error.status },
    );
  }
  console.error(JSON.stringify({
    event: 'consumer_auth_failed',
    message: error instanceof Error ? error.message : 'unknown',
  }));
  return NextResponse.json(
    { success: false, error: { code: 'internal_error', message: 'Drevvy could not finish sign-in.' } },
    { status: 500 },
  );
}

function readEnsuredProfile(data: unknown): { status: 'active' | 'disabled'; starterGranted: boolean; balance: number } | null {
  const row = (Array.isArray(data) ? data[0] : data) as {
    status?: string;
    starter_granted?: boolean;
    balance?: number;
  } | null | undefined;
  if (row?.status !== 'active' && row?.status !== 'disabled') return null;
  return {
    status: row.status,
    starterGranted: row.starter_granted === true,
    balance: typeof row.balance === 'number' ? row.balance : 0,
  };
}

/**
 * Opens the shopper profile. The first call inserts consumer_profiles and
 * grants starter keys. A later sign-in returns the existing status and does
 * not grant again.
 */
export async function ensureConsumerProfile(
  user: User,
  admin: SupabaseClient = createAdminClient(),
): Promise<'active' | 'disabled'> {
  const { data, error } = await admin.rpc('ensure_consumer_profile', {
    p_user_id: user.id,
  });
  if (error) throw new Error(error.message);
  const profile = readEnsuredProfile(data);
  if (!profile) throw new Error('Drevvy could not open this shopper profile.');
  if (profile.starterGranted) {
    console.log(JSON.stringify({
      event: 'starter_keys_granted',
      userId: user.id,
      balance: profile.balance,
    }));
  }
  return profile.status;
}

export async function recordConsumerAuthEvent(input: {
  eventName: 'consumer_signed_in' | 'consumer_signed_out';
  consumerUserId: string;
}): Promise<void> {
  try {
    const admin = createAdminClient();
    const sessionId = randomUUID();
    const occurredAt = new Date().toISOString();
    const { error: sessionError } = await admin.from('app_sessions').upsert(
      {
        id: sessionId,
        provider: 'consumer_auth',
        last_activity_at: occurredAt,
      },
      { onConflict: 'id' },
    );
    if (sessionError) throw sessionError;
    const { error } = await admin.from('app_events').insert({
      flow_id: sessionId,
      event_name: input.eventName,
      source: 'dashboard',
      provider: 'consumer_auth',
      payload: {
        event_source: 'consumer_ios',
        consumer_user_id: input.consumerUserId,
      },
      occurred_at: occurredAt,
    });
    if (error) throw error;
  } catch (error) {
    console.warn(JSON.stringify({
      event: 'consumer_auth_event_failed',
      message: error instanceof Error ? error.message : 'unknown',
    }));
  }
}

export function anonAuthClient(): SupabaseClient {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const publishableKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !publishableKey) {
    throw new ConsumerAuthError('Consumer sign-in is not configured.', 503, 'service_unavailable');
  }
  return createClient(url, publishableKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}
