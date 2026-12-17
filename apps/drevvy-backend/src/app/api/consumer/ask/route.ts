import { NextRequest } from 'next/server';

import { privateNoStore } from '@/lib/http/private-no-store';
import { handleConsumerAsk } from '@/lib/shopper/ask';

/**
 * POST /api/consumer/ask
 *
 * Shopper JWT, checked with Supabase auth.getUser. No shared inventory key.
 * conversationId is a server-signed `<uuid>.<hmac>` bound to that shopper.
 * It is echoed when the signature matches and is not written to the database.
 *
 * 200 { reply, conversationId, filters, listings, total }
 * Errors: { success: false, error: { code, message } }
 *   400 invalid_request, 401 unauthorized, 403 dealer_account,
 *   403 conversation_forbidden, 429 rate_limited (Retry-After),
 *   503 ask_unavailable
 *
 * The limiter keeps a per-user minute burst (ask:u:<hash>:m, 30) and a
 * global cost breaker (ask:global:m 300, ask:global:d 20,000). Both names
 * are at least 8 characters, the durable counter's minimum. Hourly and
 * daily per-user and per-IP caps stay off. A down counter fails closed in
 * production and preview.
 */

export const dynamic = 'force-dynamic';

export const maxDuration = 30;

export async function POST(request: NextRequest) {
  return privateNoStore(await handleConsumerAsk(request, { origin: request.nextUrl.origin }));
}
