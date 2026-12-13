import { NextRequest } from 'next/server';

import { requireConsumerAuth } from '@/lib/consumer/auth';
import { handleGetKeyHistory } from '@/lib/shopper/key-history';
import { createAdminClient } from '@/lib/supabase/admin';

export const dynamic = 'force-dynamic';

/**
 * GET /api/consumer/keys/history?limit=&cursor=
 *
 * Newest shopper_credit_events for the signed-in shopper.
 * The user id comes from the session. A userId query param is ignored.
 */

export async function GET(request: NextRequest) {
  return handleGetKeyHistory(request, {
    requireAuth: requireConsumerAuth,
    supabase: createAdminClient,
  });
}
