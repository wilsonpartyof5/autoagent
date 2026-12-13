import type { ConversationDetail, ConversationStage } from './types';

const DESK_TABS = ['needs_reply', 'in_chat', 'all'] as const;
export type DeskTab = (typeof DESK_TABS)[number];

export function readDeskFilter(value: string | null | undefined): DeskTab | null {
  if (value === 'needs_reply' || value === 'in_chat' || value === 'all') return value;
  return null;
}

/** Bucket a thread would land in when the dealer has not picked a tab. */
export function filterForConversation(conversation: {
  needsReply: boolean;
  stage: ConversationStage;
} | null): DeskTab {
  if (!conversation) return 'needs_reply';
  if (conversation.needsReply) return 'needs_reply';
  if (
    conversation.stage === 'new_request'
    || conversation.stage === 'in_conversation'
    || conversation.stage === 'numbers_shared'
  ) {
    return 'in_chat';
  }
  return 'all';
}

/**
 * The tab the dealer picked wins. All stays All when a thread from another
 * bucket is opened. A missing tab falls back to that thread's bucket.
 */
export function filterAfterThreadOpen(
  selected: string | null | undefined,
  conversation: { needsReply: boolean; stage: ConversationStage } | null,
): DeskTab {
  return readDeskFilter(selected) ?? filterForConversation(conversation);
}

/** Canonical desk URL for one conversation. The active tab is kept in the query. */
export function threadHref(id: string, filter?: string | null): string {
  const path = `/dealer/leads/${encodeURIComponent(id)}`;
  const tab = readDeskFilter(filter);
  if (!tab) return path;
  return `${path}?filter=${encodeURIComponent(tab)}`;
}

export function inboxHref(filter?: string | null): string {
  const tab = readDeskFilter(filter);
  if (!tab) return '/dealer/inbox';
  return `/dealer/inbox?filter=${encodeURIComponent(tab)}`;
}

export function deskFilterFromQuery(value: string | string[] | undefined): string | null {
  if (Array.isArray(value)) return value[0] ?? null;
  return value ?? null;
}

/**
 * Opening a row must not keep the previously loaded thread visible.
 * The preview (or the thread already on screen) can stay only when it is the row just opened.
 */
export function nextInboxSelection(input: {
  openId: string;
  currentId: string | null;
  previewId: string | null;
}): { activeId: string; visibleId: string | null } {
  if (input.currentId === input.openId || input.previewId === input.openId) {
    return { activeId: input.openId, visibleId: input.openId };
  }
  return { activeId: input.openId, visibleId: null };
}

/** The pane may render a thread only when that thread is the active selection. */
export function visibleConversationId(
  activeId: string | null,
  loadedId: string | null,
): string | null {
  if (activeId == null || loadedId !== activeId) return null;
  return activeId;
}

export function readConversationDetail(body: unknown): ConversationDetail | null {
  if (!body || typeof body !== 'object') return null;
  const conversation = (body as { conversation?: unknown }).conversation;
  if (!conversation || typeof conversation !== 'object') return null;
  const record = conversation as { id?: unknown; messages?: unknown };
  if (typeof record.id !== 'string' || record.id.length === 0) return null;
  if (!Array.isArray(record.messages)) return null;
  return conversation as ConversationDetail;
}
