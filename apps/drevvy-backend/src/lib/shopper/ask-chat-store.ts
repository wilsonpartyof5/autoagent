import { createAdminClient } from '@/lib/supabase/admin';

import { askChatColumns, type AskChatRepository, type AskChatRow } from './ask-chats';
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
    async list(userId) {
      const admin = createAdminClient();
      const { data, error } = await admin
        .from('shopper_ask_chats')
        .select(COLUMNS)
        .eq('user_id', userId)
        .order('modified_at', { ascending: false });
      if (error) throw storageError(error.message);
      return (data ?? []).map((row) => toRow(row as AskChatTableRow));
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
  console.error(JSON.stringify({ event: 'ask_chat_storage_failed', message }));
  return new ShopperDealError('Drevvy could not save these chats.', 500, 'storage_failed');
}
