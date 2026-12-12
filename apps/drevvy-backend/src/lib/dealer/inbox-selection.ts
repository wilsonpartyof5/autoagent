import type { ConversationDetail } from './types';

/** Canonical desk URL for one conversation. */
export function threadHref(id: string): string {
  return `/dealer/leads/${encodeURIComponent(id)}`;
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
