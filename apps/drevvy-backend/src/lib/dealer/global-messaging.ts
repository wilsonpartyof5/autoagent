/**
 * Read-only cross-dealer threads for an Alpha Admin.
 *
 * Gate: requireAlphaAdminApi requires both ADMIN_EMAILS and
 * profiles.platform_role = platform_admin. The service-role read runs only
 * after record_alpha_admin_access succeeds. A failed audit returns 500 and
 * no thread rows. Per-dealer inbox routes still use requireDealerApi.
 */

import { NextResponse } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';

import { isAdminAuthFailure, requireAlphaAdminApi } from '@/lib/admin/guard';
import { createAdminClient } from '@/lib/supabase/admin';

import { rejectDealerInspectBypass } from './inspect-isolation';
import {
  DealerDeskQueryError,
  deriveConversationStage,
  MESSAGE_LIST_OPTIONS,
  selectInBatches,
  shopperRefFromDealId,
} from './live-store';
import { isOpenStage, STAGE_LABEL, vehicleTitleFromSnapshot } from './format';
import {
  DealerAuthError,
  dealerAuthErrorResponse,
  userFromRequest,
  userIsPlatformAdmin,
} from './session';
import type { ConversationStage, MessageAuthor } from './types';

export const GLOBAL_THREAD_LIMIT = 200;
const MESSAGE_ROW_LIMIT = 5000;
const PREVIEW_LENGTH = 140;
const DEAL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const GLOBAL_CONVERSATION_COLUMNS = 'deal_id, rooftop_id, opener, created_at, first_reply_at, stated_price_cents, dealer_marked_sold_at, otd_itemized_at, match_method';
export const GLOBAL_MESSAGE_COLUMNS = 'id, deal_id, author, body, sent_at';
export const GLOBAL_DEALERSHIP_COLUMNS = 'id, name';
export const GLOBAL_DEAL_COLUMNS = 'id, status, vehicle_snapshot';
export const GLOBAL_LIFECYCLE_COLUMNS = 'deal_id, end_state, bought';

export type GlobalThreadMessage = {
  id: string;
  author: MessageAuthor;
  body: string;
  sentAt: string;
};

export type GlobalThreadSummary = {
  dealId: string;
  dealershipName: string;
  /** Always the anonymous desk label. Never a real shopper name. */
  shopperFirstName: string;
  /** Opaque desk reference, the same shape as the dealer inbox. */
  shopperRef: string;
  /** Year, make, model, and trim from the deal snapshot. Null when none is stored. */
  vehicleTitle: string | null;
  lastMessagePreview: string;
  lastMessageAt: string;
  stage: ConversationStage;
  stageLabel: string;
  /** No per-user read cursor exists. True when the latest message still needs a salesperson reply. */
  needsReply: boolean;
  /** True when the conversation was opened with match_method qa_allowlist. */
  qa: boolean;
};

export type GlobalThreadDetail = GlobalThreadSummary & {
  messages: GlobalThreadMessage[];
};

export type GlobalThreadListResult = {
  threads: GlobalThreadSummary[];
  capped: boolean;
};

export type GlobalThreadRead =
  | { status: 'ok'; thread: GlobalThreadDetail }
  | { status: 'not_found' }
  | { status: 'unavailable' };

export type GlobalMessageSource = {
  id: string;
  author: string;
  body: string;
  sentAt: string;
};

export type GlobalConversationSource = {
  dealId: string;
  dealershipName: string;
  shopperFirstName: string | null;
  opener: string | null;
  createdAt: string;
  firstReplyAt: string | null;
  statedPriceCents: number | null;
  dealerMarkedSoldAt: string | null;
  otdItemizedAt: string | null;
  dealStatus: string | null;
  endState: string | null;
  bought: boolean | null;
  matchMethod: string | null;
  vehicleSnapshot: unknown;
  messages: GlobalMessageSource[];
};

