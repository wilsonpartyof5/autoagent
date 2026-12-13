import { createHash } from 'node:crypto';

import { createAdminClient } from '@/lib/supabase/admin';

import {
  adminJson,
  isAdminAuthFailure,
  requireAlphaAdminApi,
  type AdminAuthOptions,
  type AlphaAdminIdentity,
} from './guard';

const ROOFTOP_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const PREVIEW_ROOFTOP_ID = '00000000-0000-4000-8000-000000000001';

export type InspectRooftop = {
  id: string;
  name: string;
  qa: boolean;
};

export type InspectMeta = {
  mode: 'alpha_admin_read_only';
  rooftopId: string;
  rooftopName: string;
  inspectedAt: string;
};

export type InspectSummary = {
  inspect: InspectMeta;
  inbox: { open: number; awaitingReply: number; sold: number };
  analytics: {
    conversations: number;
    replied: number;
    otdShares: number;
    itemized: number;
    markedSold: number;
  };
  team: Array<{ role: string; count: number }>;
};

export type AccessAudit = {
  userId: string;
  email: string;
  route: string;
  ipHash: string | null;
};

export type InspectionAudit = AccessAudit & {
  rooftopId: string;
  action: 'dashboard' | 'analytics';
};

export type AlphaAdminDeps = {
  requireAlphaAdmin: typeof requireAlphaAdminApi;
  recordAccess: (input: AccessAudit) => Promise<void>;
  recordInspection: (input: InspectionAudit) => Promise<void>;
  loadKpis: (days: number) => Promise<unknown>;
  listRooftops: () => Promise<InspectRooftop[]>;
  loadSummary: (rooftopId: string) => Promise<InspectSummary | null>;
};

export function hashClientIp(ip: string | null | undefined): string | null {
  const value = ip?.split(',')[0]?.trim() ?? '';
  if (!value) return null;
  return createHash('sha256').update(value).digest('hex');
}

export function requestIpHash(request: Request): string | null {
  return hashClientIp(
    request.headers.get('x-forwarded-for') ?? request.headers.get('x-real-ip'),
  );
}

export function clampKpiDays(raw: number): number {
  if (!Number.isFinite(raw)) return 30;
  return Math.min(92, Math.max(1, Math.trunc(raw)));
}

export function previewPlatformKpis(days = 30) {
  const empty = {
    window_days: clampKpiDays(days),
    generated_at: new Date(0).toISOString(),
    preview: true,
    active_shoppers: {
      dau: 0, wau: 0, mau: 0, window_active: 0, new_shoppers: 0, returning_shoppers: 0,
    },
    searches_and_discovery: {
      searches: { available: false, total: 0, by_mode: {}, zero_result_rate: null, top_make_model: [] },
      fair_use: { available: false, total_asks: 0, cap_hits: 0 },
      rate_limits: {
        scope: 'point_in_time',
        note: 'public_discover_rate_limits is pruned daily and is not a 30-day cumulative total',
        disc_search: 0,
        disc_detail: 0,
        ask_user: 0,
        ask_ip: 0,
      },
    },
    fair_price_and_revenue: {
      unlocks: 0,
      credit_events: [],
      store_available: false,
      store_transactions: 0,
      gross_cents: 0,
      refunds_cents: 0,
      net_cents: 0,
      store_revenue_cents: 0,
      revenuecat_available: false,
      revenuecat_events: 0,
    },
    dealer_onboarding: {
      total: 0, live: 0, qa: 0, onboarded: 0, by_onboard_source: [], roles: [],
      invites_pending: 0, invites_accepted: 0, billing_accounts: 0,
    },
    response_time_sla: {
      replied: 0, unanswered: 0, p50_minutes: null, p90_minutes: null,
      within_15m: null, within_30m: null, within_60m: null, breaches: 0, top_rooftops: [],
    },
    otd_and_closed_deals: {
      off_network_requests: 0, otd_shares: 0, itemized: 0, marked_sold: 0, close_fees: 0, close_fee_cents: 0,
    },
    vendor_cost_health: {
      rate_limits: { mc_car: 0, mc_photo: 0, ask: 0, photo_ip: 0 },
      app_event_errors: 0,
      app_event_canaries: 0,
      input_tokens: 0,
      output_tokens: 0,
      cost_usd: 0,
      platform_bills_available: false,
      platform_bills_usd: 0,
      vendor_incidents_available: false,
      open_vendor_incidents: 0,
    },
  };
  return empty;
}

