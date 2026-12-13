'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';

import { useGlassTheme } from '@/components/glass/glass-theme';
import { shopperDeskLabel } from '@/lib/dealer/demo-org';
import { matchesInboxFilter } from '@/lib/dealer/format';
import {
  filterAfterThreadOpen,
  nextInboxSelection,
  readConversationDetail,
  readDeskFilter,
  threadHref,
  visibleConversationId,
} from '@/lib/dealer/inbox-selection';
import type {
  ConversationDetail,
  InboxFilter,
  InboxItem,
} from '@/lib/dealer/types';
import { ConversationPane } from './conversation-pane';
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
  const { rooftopId } = useGlassTheme();
  const [items, setItems] = useState(initialItems);
  const [conversation, setConversation] = useState<ConversationDetail | null>(
    initialConversation ?? previewConversation,
  );
  const [activeId, setActiveId] = useState<string | null>(
    selectedId ?? previewConversation?.id ?? null,
  );
  const [listOnly, setListOnly] = useState(selectedId == null);
  const [filter, setFilter] = useState<InboxFilter>(
    filterAfterThreadOpen(initialFilter, initialConversation ?? previewConversation),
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
  });
  latest.current = {
    initialItems,
    initialConversation,
    previewConversation,
    selectedId,
  };
  const serverId = selectedId ?? '';
  const appliedServerId = useRef(serverId);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    const requested = readDeskFilter(initialFilter);
    if (requested) setFilter(requested);
  }, [initialFilter]);

  useEffect(() => {
    if (appliedServerId.current === serverId) return;
    appliedServerId.current = serverId;
    const props = latest.current;
    setItems(props.initialItems);
    setConversation(
      props.initialConversation ?? (props.selectedId == null ? props.previewConversation : null),
    );
    setActiveId(props.selectedId ?? props.previewConversation?.id ?? null);
    setListOnly(props.selectedId == null);
    setLoadError(null);
  }, [serverId]);

  function openThread(id: string) {
    const decision = nextInboxSelection({
      openId: id,
      currentId: conversation?.id ?? null,
      previewId: previewConversation?.id ?? null,
    });
    setActiveId(decision.activeId);
    setListOnly(false);
    setLoadError(null);
    if (decision.visibleId == null) {
      setConversation(null);
    } else if (conversation?.id !== decision.visibleId && previewConversation?.id === decision.visibleId) {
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
      const response = await fetch(`/api/dealer/v1/leads/${encodeURIComponent(id)}`, {
        cache: 'no-store',
        headers: { accept: 'application/json' },
      });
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
      setLoadError(null);
    } catch {
      if (!alive.current || loadToken.current !== token) return;
      setLoadError('That conversation could not be loaded.');
    } finally {
      if (alive.current && loadToken.current === token) setLoadingId(null);
    }
  }

  const rooftopItems =
    rooftopId === 'all'
      ? items
      : items.filter(item => item.rooftopId === rooftopId);
  const visible = rooftopItems.filter(item => matchesInboxFilter(item, filter));
  const detail = visibleConversationId(activeId, conversation?.id ?? null)
    ? conversation
    : null;
  const showLoading = detail == null && loadingId != null && loadingId === activeId;

  return (
    <div className="row desk-split">
      <section
        className={`g card ${listOnly ? 'flex' : 'hidden md:flex'} min-h-0 flex-col gap-1.5`}
      >
        <div className="pills" style={{ marginBottom: 8 }}>
          {FILTERS.map(value => {
            const count = rooftopItems.filter(item =>
              matchesInboxFilter(item, value)
            ).length;
            const selected = filter === value;
            return (
              <button
                key={value}
                type="button"
                className={`pill${selected ? ' on' : ''}`}
                aria-pressed={selected}
                onClick={() => setFilter(value)}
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
                onClick={(event) => {
                  if (
                    event.defaultPrevented
                    || event.button !== 0
                    || event.metaKey
                    || event.altKey
                    || event.ctrlKey
                    || event.shiftKey
                  ) {
                    return;
                  }
                  event.preventDefault();
                  openThread(item.id);
                }}
              >
                <div className="av">{item.shopperFirstName.slice(0, 1)}</div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center' }}>
                    <b>{shopperDeskLabel(item.shopperFirstName, item.shopperRef)}</b>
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
                <StageChip stage={item.stage} label={item.stageLabel} />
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
              setConversation(next);
              setItems(nextItems);
              setActiveId(next.id);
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