type ConversationRow = {
  deal_id: string;
  rooftop_id: string;
  shopper_first_name: string | null;
  opener: string | null;
  created_at: string;
  first_reply_at: string | null;
  stated_price_cents: number | null;
  dealer_marked_sold_at: string | null;
  otd_itemized_at: string | null;
  match_method?: string | null;
};

type MessageRow = {
  id: string;
  deal_id: string;
  author: string;
  body: string;
  sent_at: string;
};

export type GlobalAdminActor = {
  userId: string;
  email: string;
};

export type GlobalMessagingDeps = {
  authorize: (request: Request) => Promise<GlobalAdminActor>;
  auditAccess: (actor: GlobalAdminActor, route: string) => Promise<void>;
  listThreads: () => Promise<GlobalThreadListResult | null>;
  readThread: (dealId: string) => Promise<GlobalThreadRead>;
};

export async function authorizeGlobalAlphaAdmin(
  request?: Request,
  deps?: {
    emails?: string | null;
    getUser: () => Promise<{ id: string; email?: string | null } | null>;
    platformRole: (userId: string) => Promise<string | null>;
  },
): Promise<GlobalAdminActor> {
  const user = deps
    ? await deps.getUser()
    : await userFromRequest(request, { fresh: true });
  if (!user) throw new DealerAuthError('Sign in is required.', 401, 'unauthorized');

  const result = await requireAlphaAdminApi({
    fresh: true,
    deps: {
      preview: false,
      emails: deps ? deps.emails : process.env.ADMIN_EMAILS,
      getUser: async () => ({ id: user.id, email: user.email }),
      platformRole: deps
        ? deps.platformRole
        : async (userId) => (await userIsPlatformAdmin(userId) ? 'platform_admin' : null),
    },
  });
  if (isAdminAuthFailure(result)) {
    if (result.status === 503) {
      throw new DealerAuthError('Alpha Admin access is unavailable.', 503, 'service_unavailable');
    }
    throw new DealerAuthError('Alpha Admin access is required.', 403, 'forbidden');
  }
  return { userId: result.userId, email: result.email };
}

function isAuthor(value: string): value is MessageAuthor {
  return value === 'drevvy' || value === 'shopper' || value === 'salesperson';
}

function preview(body: string): string {
  const flat = body.replace(/\s+/g, ' ').trim();
  if (flat.length <= PREVIEW_LENGTH) return flat;
  return `${flat.slice(0, PREVIEW_LENGTH - 1)}…`;
}

function dealershipName(raw: string | null | undefined): string {
  const name = raw?.trim() ?? '';
  return name.length > 0 ? name.slice(0, 120) : 'Dealership';
}

function orderedMessages(source: GlobalConversationSource): GlobalThreadMessage[] {
  const persisted = source.messages
    .filter((message) => message.body.trim().length > 0 && isAuthor(message.author))
    .map((message) => ({
      id: message.id,
      author: message.author as MessageAuthor,
      body: message.body.trim(),
      sentAt: message.sentAt,
    }))
    .sort((a, b) => a.sentAt.localeCompare(b.sentAt) || a.id.localeCompare(b.id));
  if (persisted.length > 0) return persisted;
  const opener = source.opener?.trim() ?? '';
  if (!opener) return [];
  return [{
    id: 'opener',
    author: 'drevvy',
    body: opener,
    sentAt: source.createdAt,
  }];
}

export function projectGlobalThread(source: GlobalConversationSource): GlobalThreadDetail {
  const messages = orderedMessages(source);
  const last = messages[messages.length - 1];
  const firstReplyAt = source.firstReplyAt
    ?? messages.find((message) => message.author === 'salesperson')?.sentAt
    ?? null;
  const stage = deriveConversationStage({
    dealStatus: source.dealStatus,
    endState: source.endState,
    bought: source.bought,
    dealerMarkedSoldAt: source.dealerMarkedSoldAt,
    otdItemizedAt: source.otdItemizedAt,
    statedPriceCents: source.statedPriceCents,
    firstReplyAt,
    hasSalespersonMessage: messages.some((message) => message.author === 'salesperson'),
  });
  const needsReply = isOpenStage(stage) && (last?.author === 'shopper' || last?.author === 'drevvy');
  return {
    dealId: source.dealId,
    dealershipName: dealershipName(source.dealershipName),
    shopperFirstName: 'A shopper',
    shopperRef: shopperRefFromDealId(source.dealId),
    vehicleTitle: vehicleTitleFromSnapshot(source.vehicleSnapshot),
    lastMessagePreview: preview(last?.body ?? source.opener ?? ''),
    lastMessageAt: last?.sentAt ?? source.createdAt,
    stage,
    stageLabel: STAGE_LABEL[stage],
    needsReply,
    qa: source.matchMethod === 'qa_allowlist',
    messages,
  };
}

