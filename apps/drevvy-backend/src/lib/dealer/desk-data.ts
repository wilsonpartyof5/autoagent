import { CLOSE_FEE_CENTS, CLOSE_FEE_COPY, isOpenStage, RANGE_LABEL } from './format';
import {
  isolatedConversation,
  isolatedInboxItems,
  isIsolatedThreadId,
  threadFixtureEnabled,
} from './isolated-thread';
import {
  analyticsForLiveBundle,
  listLiveInbox,
  liveBilling,
  loadLiveDeskBundle,
  presentLiveConversation,
} from './live-store';
import {
  allInboxItems,
  analyticsSummary,
  billingSnapshot,
  presentConversation,
} from './mock';
import { isLiveDealerSession, sessionRooftopIds, type DealerSession } from './session';
import type {
  AnalyticsRange,
  AnalyticsSummary,
  BillingSnapshot,
  ConversationDetail,
  InboxItem,
} from './types';

export type DeskInboxPayload = {
  source: 'live' | 'mock';
  items: InboxItem[];
  preview: ConversationDetail | null;
};

export async function loadDeskInbox(session: DealerSession | null): Promise<DeskInboxPayload> {
  if (isLiveDealerSession(session)) {
    if (session.rooftops.length === 0) {
      return { source: 'live', items: [], preview: null };
    }
    const items = await listLiveInbox(session, 'all', null);
    if (items) {
      const previewId = items.find((item) => item.stage === 'numbers_shared')?.id
        ?? items.find((item) => isOpenStage(item.stage))?.id
        ?? items[0]?.id
        ?? null;
      const preview = previewId ? await presentLiveConversation(session, previewId) : null;
      return { source: 'live', items, preview };
    }
    return { source: 'live', items: [], preview: null };
  }
  const fixtures = threadFixtureEnabled() ? isolatedInboxItems('all') : [];
  return {
    source: 'mock',
    items: [...fixtures, ...allInboxItems()],
    preview: fixtures[0] ? isolatedConversation(fixtures[0].id) : presentConversation('conv_tucson'),
  };
}

export async function loadDeskConversation(
  session: DealerSession | null,
  leadId: string,
): Promise<{ source: 'live' | 'mock'; items: InboxItem[]; conversation: ConversationDetail | null }> {
  if (isLiveDealerSession(session)) {
    if (session.rooftops.length === 0) {
      return { source: 'live', items: [], conversation: null };
    }
    const [conversation, items] = await Promise.all([
      presentLiveConversation(session, leadId, new Date(), 'detail'),
      listLiveInbox(session, 'all', null),
    ]);
    return { source: 'live', items: items ?? [], conversation };
  }
  if (threadFixtureEnabled() && isIsolatedThreadId(leadId)) {
    return {
      source: 'mock',
      items: [...isolatedInboxItems('all'), ...allInboxItems()],
      conversation: isolatedConversation(leadId),
    };
  }
  return {
    source: 'mock',
    items: allInboxItems(),
    conversation: presentConversation(leadId),
  };
}

function emptyLiveAnalytics(ranges: AnalyticsRange[]): AnalyticsSummary[] {
  return ranges.map((range) => ({
    source: 'live' as const,
    range,
    rangeLabel: RANGE_LABEL[range],
    replyRate: 0,
    medianFirstReplyMinutes: 0,
    conversationsStarted: 0,
    conversationsClosed: 0,
    numbersShared: 0,
  }));
}

function emptyLiveBilling(session: DealerSession): BillingSnapshot {
  return {
    source: 'live',
    role: session.role,
    dayToDay: 'free',
    closeFeeCents: CLOSE_FEE_CENTS,
    closeFeeLabel: CLOSE_FEE_COPY,
    paymentMethod: null,
    charges: [],
  };
}

export async function loadDeskAnalytics(session: DealerSession | null): Promise<AnalyticsSummary[]> {
  const ranges: AnalyticsRange[] = ['7d', '30d', '90d'];
  if (isLiveDealerSession(session)) {
    if (session.rooftops.length === 0) return emptyLiveAnalytics(ranges);
    const bundle = await loadLiveDeskBundle(sessionRooftopIds(session, null));
    if (bundle) return analyticsForLiveBundle(bundle, ranges);
    return emptyLiveAnalytics(ranges);
  }
  return ranges.map((range) => analyticsSummary(range));
}

export async function loadDeskBilling(session: DealerSession | null): Promise<BillingSnapshot> {
  if (isLiveDealerSession(session)) {
    if (session.rooftops.length === 0) return emptyLiveBilling(session);
    const live = await liveBilling(session);
    if (live) return live;
    return emptyLiveBilling(session);
  }
  return billingSnapshot();
}