export function previewRooftops(): InspectRooftop[] {
  return [{ id: PREVIEW_ROOFTOP_ID, name: 'Preview Rooftop', qa: false }];
}

function previewSummary(rooftopId: string): InspectSummary {
  return {
    inspect: {
      mode: 'alpha_admin_read_only',
      rooftopId,
      rooftopName: 'Preview Rooftop',
      inspectedAt: new Date(0).toISOString(),
    },
    inbox: { open: 0, awaitingReply: 0, sold: 0 },
    analytics: { conversations: 0, replied: 0, otdShares: 0, itemized: 0, markedSold: 0 },
    team: [],
  };
}

type Audited<T> =
  | { ok: true; data: T }
  | { ok: false; status: 500; error: 'audit_failed' | 'unavailable' };

export async function runAuditedRead<T>(input: {
  audit: () => Promise<void>;
  load: () => Promise<T>;
}): Promise<Audited<T>> {
  try {
    await input.audit();
  } catch {
    return { ok: false, status: 500, error: 'audit_failed' };
  }
  try {
    return { ok: true, data: await input.load() };
  } catch {
    return { ok: false, status: 500, error: 'unavailable' };
  }
}

function auditedResponse<T>(
  result: Audited<T>,
  present: (data: T) => unknown,
): Response {
  if (!result.ok) return adminJson({ error: result.error }, 500);
  return adminJson(present(result.data));
}

export async function handlePlatformKpis(
  request: Request,
  deps: AlphaAdminDeps = liveAlphaAdminDeps(),
): Promise<Response> {
  const auth = await deps.requireAlphaAdmin({ fresh: true });
  if (isAdminAuthFailure(auth)) return auth;
  const days = clampKpiDays(Number(new URL(request.url).searchParams.get('days') ?? '30'));
  if (auth.userId === 'preview') return adminJson({ source: 'preview', data: previewPlatformKpis(days) });

  const result = await runAuditedRead({
    audit: () => deps.recordAccess({
      userId: auth.userId,
      email: auth.email,
      route: new URL(request.url).pathname,
      ipHash: requestIpHash(request),
    }),
    load: () => deps.loadKpis(days),
  });
  return auditedResponse(result, (data) => ({ source: 'live', data }));
}

export async function handleInspectRooftopList(
  request: Request,
  deps: AlphaAdminDeps = liveAlphaAdminDeps(),
): Promise<Response> {
  const auth = await deps.requireAlphaAdmin({ fresh: true });
  if (isAdminAuthFailure(auth)) return auth;
  if (auth.userId === 'preview') return adminJson({ rooftops: previewRooftops() });

  const result = await runAuditedRead({
    audit: () => deps.recordAccess({
      userId: auth.userId,
      email: auth.email,
      route: new URL(request.url).pathname,
      ipHash: requestIpHash(request),
    }),
    load: () => deps.listRooftops(),
  });
  return auditedResponse(result, (rooftops) => ({ rooftops }));
}

export async function handleInspectDashboard(
  request: Request,
  rooftopId: string,
  view: 'dashboard' | 'analytics',
  deps: AlphaAdminDeps = liveAlphaAdminDeps(),
): Promise<Response> {
  const auth = await deps.requireAlphaAdmin({ fresh: true });
  if (isAdminAuthFailure(auth)) return auth;
  if (!ROOFTOP_ID.test(rooftopId)) return adminJson({ error: 'not_found' }, 404);
  if (auth.userId === 'preview') {
    const summary = previewSummary(rooftopId);
    return adminJson(view === 'analytics'
      ? { inspect: summary.inspect, analytics: summary.analytics }
      : summary);
  }

  const result = await runAuditedRead({
    audit: () => deps.recordInspection({
      userId: auth.userId,
      email: auth.email,
      rooftopId,
      action: view,
      route: new URL(request.url).pathname,
      ipHash: requestIpHash(request),
    }),
    load: () => deps.loadSummary(rooftopId),
  });
  if (!result.ok) return adminJson({ error: result.error }, 500);
  if (!result.data) return adminJson({ error: 'not_found' }, 404);
  if (view === 'analytics') {
    return adminJson({ inspect: result.data.inspect, analytics: result.data.analytics });
  }
  return adminJson(result.data);
}