export function projectGlobalThreads(sources: readonly GlobalConversationSource[]): GlobalThreadSummary[] {
  return sources
    .map((source) => {
      const detail = projectGlobalThread(source);
      const summary: GlobalThreadSummary = {
        dealId: detail.dealId,
        dealershipName: detail.dealershipName,
        shopperFirstName: detail.shopperFirstName,
        shopperRef: detail.shopperRef,
        vehicleTitle: detail.vehicleTitle,
        lastMessagePreview: detail.lastMessagePreview,
        lastMessageAt: detail.lastMessageAt,
        stage: detail.stage,
        stageLabel: detail.stageLabel,
        needsReply: detail.needsReply,
        qa: detail.qa,
      };
      return summary;
    })
    .sort((a, b) => {
      const time = Date.parse(b.lastMessageAt) - Date.parse(a.lastMessageAt);
      if (time !== 0 && Number.isFinite(time)) return time;
      return a.dealId.localeCompare(b.dealId);
    });
}

export function toGlobalSources(input: {
  conversations: ConversationRow[];
  dealerships: Array<{ id: string; name: string | null }>;
  messages: MessageRow[];
  deals: Array<{ id: string; status: string | null; vehicle_snapshot?: unknown }>;
  lifecycle: Array<{ deal_id: string; end_state: string | null; bought: boolean | null }>;
}): GlobalConversationSource[] {
  const names = new Map(input.dealerships.map((row) => [row.id, row.name]));
  const deals = new Map(input.deals.map((row) => [row.id, row]));
  const lifecycle = new Map(input.lifecycle.map((row) => [row.deal_id, row]));
  const messages = new Map<string, GlobalMessageSource[]>();
  for (const row of input.messages) {
    const list = messages.get(row.deal_id) ?? [];
    list.push({
      id: row.id,
      author: row.author,
      body: row.body,
      sentAt: row.sent_at,
    });
    messages.set(row.deal_id, list);
  }
  return input.conversations
    .filter((row) => DEAL_ID.test(row.deal_id))
    .map((row) => {
      const life = lifecycle.get(row.deal_id);
      return {
        dealId: row.deal_id,
        dealershipName: names.get(row.rooftop_id) ?? 'Dealership',
        shopperFirstName: null,
        opener: row.opener,
        createdAt: row.created_at,
        firstReplyAt: row.first_reply_at,
        statedPriceCents: row.stated_price_cents,
        dealerMarkedSoldAt: row.dealer_marked_sold_at,
        otdItemizedAt: row.otd_itemized_at,
        dealStatus: deals.get(row.deal_id)?.status ?? null,
        endState: life?.end_state ?? null,
        bought: life?.bought ?? null,
        matchMethod: typeof row.match_method === 'string' ? row.match_method : null,
        vehicleSnapshot: deals.get(row.deal_id)?.vehicle_snapshot ?? null,
        messages: messages.get(row.deal_id) ?? [],
      };
    });
}

const PRIVATE_NO_STORE = { 'Cache-Control': 'private, no-store' };

function globalJson(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: PRIVATE_NO_STORE });
}

function globalErrorResponse(error: unknown): NextResponse {
  if (error instanceof DealerAuthError) {
    const response = dealerAuthErrorResponse(error);
    response.headers.set('Cache-Control', 'private, no-store');
    return response;
  }
  console.error(JSON.stringify({
    event: 'global_messaging_failed',
    message: error instanceof Error ? error.message : 'unknown',
  }));
  return globalJson({ error: 'internal_error' }, 500);
}

