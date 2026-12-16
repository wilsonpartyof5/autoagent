import { NextRequest } from 'next/server';

import { handleGetAskChats, handlePutAskChats } from '@/lib/shopper/ask-chats';
import { supabaseAskChatRepository } from '@/lib/shopper/ask-chat-store';
import { requireShopperAuth } from '@/lib/shopper/session';

/**
 * GET /api/consumer/ask-chats
 * PUT /api/consumer/ask-chats
 *
 * Shopper session required. Chats belong to that shopper.
 * GET returns { success: true, data: { chats } }, newest modifiedAt first,
 * including deleted tombstones.
 * PUT body is { chats }, at most 30, and the body must be 1 MB (1048576 bytes) or smaller.
 * A stored row is kept when its modifiedAt is newer than the incoming one.
 * The response is the shopper's full list, same shape as GET.
 */

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  return handleGetAskChats(request, deps());
}

export async function PUT(request: NextRequest) {
  return handlePutAskChats(request, deps());
}

function deps() {
  return {
    requireAuth: requireShopperAuth,
    repo: supabaseAskChatRepository(),
    now: new Date(),
  };
}
