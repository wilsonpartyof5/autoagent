import { NextRequest, NextResponse } from 'next/server';

import { evictVerifiedToken } from '@/lib/auth/verified-token-cache';
import { privateNoStore } from '@/lib/http/private-no-store';
import {
  consumerAuthErrorResponse,
  recordConsumerAuthEvent,
  requireConsumerAuth,
} from '@/lib/consumer/auth';
import { createAdminClient } from '@/lib/supabase/admin';

export async function POST(request: NextRequest) {
  try {
    const auth = await requireConsumerAuth(request, { fresh: true });
    evictVerifiedToken(auth.token);
    const admin = createAdminClient();
    const { error } = await admin.auth.admin.signOut(auth.token);
    if (error) throw new Error(error.message);
    await recordConsumerAuthEvent({
      eventName: 'consumer_signed_out',
      consumerUserId: auth.userId,
    });
    return privateNoStore(NextResponse.json({ success: true }));
  } catch (error) {
    return privateNoStore(consumerAuthErrorResponse(error));
  }
}