async function auditedActor(
  request: Request,
  deps: GlobalMessagingDeps,
): Promise<GlobalAdminActor | NextResponse> {
  let actor: GlobalAdminActor;
  try {
    actor = await deps.authorize(request);
  } catch (error) {
    return globalErrorResponse(error);
  }
  try {
    await deps.auditAccess(actor, new URL(request.url).pathname);
  } catch (error) {
    if (error instanceof DealerAuthError) return globalErrorResponse(error);
    return globalJson({ error: 'audit_failed' }, 500);
  }
  return actor;
}

export async function handleListGlobalThreads(
  request: Request,
  deps: GlobalMessagingDeps,
): Promise<NextResponse> {
  const blocked = rejectDealerInspectBypass(request);
  if (blocked) return blocked;
  const actor = await auditedActor(request, deps);
  if (actor instanceof NextResponse) return actor;
  try {
    const listed = await deps.listThreads();
    if (!listed) return globalJson({ error: 'unavailable' }, 503);
    return globalJson({
      source: 'live',
      threads: listed.threads,
      capped: listed.capped,
    });
  } catch (error) {
    return globalErrorResponse(error);
  }
}

export async function handleReadGlobalThread(
  request: Request,
  dealId: string,
  deps: GlobalMessagingDeps,
): Promise<NextResponse> {
  const blocked = rejectDealerInspectBypass(request);
  if (blocked) return blocked;
  const actor = await auditedActor(request, deps);
  if (actor instanceof NextResponse) return actor;
  if (!DEAL_ID.test(dealId)) {
    return globalJson({ error: 'not_found' }, 404);
  }
  try {
    const result = await deps.readThread(dealId);
    if (result.status === 'unavailable') {
      return globalJson({ error: 'unavailable' }, 503);
    }
    if (result.status === 'not_found') {
      return globalJson({ error: 'not_found' }, 404);
    }
    return globalJson({ source: 'live', thread: result.thread });
  } catch (error) {
    return globalErrorResponse(error);
  }
}

function adminOrNull(): SupabaseClient | null {
  if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) return null;
  try {
    return createAdminClient();
  } catch {
    return null;
  }
}

async function selectMessageRows(
  supabase: SupabaseClient,
  dealIds: string[],
): Promise<MessageRow[] | null> {
  try {
    return await selectInBatches<MessageRow>(
      supabase,
      'shopper_dealer_messages',
      GLOBAL_MESSAGE_COLUMNS,
      'deal_id',
      dealIds,
      MESSAGE_LIST_OPTIONS,
    );
  } catch (error) {
    if (error instanceof DealerDeskQueryError) return null;
    throw error;
  }
}

async function selectRows<T>(
  supabase: SupabaseClient,
  table: string,
  columns: string,
  column: string,
  ids: string[],
): Promise<T[] | null> {
  if (ids.length === 0) return [];
  const { data, error } = await supabase.from(table).select(columns).in(column, ids).limit(MESSAGE_ROW_LIMIT);
  if (error) {
    if (/does not exist|schema cache|column/i.test(error.message)) return [];
    console.error(JSON.stringify({ event: 'global_messaging_query_failed', table, message: error.message }));
    return null;
  }
  return (data ?? []) as T[];
}

