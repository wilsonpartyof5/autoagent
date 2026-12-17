'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';

import { useGlassTheme } from '@/components/glass/glass-theme';
import { shopperDeskLabel } from '@/lib/dealer/demo-org';
import {
  deskFilterHref,
  deskStateAfterStageChange,
  deskThreadRows,
  filterAfterThreadOpen,
  heldThreadForFilter,
  inboxTabCount,
  mergeInboxItems,
  nextInboxSelection,
  overlayOpenThread,
  readConversationDetail,
  threadHref,
  visibleConversationId,
} from '@/lib/dealer/inbox-selection';
import type {
  ConversationDetail,
  InboxFilter,
  InboxItem,
} from '@/lib/dealer/types';
import { ConversationPane } from './conversation-pane';
import { ActivityStamp } from './local-stamp';
import { filterLabel, PriceLine, SlaText, StageChip } from './stage-chip';

const FILTERS: InboxFilter[] = ['needs_reply', 'in_chat', 'all'];

export function InboxDesk({
  initialItems,
  initialConversation,
  previewConversation = null,
  selectedId,
  initialFilter = null,
}: {
  initialItems: InboxItem[];
  initialConversation: ConversationDetail | null;
  /** Desktop split fills the detail pane with this thread until a row is opened. */
  previewConversation?: ConversationDetail | null;
  selectedId: string | null;
  /** Tab from the desk URL. All stays All when a thread in another bucket is opened. */
  initialFilter?: string | null;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const { rooftopId } = useGlassTheme();
  const opened = initialConversation ?? previewConversation;
  const [items, setItems] = useState(initialItems);
  const [conversation, setConversation] = useState<ConversationDetail | null>(
    opened
  );
  const [activeId, setActiveId] = useState<string | null>(
    selectedId ?? previewConversation?.id ?? null
  );
  const [listOnly, setListOnly] = useState(selectedId == null);
  const [filter, setFilter] = useState<InboxFilter>(
    filterAfterThreadOpen(initialFilter, opened)
  );
  /** Open thread kept on this tab after its stage leaves the bucket. */
  const [heldThreadId, setHeldThreadId] = useState<string | null>(
    heldThreadForFilter(opened, filterAfterThreadOpen(initialFilter, opened))
  );
  const [loadingId, setLoadingId] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const loadToken = useRef(0);
  const alive = useRef(true);
  const latest = useRef({
    initialItems,
    initialConversation,
    previewConversation,
    selectedId,
    initialFilter,
  });
  latest.current = {
    initialItems,
    initialConversation,
    previewConversation,
    selectedId,
    initialFilter,
  };
  const deskRef = useRef({ items, filter, heldThreadId, activeId });
  deskRef.current = { items, filter, heldThreadId, activeId };
  const serverId = selectedId ?? '';
  const appliedServerId = useRef(serverId);
  const seenItems = useRef(initialItems);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const openedForFilter = useRef(opened);
  openedForFilter.current = opened;

  useEffect(() => {
    const tab = filterAfterThreadOpen(initialFilter, openedForFilter.current);
    if (deskRef.current.filter !== tab) setHeldThreadId(null);
    setFilter(tab);
  }, [initialFilter]);

  useEffect(() => {
    const props = latest.current;
    if (appliedServerId.current !== serverId) {
      appliedServerId.current = serverId;
      seenItems.current = props.initialItems;
      const open =
        props.initialConversation ??
        (props.selectedId == null ? props.previewConversation : null);
      const tab = filterAfterThreadOpen(props.initialFilter, open);
      setItems(props.initialItems);
      setConversation(open);
      setActiveId(props.selectedId ?? props.previewConversation?.id ?? null);
      setListOnly(props.selectedId == null);
      setFilter(tab);
      setHeldThreadId(heldThreadForFilter(open, tab));
      setLoadError(null);
      return;
    }
    if (seenItems.current === props.initialItems) return;
    seenItems.current = props.initialItems;
    setItems(prev => mergeInboxItems(prev, props.initialItems));
  }, [serverId, initialItems]);

  function openThread(id: string) {
    const decision = nextInboxSelection({
      openId: id,
      currentId: conversation?.id ?? null,
      previewId: previewConversation?.id ?? null,
    });
    setActiveId(decision.activeId);
    if (id !== activeId) setHeldThreadId(null);
    setListOnly(false);
    setLoadError(null);
    if (decision.visibleId == null) {
      setConversation(null);
    } else if (
      conversation?.id !== decision.visibleId &&
      previewConversation?.id === decision.visibleId
    ) {
      setConversation(previewConversation);
    }
    router.push(threadHref(id, filter));
    void loadThread(id);
  }

  async function loadThread(id: string) {
    if (!id) return;
    const token = ++loadToken.current;
    setLoadingId(id);
    try {
      const response = await fetch(
        `/api/dealer/v1/leads/${encodeURIComponent(id)}`,
        {
          cache: 'no-store',
          headers: { accept: 'application/json' },
        }
      );
      if (!alive.current || loadToken.current !== token) return;
      if (!response.ok) {
        setLoadError('That conversation could not be loaded.');
        return;
      }
      const next = readConversationDetail(await response.json());
      if (!alive.current || loadToken.current !== token) return;
      if (!next || next.id !== id) {
        setLoadError('That conversation could not be loaded.');
        return;
      }
      setConversation(next);
      setHeldThreadId(heldThreadForFilter(next, deskRef.current.filter));
      setLoadError(null);
    } catch {
      if (!alive.current || loadToken.current !== token) return;
      setLoadError('That conversation could not be loaded.');
    } finally {
      if (alive.current && loadToken.current === token) setLoadingId(null);
    }
  }

  const projected =
    conversation && activeId && conversation.id === activeId
      ? overlayOpenThread(items, conversation)
      : items;
  const heldId =
    heldThreadId != null && heldThreadId === activeId ? heldThreadId : null;
  const visible = deskThreadRows(projected, rooftopId, filter, heldId);
  const detail = visibleConversationId(activeId, conversation?.id ?? null)
    ? conversation
    : null;
  const showLoading =
    detail == null && loadingId != null && loadingId === activeId;

  return (
    <div className="row desk-split">
      <section
        className={`g card ${listOnly ? 'flex' : 'hidden md:flex'} min-h-0 flex-col gap-1.5`}
      >
        <div className="pills" style={{ marginBottom: 8 }}>
          {FILTERS.map(value => {
            const count = inboxTabCount(
              projected,
              rooftopId,
              filter,
              value,
              heldId
            );
            const selected = filter === value;
            return (
              <button
                key={value}
                type="button"
                className={`pill${selected ? ' on' : ''}`}
                aria-pressed={selected}
                onClick={() => {
                  if (value === filter) return;
                  setFilter(value);
                  setHeldThreadId(null);
                  router.replace(
                    deskFilterHref({
                      pathname,
                      search: window.location.search,
                      filter: value,
                    }),
                    { scroll: false }
                  );
                }}
              >
                {filterLabel(value)} {count}
              </button>
            );
          })}
        </div>
        {visible.length === 0 ? (
          <p className="mut" style={{ padding: 16 }}>
            Nothing in this filter.
          </p>
        ) : (
          visible.map(item => {
            const selected = item.id === activeId;
            return (
              <Link
                key={item.id}
                href={threadHref(item.id, filter)}
                aria-current={selected ? 'page' : undefined}
                className={`lead${selected ? ' on' : ''}`}
                onClick={event => {
                  if (
                    event.defaultPrevented ||
                    event.button !== 0 ||
                    event.metaKey ||
                    event.altKey ||
                    event.ctrlKey ||
                    event.shiftKey
                  ) {
                    return;
                  }
                  event.preventDefault();
                  openThread(item.id);
                }}
              >
                <div className="av">{item.shopperFirstName.slice(0, 1)}</div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div className="thread-top">
                    <b className="thread-label">
                      {shopperDeskLabel(item.shopperFirstName, item.shopperRef)}
                    </b>
                    <ActivityStamp iso={item.lastMessageAt} timeZone={item.timeZone} />
                  </div>
                  <div className="thread-meta">
                    <StageChip stage={item.stage} label={item.stageLabel} />
                    <SlaText sla={item.sla} />
                  </div>
                  <div className="mut">{item.vehicleTitle}</div>
                  {item.fixtureLabel ? (
                    <div className="mut">{item.fixtureLabel}</div>
                  ) : null}
                  <div
                    style={{
                      fontSize: 12,
                      marginTop: 4,
                      whiteSpace: 'nowrap',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                    }}
                  >
                    {item.snippet}
                  </div>
                  <PriceLine
                    advertisedPriceCents={item.advertisedPriceCents}
                    statedPriceCents={item.statedPriceCents}
                    priceDiffers={item.priceDiffers}
                  />
                </div>
              </Link>
            );
          })
        )}
      </section>
      <section
        className={`g card ${listOnly ? 'hidden md:flex' : 'flex'} min-h-0 flex-col gap-3`}
      >
        {detail ? (
          <ConversationPane
            key={detail.id}
            conversation={detail}
                onUpdated={(next, nextItems) => {
                  loadToken.current += 1;
                  const applied = deskStateAfterStageChange(
                    deskRef.current,
                    next,
                    nextItems
                  );
              setConversation(next);
              setItems(applied.items);
              setFilter(applied.filter);
              setHeldThreadId(applied.heldThreadId);
              setActiveId(applied.activeId);
            }}
          />
        ) : showLoading ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
            <p className="t">Loading conversation…</p>
          </div>
        ) : loadError && activeId ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
            <p className="t">Conversation unavailable</p>
            <p className="mut">{loadError}</p>
          </div>
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
            <p className="t">Select a conversation</p>
            <p className="mut">The thread and composer open in this pane.</p>
          </div>
        )}
      </section>
    </div>
  );
}
