import { NextRequest } from 'next/server';

import { handleDeleteAskChat } from '@/lib/shopper/ask-chats';
import { supabaseAskChatRepository } from '@/lib/shopper/ask-chat-store';
import { requireShopperAuth } from '@/lib/shopper/session';

/**
 * DELETE /api/consumer/ask-chats/[id]
 *
 * Shopper session required. Sets deleted_at and modified_at to now.
 * The row stays so another device can learn about the delete.
 * A missing row is stored as a tombstone.
 * Returns { success: true, data: { id } }.
 */

export const dynamic = 'force-dynamic';

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  return handleDeleteAskChat(request, id, {
    requireAuth: requireShopperAuth,
    repo: supabaseAskChatRepository(),
    now: new Date(),
  });
}
