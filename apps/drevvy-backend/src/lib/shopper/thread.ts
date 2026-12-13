/**
 * Shopper side of an in-network dealer thread.
 * Reads and writes shopper_dealer_messages for the signed-in shopper.
 * The payload is first name, opener, and message text. No phone, email,
 * street address, or last name column is selected or returned.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { shopperFirstNameOnly } from '@/lib/dealer/rooftop-match';
import { ShopperDealError } from './deals';
import { qaShopperIsActive } from './qa-shopper';
import {
  enforceShopperMessageLimit,
  enforceShopperReadLimit,
  type ShopperMessageLimitOptions,
} from './thread-rate-limit';

const MESSAGE_LIMIT = 2000;

/** Newest messages only. The read is ordered descending and reversed below. */
export const SHOPPER_THREAD_MESSAGE_LIMIT = 200;

const THREAD_AUTHORS = ['drevvy', 'shopper', 'salesperson'] as const;
const THREAD_KINDS = ['chat', 'opener', 'numbers'] as const;

/**
 * shopper_dealer_messages allows drevvy, shopper, and salesperson, and
 * chat, opener, and numbers. A system line needs an author or kind the
 * check constraint does not have, so this stays false.
 */
export function threadSupportsSystemLine(): boolean {
  return (THREAD_AUTHORS as readonly string[]).includes('system')
    || (THREAD_KINDS as readonly string[]).includes('system');
}

export type ShopperThreadMessage = {
  id: string;
  author: 'drevvy' | 'shopper' | 'salesperson';
  kind: 'chat' | 'opener' | 'numbers';
  body: string;
  sentAt: string;
};

export type ShopperThread = {
  id: string;
  shopperFirstName: string | null;
  opener: string;
  channel: 'in_app_message';
  messages: ShopperThreadMessage[];
};

type ConversationRow = {
  deal_id: string;
  consumer_user_id: string;
  shopper_first_name: string | null;
  opener: string | null;
  channel: string | null;
  match_method?: string | null;
};

function present(row: ConversationRow, messages: ShopperThreadMessage[]): ShopperThread {
  const first = shopperFirstNameOnly(row.shopper_first_name);
  return {
    id: row.deal_id,
    shopperFirstName: first,
    opener: row.opener?.trim() || `${first ?? 'A shopper'} wants your best itemized out-the-door`,
    channel: 'in_app_message',
    messages,
  };
}

async function ownedConversation(
  supabase: SupabaseClient,
  userId: string,
  dealId: string,
): Promise<ConversationRow> {
  const loaded = await supabase
    .from('shopper_dealer_conversations')
    .select('deal_id, consumer_user_id, shopper_first_name, opener, channel, match_method')
    .eq('deal_id', dealId)
    .maybeSingle();
  if (loaded.error) {
    throw new ShopperDealError('Drevvy could not load this conversation.', 500, 'thread_failed');
  }
  const row = loaded.data as ConversationRow | null;
  if (!row || row.consumer_user_id !== userId) {
    throw new ShopperDealError('That conversation is not in your list.', 404, 'not_found');
  }
  if (row.channel !== 'in_app_message') {
    throw new ShopperDealError('This conversation is message-only inside Drevvy.', 409, 'not_chat');
  }
  return row;
}

type StoredMessageRow = {
  id: string;
  author: string;
  kind: string;
  body: string;
  sent_at: string;
};

function presentStoredMessage(row: StoredMessageRow): ShopperThreadMessage | null {
  if (row.author !== 'drevvy' && row.author !== 'shopper' && row.author !== 'salesperson') return null;
  if (row.kind !== 'chat' && row.kind !== 'opener' && row.kind !== 'numbers') return null;
  return {
    id: row.id,
    author: row.author,
    kind: row.kind,
    body: row.body,
    sentAt: row.sent_at,
  };
}

function chronological(messages: ShopperThreadMessage[]): ShopperThreadMessage[] {
  return messages.slice().sort((a, b) => a.sentAt.localeCompare(b.sentAt) || a.id.localeCompare(b.id));
}

async function loadMessages(supabase: SupabaseClient, dealId: string): Promise<ShopperThreadMessage[]> {
  const loaded = await supabase
    .from('shopper_dealer_messages')
    .select('id, author, kind, body, sent_at')
    .eq('deal_id', dealId)
    .order('sent_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(SHOPPER_THREAD_MESSAGE_LIMIT);
  if (loaded.error) {
    throw new ShopperDealError('Drevvy could not load this conversation.', 500, 'thread_failed');
  }
  const rows = (loaded.data ?? []) as StoredMessageRow[];
  const newestFirst = rows.flatMap((row) => {
    const message = presentStoredMessage(row);
    return message ? [message] : [];
  });
  newestFirst.reverse();
  return newestFirst;
}

export async function readShopperThread(
  supabase: SupabaseClient,
  userId: string,
  dealId: string,
  limits?: ShopperMessageLimitOptions,
): Promise<ShopperThread> {
  await enforceShopperReadLimit({
    userId,
    route: 'messages',
    nowMs: limits?.nowMs,
    store: limits?.store,
    env: limits?.env,
  });
  const row = await ownedConversation(supabase, userId, dealId);
  const messages = await loadMessages(supabase, dealId);
  if (messages.length === 0 && row.opener) {
    messages.push({
      id: 'opener',
      author: 'drevvy',
      kind: 'opener',
      body: row.opener,
      sentAt: new Date(0).toISOString(),
    });
  }
  return present(row, messages);
}

export async function postShopperThreadMessage(
  supabase: SupabaseClient,
  userId: string,
  dealId: string,
  body: string,
  now = new Date(),
  limits?: ShopperMessageLimitOptions,
): Promise<ShopperThread> {
  const text = body.trim();
  if (!text) throw new ShopperDealError('Write a message first.', 400, 'empty_message');
  if (text.length > MESSAGE_LIMIT) throw new ShopperDealError('That message is too long.', 400, 'message_too_long');
  const row = await ownedConversation(supabase, userId, dealId);
  // An active QA shopper does not post onto a real rooftop thread. Nothing
  // is inserted, so the desk does not see a new shopper line.
  if (qaShopperIsActive(userId, limits?.env) && row.match_method !== 'qa_allowlist') {
    throw new ShopperDealError(
      'This conversation stays with the dealership.',
      409,
      'qa_shopper_real_thread',
    );
  }
  await enforceShopperMessageLimit({
    userId,
    dealId,
    nowMs: limits?.nowMs ?? now.getTime(),
    store: limits?.store,
    env: limits?.env,
  });
  const prior = await loadMessages(supabase, dealId);
  const saved = await supabase
    .from('shopper_dealer_messages')
    .insert({
      deal_id: dealId,
      author: 'shopper',
      kind: 'chat',
      body: text,
      sent_at: now.toISOString(),
    })
    .select('id, author, kind, body, sent_at')
    .maybeSingle();
  if (saved.error) {
    throw new ShopperDealError('Drevvy could not send that message.', 500, 'thread_failed');
  }
  const created = saved.data ? presentStoredMessage(saved.data as StoredMessageRow) : null;
  if (created) {
    const already = prior.some((message) => message.id === created.id);
    return present(row, chronological(already ? prior : [...prior, created]));
  }
  const messages = await loadMessages(supabase, dealId);
  return present(row, messages);
}
