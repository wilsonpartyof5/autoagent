import { dealerTimeZone, lastActivityAt, matchesInboxFilter } from './format';
import type {
  ConversationDetail,
  ConversationStage,
  InboxFilter,
  InboxItem,
} from './types';

const DESK_TABS = ['needs_reply', 'in_chat', 'all'] as const;
export type DeskTab = (typeof DESK_TABS)[number];

export function readDeskFilter(
  value: string | null | undefined
): DeskTab | null {
  if (value === 'needs_reply' || value === 'in_chat' || value === 'all')
    return value;
  return null;
}

/** Bucket a thread would land in when the dealer has not picked a tab. */
export function filterForConversation(
  conversation: {
    needsReply: boolean;
    stage: ConversationStage;
  } | null
): DeskTab {
  if (!conversation) return 'needs_reply';
  if (conversation.needsReply) return 'needs_reply';
  if (
    conversation.stage === 'new_request' ||
    conversation.stage === 'in_conversation' ||
    conversation.stage === 'numbers_shared'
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
  conversation: { needsReply: boolean; stage: ConversationStage } | null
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

/**
 * Tab click URL. Replaces only `filter` and keeps the current path, so the
 * open lead and any other query params stay put.
 */
export function deskFilterHref(input: {
  pathname: string;
  search: string;
  filter: string;
}): string {
  const tab = readDeskFilter(input.filter);
  const raw = input.search.startsWith('?') ? input.search.slice(1) : input.search;
  const params = new URLSearchParams(raw);
  if (tab) params.set('filter', tab);
  const query = params.toString();
  const path = input.pathname || '/dealer/inbox';
  return query ? `${path}?${query}` : path;
}

export function deskFilterFromQuery(
  value: string | string[] | undefined
): string | null {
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
  loadedId: string | null
): string | null {
  if (activeId == null || loadedId !== activeId) return null;
  return activeId;
}

/**
 * The dealer picked this tab. A reply that moves the thread out of the bucket
 * keeps the tab; the open row stays in the list until they pick another tab
 * or another thread. Returns the id to retain, or null when the thread still
 * belongs on the tab.
 */
export function heldThreadForFilter(
  conversation: {
    id: string;
    needsReply: boolean;
    stage: ConversationStage;
  } | null,
  filter: InboxFilter
): string | null {
  if (!conversation) return null;
  if (matchesInboxFilter(conversation, filter)) return null;
  return conversation.id;
}

function scopeRooftop(
  items: readonly InboxItem[],
  rooftopId: string
): InboxItem[] {
  if (rooftopId === 'all') return [...items];
  return items.filter(item => item.rooftopId === rooftopId);
}

function insertByOpenedAt(
  items: readonly InboxItem[],
  row: InboxItem
): InboxItem[] {
  const at = Date.parse(row.openedAt);
  const index = items.findIndex(item => {
    const opened = Date.parse(item.openedAt);
    return !Number.isFinite(at) || !Number.isFinite(opened) || opened < at;
  });
  if (index < 0) return [...items, row];
  return [...items.slice(0, index), row, ...items.slice(index)];
}

/** List row fields taken from the open conversation so the chip matches the header. */
export function inboxItemFromConversation(
  conversation: ConversationDetail
): InboxItem {
  return {
    id: conversation.id,
    shopperFirstName: conversation.shopperFirstName,
    shopperRef: conversation.shopperRef,
    rooftopId: conversation.rooftopId,
    stage: conversation.stage,
    stageLabel: conversation.stageLabel,
    vehicleTitle: conversation.vehicleTitle,
    stockNumber: conversation.stockNumber,
    advertisedPriceCents: conversation.advertisedPriceCents,
    statedPriceCents: conversation.statedPriceCents,
    priceDiffers: conversation.priceDiffers,
    snippet: conversation.snippet,
    needsReply: conversation.needsReply,
    openedAt: conversation.openedAt,
    lastMessageAt: lastActivityAt(conversation.openedAt, conversation.messages),
    timeZone: dealerTimeZone(conversation.timeZone),
    replyDueAt: conversation.replyDueAt,
    sla: conversation.sla,
    fixtureLabel: conversation.fixtureLabel,
  };
}

/**
 * A shorter inbox payload is a refetch that has not landed. Keep every row
 * already on screen and overlay the rows that arrived. A payload that still
 * contains each previous id is the landed list and replaces it.
 */
export function mergeInboxItems(
  previous: readonly InboxItem[],
  incoming: readonly InboxItem[]
): InboxItem[] {
  if (incoming.length === 0) return [...previous];
  const incomingIds = new Set(incoming.map(item => item.id));
  const landed = previous.every(item => incomingIds.has(item.id));
  if (landed) return [...incoming];
  const incomingById = new Map(incoming.map(item => [item.id, item]));
  const merged = previous.map(item => incomingById.get(item.id) ?? item);
  const previousIds = new Set(previous.map(item => item.id));
  for (const item of incoming) {
    if (!previousIds.has(item.id)) merged.push(item);
  }
  return merged;
}

/** Put the open conversation's stage on its list row without dropping siblings. */
export function overlayOpenThread(
  items: readonly InboxItem[],
  conversation: ConversationDetail
): InboxItem[] {
  const row = inboxItemFromConversation(conversation);
  const index = items.findIndex(item => item.id === row.id);
  if (index < 0) return insertByOpenedAt(items, row);
  const next = items.slice();
  next[index] = row;
  return next;
}

/**
 * Rows for one tab. `heldId` is the open thread, kept in place when it no
 * longer matches, so the highlighted row and the header stay on the same thread.
 */
export function visibleInboxRows(
  items: readonly InboxItem[],
  filter: InboxFilter,
  heldId: string | null
): InboxItem[] {
  const matching = items.filter(item => matchesInboxFilter(item, filter));
  if (!heldId || matching.some(item => item.id === heldId)) return matching;
  const held = items.find(item => item.id === heldId);
  if (!held) return matching;
  return insertByOpenedAt(matching, held);
}

/** Rooftop scope first, then the tab. A held thread from another rooftop stays out. */
export function deskThreadRows(
  items: readonly InboxItem[],
  rooftopId: string,
  filter: InboxFilter,
  heldId: string | null
): InboxItem[] {
  return visibleInboxRows(scopeRooftop(items, rooftopId), filter, heldId);
}

/** The selected tab counts the rows on screen, including the retained open thread. */
export function inboxTabCount(
  items: readonly InboxItem[],
  rooftopId: string,
  selected: InboxFilter,
  tab: InboxFilter,
  heldId: string | null
): number {
  const scoped = scopeRooftop(items, rooftopId);
  if (tab !== selected) {
    return scoped.filter(item => matchesInboxFilter(item, tab)).length;
  }
  return visibleInboxRows(scoped, selected, heldId).length;
}

export type DeskListState = {
  items: readonly InboxItem[];
  filter: InboxFilter;
  heldThreadId: string | null;
  activeId: string | null;
};

export type AppliedDeskList = {
  items: InboxItem[];
  filter: InboxFilter;
  heldThreadId: string | null;
  activeId: string;
};

/**
 * After a send or any other stage change: keep the dealer's tab, keep this
 * thread selected, and do not swap in a shorter list. All stays All, so the
 * inbox preview that opens a thread there is left to the page that owns it.
 */
export function deskStateAfterStageChange(
  state: DeskListState,
  conversation: ConversationDetail,
  incomingItems: readonly InboxItem[]
): AppliedDeskList {
  return {
    items: overlayOpenThread(
      mergeInboxItems(state.items, incomingItems),
      conversation
    ),
    filter: state.filter,
    heldThreadId: heldThreadForFilter(conversation, state.filter),
    activeId: conversation.id,
  };
}

export function readConversationDetail(
  body: unknown
): ConversationDetail | null {
  if (!body || typeof body !== 'object') return null;
  const conversation = (body as { conversation?: unknown }).conversation;
  if (!conversation || typeof conversation !== 'object') return null;
  const record = conversation as { id?: unknown; messages?: unknown };
  if (typeof record.id !== 'string' || record.id.length === 0) return null;
  if (!Array.isArray(record.messages)) return null;
  return conversation as ConversationDetail;
}