export async function readAlphaDashboard(input: {
  principal: AlphaAdminIdentity;
  days: number;
  deps?: Pick<AlphaAdminDeps, 'recordAccess' | 'loadKpis' | 'listRooftops'>;
}): Promise<{
  kpis: unknown;
  rooftops: InspectRooftop[];
  error: string | null;
}> {
  if (input.principal.userId === 'preview') {
    return {
      kpis: previewPlatformKpis(input.days),
      rooftops: previewRooftops(),
      error: null,
    };
  }
  const deps = input.deps ?? liveAlphaAdminDeps();
  const kpis = await runAuditedRead({
    audit: () => deps.recordAccess({
      userId: input.principal.userId,
      email: input.principal.email,
      route: '/admin/dashboard',
      ipHash: null,
    }),
    load: () => deps.loadKpis(input.days),
  });
  if (!kpis.ok) return { kpis: null, rooftops: [], error: kpis.error };
  const rooftops = await runAuditedRead({
    audit: () => deps.recordAccess({
      userId: input.principal.userId,
      email: input.principal.email,
      route: '/admin/dashboard',
      ipHash: null,
    }),
    load: () => deps.listRooftops(),
  });
  if (!rooftops.ok) return { kpis: kpis.data, rooftops: [], error: rooftops.error };
  return { kpis: kpis.data, rooftops: rooftops.data, error: null };
}

export async function readAlphaInspect(input: {
  principal: AlphaAdminIdentity;
  rooftopId: string;
  deps?: Pick<AlphaAdminDeps, 'recordInspection' | 'loadSummary'>;
}): Promise<{ summary: InspectSummary | null; error: 'audit_failed' | 'unavailable' | 'not_found' | null }> {
  if (!ROOFTOP_ID.test(input.rooftopId)) return { summary: null, error: 'not_found' };
  if (input.principal.userId === 'preview') {
    return { summary: previewSummary(input.rooftopId), error: null };
  }
  const deps = input.deps ?? liveAlphaAdminDeps();
  const result = await runAuditedRead({
    audit: () => deps.recordInspection({
      userId: input.principal.userId,
      email: input.principal.email,
      rooftopId: input.rooftopId,
      action: 'dashboard',
      route: `/admin/inspect/${input.rooftopId}`,
      ipHash: null,
    }),
    load: () => deps.loadSummary(input.rooftopId),
  });
  if (!result.ok) return { summary: null, error: result.error };
  if (!result.data) return { summary: null, error: 'not_found' };
  return { summary: result.data, error: null };
}

function liveAlphaAdminDeps(): AlphaAdminDeps {
  return {
    requireAlphaAdmin: (options?: AdminAuthOptions) => requireAlphaAdminApi(options),
    recordAccess: async (input) => {
      const admin = createAdminClient();
      const { error } = await admin.rpc('record_alpha_admin_access', {
        p_admin_user_id: input.userId,
        p_admin_email: input.email,
        p_route: input.route,
        p_ip_hash: input.ipHash,
      });
      if (error) {
        console.error(JSON.stringify({ event: 'alpha_admin_audit_failed' }));
        throw new Error('audit_failed');
      }
    },
    recordInspection: async (input) => {
      const admin = createAdminClient();
      const { error } = await admin.rpc('record_alpha_admin_inspection', {
        p_admin_user_id: input.userId,
        p_admin_email: input.email,
        p_target_dealership_id: input.rooftopId,
        p_action: input.action,
        p_route: input.route,
        p_ip_hash: input.ipHash,
      });
      if (error) {
        console.error(JSON.stringify({ event: 'alpha_admin_audit_failed' }));
        throw new Error('audit_failed');
      }
    },
    loadKpis: async (days) => {
      const admin = createAdminClient();
      const { data, error } = await admin.rpc('alpha_admin_platform_kpis', { p_days: days });
      if (error) {
        console.error(JSON.stringify({ event: 'alpha_admin_kpis_failed' }));
        throw new Error('kpis_failed');
      }
      return data;
    },
    listRooftops: listLiveRooftops,
    loadSummary: loadLiveSummary,
  };
}

