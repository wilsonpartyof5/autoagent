import { NextRequest } from 'next/server';

import { handleGetAskChats, handlePutAskChats } from '@/lib/shopper/ask-chats';
import { supabaseAskChatRepository } from '@/lib/shopper/ask-chat-store';
import { requireShopperAuth } from '@/lib/shopper/session';

/**
 * GET /api/consumer/ask-chats
 * PUT /api/consumer/ask-chats
 *
 * Shopper session required. Chats belong to that shopper.
 * Responses send Cache-Control: private, no-store.
 * GET and PUT are rate limited per shopper.
 *
 * GET returns { success: true, data: { chats, nextCursor, hasMore } }.
 * chats is one page, at most 100, newest modifiedAt first, including tombstones.
 * The same modifiedAt is ordered by chat id ascending.
 * When hasMore is true, call GET again with ?cursor=<nextCursor> for the next
 * older page. Repeat until hasMore is false. That is how chats past the first
 * page, including any past a 1000-row database cap, stay reachable.
 * Optional ?limit= is an integer from 1 to 100. Omitted means 100.
 *
 * PUT body is { chats }, at most 30, and the body must be 1 MB (1048576 bytes) or smaller.
 * Client modifiedAt is capped at server time. A deleted chat stays deleted.
 * A live row is kept when its modifiedAt is newer than the incoming one.
 * The response is the newest page, same shape as GET, not a silent full dump.
 * An account can store 500 chats, tombstones included.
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
