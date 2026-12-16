import { createAdminClient } from '@/lib/supabase/admin';

import {
  ASK_CHAT_PAGE_MAX,
  askChatColumns,
  askChatKeysetOrFilter,
  type AskChatRepository,
  type AskChatRow,
} from './ask-chats';
import { ShopperDealError } from './deals';

const COLUMNS = 'user_id, chat_id, title, conversation_id, previous_filters, messages, updated_at, modified_at, deleted_at';

type AskChatTableRow = {
  user_id: string;
  chat_id: string;
  title: string;
  conversation_id: string | null;
  previous_filters: Record<string, unknown> | null;
  messages: Record<string, unknown>[] | null;
  updated_at: string;
  modified_at: string;
  deleted_at: string | null;
};

export function supabaseAskChatRepository(): AskChatRepository {
  return {
    async list(userId, query) {
      const admin = createAdminClient();
      // One page stays at 101 rows, under PostgREST's 1000-row ceiling.
      // The next older page is a separate request with the cursor.
      const limit = Math.min(query.limit, ASK_CHAT_PAGE_MAX + 1);
      let request = admin
        .from('shopper_ask_chats')
        .select(COLUMNS)
        .eq('user_id', userId);
      if (query.cursor) request = request.or(askChatKeysetOrFilter(query.cursor));
      const { data, error } = await request
        .order('modified_at', { ascending: false })
        .order('chat_id', { ascending: true })
        .limit(limit);
      if (error) throw storageError(error.message);
      return (data ?? []).map((row) => toRow(row as AskChatTableRow));
    },

    async count(userId) {
      const admin = createAdminClient();
      const { count, error } = await admin
        .from('shopper_ask_chats')
        .select('chat_id', { count: 'exact', head: true })
        .eq('user_id', userId);
      if (error || count == null) throw storageError(error?.message ?? 'missing count');
      return count;
    },

    async find(userId, chatId) {
      const admin = createAdminClient();
      const { data, error } = await admin
        .from('shopper_ask_chats')
        .select(COLUMNS)
        .eq('user_id', userId)
        .eq('chat_id', chatId)
        .maybeSingle();
      if (error) throw storageError(error.message);
      return data ? toRow(data as AskChatTableRow) : null;
    },

    async save(row) {
      const admin = createAdminClient();
      const { data, error } = await admin
        .from('shopper_ask_chats')
        .upsert(askChatColumns(row), { onConflict: 'user_id,chat_id' })
        .select(COLUMNS)
        .single();
      if (error || !data) throw storageError(error?.message ?? 'missing row');
      return toRow(data as AskChatTableRow);
    },
  };
}

function toRow(row: AskChatTableRow): AskChatRow {
  return {
    userId: row.user_id,
    chatId: row.chat_id,
    title: row.title,
    conversationId: row.conversation_id,
    previousFilters: isObject(row.previous_filters) ? row.previous_filters : null,
    messages: Array.isArray(row.messages) ? row.messages : [],
    updatedAt: asIso(row.updated_at),
    modifiedAt: asIso(row.modified_at),
    deletedAt: row.deleted_at ? asIso(row.deleted_at) : null,
  };
}

function asIso(value: string): string {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : value;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function storageError(message: string): ShopperDealError {
  if (message.includes('shopper ask chat cap reached')) {
    return new ShopperDealError(
      'This account already has the maximum number of chats.',
      409,
      'ask_chat_cap',
    );
  }
  if (message.includes('deleted shopper ask chat cannot be restored')) {
    return new ShopperDealError('This chat was deleted.', 409, 'ask_chat_deleted');
  }
  console.error(JSON.stringify({ event: 'ask_chat_storage_failed', message }));
  return new ShopperDealError('Drevvy could not save these chats.', 500, 'storage_failed');
}