async function listLiveRooftops(): Promise<InspectRooftop[]> {
  const admin = createAdminClient();
  const { data, error } = await admin
    .from('dealerships')
    .select('id, name, onboard_source')
    .order('name', { ascending: true })
    .limit(500);
  if (error) {
    console.error(JSON.stringify({ event: 'alpha_admin_rooftop_list_failed' }));
    throw new Error('rooftop_list_failed');
  }
  return (data ?? []).flatMap((row) => {
    if (!row || typeof row.id !== 'string') return [];
    const name = typeof row.name === 'string' && row.name.trim() ? row.name.trim() : 'Rooftop';
    return [{ id: row.id, name, qa: row.onboard_source === 'qa' }];
  });
}

async function countConversations(
  rooftopId: string,
  refine?: 'awaiting' | 'sold' | 'replied' | 'otd' | 'itemized',
): Promise<number> {
  const admin = createAdminClient();
  let query = admin
    .from('shopper_dealer_conversations')
    .select('deal_id', { count: 'exact', head: true })
    .eq('rooftop_id', rooftopId);
  if (refine === 'awaiting') query = query.is('first_reply_at', null);
  if (refine === 'sold') query = query.not('dealer_marked_sold_at', 'is', null);
  if (refine === 'replied') query = query.not('first_reply_at', 'is', null);
  if (refine === 'otd') query = query.not('written_otd_cents', 'is', null);
  if (refine === 'itemized') query = query.not('otd_itemized_at', 'is', null);
  const { count, error } = await query;
  if (error) {
    console.error(JSON.stringify({ event: 'alpha_admin_inspect_count_failed' }));
    throw new Error('inspect_count_failed');
  }
  return count ?? 0;
}

async function loadLiveSummary(rooftopId: string): Promise<InspectSummary | null> {
  const admin = createAdminClient();
  const rooftop = await admin
    .from('dealerships')
    .select('id, name')
    .eq('id', rooftopId)
    .maybeSingle();
  if (rooftop.error) {
    console.error(JSON.stringify({ event: 'alpha_admin_inspect_rooftop_failed' }));
    throw new Error('inspect_rooftop_failed');
  }
  if (!rooftop.data?.id || typeof rooftop.data.name !== 'string') return null;

  const [conversations, awaitingReply, sold, replied, otdShares, itemized, markedSold, team] = await Promise.all([
    countConversations(rooftopId),
    countConversations(rooftopId, 'awaiting'),
    countConversations(rooftopId, 'sold'),
    countConversations(rooftopId, 'replied'),
    countConversations(rooftopId, 'otd'),
    countConversations(rooftopId, 'itemized'),
    countConversations(rooftopId, 'sold'),
    admin.from('user_dealerships').select('role').eq('dealership_id', rooftopId),
  ]);
  if (team.error) {
    console.error(JSON.stringify({ event: 'alpha_admin_inspect_team_failed' }));
    throw new Error('inspect_team_failed');
  }

  const roleCounts = new Map<string, number>();
  for (const row of team.data ?? []) {
    const role = typeof row.role === 'string' ? row.role : 'unknown';
    roleCounts.set(role, (roleCounts.get(role) ?? 0) + 1);
  }

  const open = Math.max(0, conversations - sold);
  return {
    inspect: {
      mode: 'alpha_admin_read_only',
      rooftopId,
      rooftopName: rooftop.data.name.trim() || 'Rooftop',
      inspectedAt: new Date().toISOString(),
    },
    inbox: { open, awaitingReply, sold },
    analytics: { conversations, replied, otdShares, itemized, markedSold },
    team: [...roleCounts.entries()]
      .map(([role, count]) => ({ role, count }))
      .sort((a, b) => a.role.localeCompare(b.role)),
  };
}