async function sourcesForConversations(
  supabase: SupabaseClient,
  conversations: ConversationRow[],
): Promise<GlobalConversationSource[] | null> {
  const dealIds = [...new Set(conversations.map((row) => row.deal_id))];
  const rooftopIds = [...new Set(conversations.map((row) => row.rooftop_id))];
  const [dealerships, messages, deals, lifecycle] = await Promise.all([
    selectRows<{ id: string; name: string | null }>(supabase, 'dealerships', GLOBAL_DEALERSHIP_COLUMNS, 'id', rooftopIds),
    selectMessageRows(supabase, dealIds),
    selectRows<{ id: string; status: string | null; vehicle_snapshot?: unknown }>(
      supabase,
      'shopper_deals',
      GLOBAL_DEAL_COLUMNS,
      'id',
      dealIds,
    ),
    selectRows<{ deal_id: string; end_state: string | null; bought: boolean | null }>(
      supabase,
      'shopper_deal_lifecycle',
      GLOBAL_LIFECYCLE_COLUMNS,
      'deal_id',
      dealIds,
    ),
  ]);
  if (!dealerships || !messages || !deals || !lifecycle) return null;
  return toGlobalSources({ conversations, dealerships, messages, deals, lifecycle });
}

async function readGlobalThreadSummaries(): Promise<GlobalThreadListResult | null> {
  const supabase = adminOrNull();
  if (!supabase) return null;
  const loaded = await supabase
    .from('shopper_dealer_conversations')
    .select(GLOBAL_CONVERSATION_COLUMNS)
    .order('created_at', { ascending: false })
    .limit(GLOBAL_THREAD_LIMIT);
  if (loaded.error) {
    console.error(JSON.stringify({
      event: 'global_messaging_query_failed',
      table: 'shopper_dealer_conversations',
      message: loaded.error.message,
    }));
    return null;
  }
  const conversations = (loaded.data ?? []) as ConversationRow[];
  const sources = await sourcesForConversations(supabase, conversations);
  if (!sources) return null;
  return {
    threads: projectGlobalThreads(sources),
    capped: conversations.length >= GLOBAL_THREAD_LIMIT,
  };
}

async function readGlobalThread(dealId: string): Promise<GlobalThreadRead> {
  const supabase = adminOrNull();
  if (!supabase) return { status: 'unavailable' };
  const loaded = await supabase
    .from('shopper_dealer_conversations')
    .select(GLOBAL_CONVERSATION_COLUMNS)
    .eq('deal_id', dealId)
    .maybeSingle();
  if (loaded.error) {
    console.error(JSON.stringify({
      event: 'global_messaging_query_failed',
      table: 'shopper_dealer_conversations',
      message: loaded.error.message,
    }));
    return { status: 'unavailable' };
  }
  if (!loaded.data) return { status: 'not_found' };
  const sources = await sourcesForConversations(supabase, [loaded.data as ConversationRow]);
  if (!sources) return { status: 'unavailable' };
  const source = sources[0];
  if (!source) return { status: 'not_found' };
  return { status: 'ok', thread: projectGlobalThread(source) };
}

async function recordGlobalAccess(actor: GlobalAdminActor, route: string): Promise<void> {
  const admin = createAdminClient();
  const { error } = await admin.rpc('record_alpha_admin_access', {
    p_admin_user_id: actor.userId,
    p_admin_email: actor.email,
    p_route: route,
    p_ip_hash: null,
  });
  if (error) {
    console.error(JSON.stringify({ event: 'alpha_admin_audit_failed' }));
    throw new Error('audit_failed');
  }
}

export async function loadGlobalThreadListForCurrentAdmin(): Promise<GlobalThreadListResult | null> {
  const actor = await authorizeGlobalAlphaAdmin(undefined);
  await recordGlobalAccess(actor, '/dealer/global');
  return readGlobalThreadSummaries();
}

export async function loadGlobalThreadForCurrentAdmin(dealId: string): Promise<GlobalThreadRead> {
  const actor = await authorizeGlobalAlphaAdmin(undefined);
  await recordGlobalAccess(actor, '/dealer/global');
  if (!DEAL_ID.test(dealId)) return { status: 'not_found' };
  return readGlobalThread(dealId);
}

export const liveGlobalMessagingDeps: GlobalMessagingDeps = {
  authorize: (request) => authorizeGlobalAlphaAdmin(request),
  auditAccess: (actor, route) => recordGlobalAccess(actor, route),
  listThreads: () => readGlobalThreadSummaries(),
  readThread: (dealId) => readGlobalThread(dealId),
};
