import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { PGlite } from '@electric-sql/pglite';

import { requireAdmin, requireAlphaAdminApi } from '@/lib/admin/guard';
import {
  handleInspectDashboard,
  handlePlatformKpis,
  hashClientIp,
  type AlphaAdminDeps,
  type InspectSummary,
} from '@/lib/admin/alpha-admin';
import { GET as getDealerInbox } from '@/app/api/dealer/v1/inbox/route';
import { GET as getDealerSession } from '@/app/api/dealer/v1/session/route';
import { GET as getGlobalThreads } from '@/app/api/dealer/v1/global/threads/route';
import {
  CANONICAL_DEALER_ROLES,
  mapCanonicalDealerRole,
  permissionsFor,
  roleHasPermission,
  type DealerPermission,
  type DealerRole,
} from './roles';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '../../../../..');
const MIGRATION = readFileSync(
  join(REPO, 'supabase/migrations/20261213050000_phase_2a_multi_tenant_alpha_admin.sql'),
  'utf8',
);
const INDEXES = readFileSync(
  join(REPO, 'supabase/migrations/20261213050001_phase_2a_analytics_indexes.sql'),
  'utf8',
);

const ADMIN = '11111111-1111-4111-8111-111111111111';
const ROOF = '22222222-2222-4222-8222-222222222222';

function allowlisted(role: string | null, email = 'dw@drevvy.com') {
  return {
    emails: 'dw@drevvy.com',
    preview: false,
    getUser: async () => ({ id: ADMIN, email }),
    platformRole: async () => role,
  };
}

test('Alpha Admin requires the allowlist and platform_role together', async () => {
  const allowed = await requireAlphaAdminApi({ fresh: true, deps: allowlisted('platform_admin') });
  assert.equal('email' in allowed && allowed.email, 'dw@drevvy.com');

  const missingRole = await requireAlphaAdminApi({ fresh: true, deps: allowlisted(null) });
  assert.equal(missingRole instanceof Response && missingRole.status, 403);

  const otherRole = await requireAlphaAdminApi({ fresh: true, deps: allowlisted('dealer') });
  assert.equal(otherRole instanceof Response && otherRole.status, 403);

  const missingEmail = await requireAlphaAdminApi({
    fresh: true,
    deps: allowlisted('platform_admin', 'other@example.com'),
  });
  assert.equal(missingEmail instanceof Response && missingEmail.status, 404);

  const emptyList = await requireAlphaAdminApi({
    fresh: true,
    deps: { ...allowlisted('platform_admin'), emails: '' },
  });
  assert.equal(emptyList instanceof Response && emptyList.status, 404);

  let lookedUp = false;
  const noUser = await requireAlphaAdminApi({
    fresh: true,
    deps: {
      emails: 'dw@drevvy.com',
      preview: false,
      getUser: async () => null,
      platformRole: async () => {
        lookedUp = true;
        return 'platform_admin';
      },
    },
  });
  assert.equal(noUser instanceof Response && noUser.status, 404);
  assert.equal(lookedUp, false);

  const lookupFailed = await requireAlphaAdminApi({
    fresh: true,
    deps: {
      ...allowlisted('platform_admin'),
      platformRole: async () => {
        throw new Error('db down');
      },
    },
  });
  assert.equal(lookupFailed instanceof Response && lookupFailed.status, 503);

  const guard = readFileSync(join(HERE, '../admin/guard.ts'), 'utf8');
  assert.equal(guard.includes('user_dealerships'), false);

  const signedOut = await requireAdmin({
    fresh: true,
    deps: { ...allowlisted('platform_admin'), getUser: async () => null },
  }).then(() => null, (error: unknown) => error);
  assert.match(String((signedOut as { digest?: string }).digest), /\/auth\?next=\/admin/);

  const pageDenied = await requireAdmin({
    fresh: true,
    deps: allowlisted('dealer'),
  }).then(() => null, (error: unknown) => error);
  assert.match(String((pageDenied as { digest?: string }).digest), /NEXT_HTTP_ERROR_FALLBACK;404/);

  const pageEmail = await requireAdmin({
    fresh: true,
    deps: allowlisted('platform_admin', 'other@example.com'),
  }).then(() => null, (error: unknown) => error);
  assert.match(String((pageEmail as { digest?: string }).digest), /NEXT_HTTP_ERROR_FALLBACK;404/);

  const pageAllowed = await requireAdmin({
    fresh: true,
    deps: allowlisted('platform_admin'),
  });
  assert.equal(pageAllowed.email, 'dw@drevvy.com');
  assert.equal(pageAllowed.userId, ADMIN);
});

test('the six rooftop roles keep billing, sold, team, and cross-rooftop apart', () => {
  assert.deepEqual([...CANONICAL_DEALER_ROLES], [
    'owner', 'gm', 'gsm', 'internet_lead', 'internet_rep', 'salesperson',
  ]);

  const expectPerm = (role: DealerRole, permission: DealerPermission, allowed: boolean) => {
    assert.equal(roleHasPermission(role, permission), allowed, `${role} ${permission}`);
  };

  for (const role of CANONICAL_DEALER_ROLES) {
    expectPerm(role, 'otd_quotes', true);
  }

  expectPerm('owner', 'billing', true);
  expectPerm('gm', 'billing', true);
  expectPerm('gsm', 'billing', false);
  expectPerm('internet_lead', 'billing', false);
  expectPerm('internet_rep', 'billing', false);
  expectPerm('salesperson', 'billing', false);

  expectPerm('owner', 'store_delete', true);
  expectPerm('gm', 'store_delete', true);
  expectPerm('gsm', 'store_delete', false);

  expectPerm('owner', 'manage_roles', true);
  expectPerm('gm', 'manage_roles', true);
  expectPerm('gsm', 'manage_roles', false);
  expectPerm('internet_lead', 'manage_internet_team', true);
  expectPerm('gsm', 'view_team_performance', true);
  expectPerm('internet_rep', 'manage_roles', false);
  expectPerm('salesperson', 'manage_roles', false);

  expectPerm('gsm', 'mark_sold', true);
  expectPerm('owner', 'mark_sold', true);
  expectPerm('gm', 'mark_sold', true);
  expectPerm('internet_lead', 'mark_sold', false);
  expectPerm('internet_rep', 'mark_sold', false);
  expectPerm('salesperson', 'mark_sold', false);

  expectPerm('internet_lead', 'assign_leads', true);
  expectPerm('gsm', 'assign_leads', true);
  expectPerm('internet_rep', 'assign_leads', false);
  expectPerm('salesperson', 'assign_leads', false);

  expectPerm('owner', 'cross_rooftop', true);
  expectPerm('owner', 'group_access', true);
  expectPerm('gm', 'cross_rooftop', false);
  expectPerm('gsm', 'cross_rooftop', false);
  expectPerm('internet_lead', 'cross_rooftop', false);
  expectPerm('internet_rep', 'cross_rooftop', false);
  expectPerm('salesperson', 'cross_rooftop', false);
  expectPerm('salesperson', 'assigned_chats_only', true);
  expectPerm('internet_rep', 'assigned_chats_only', true);
  expectPerm('internet_lead', 'view_all_internet_leads', true);
  expectPerm('salesperson', 'view_all_sales_leads', false);
  expectPerm('gsm', 'view_all_sales_leads', true);

  assert.equal(mapCanonicalDealerRole('owner_gm'), 'gm');
  assert.equal(mapCanonicalDealerRole('sales_manager'), 'gsm');
  assert.equal(mapCanonicalDealerRole('bdc'), 'internet_rep');
  assert.equal(mapCanonicalDealerRole('bdc_manager'), 'internet_lead');
  assert.equal(mapCanonicalDealerRole('owner'), 'owner');
  assert.equal(mapCanonicalDealerRole('salesperson'), 'salesperson');
  assert.equal(mapCanonicalDealerRole('manager'), 'gsm');
  assert.equal(mapCanonicalDealerRole('general_sales_manager'), 'gsm');
  assert.equal(mapCanonicalDealerRole('internet_manager'), 'internet_lead');
  assert.equal(mapCanonicalDealerRole('internet'), 'internet_rep');
  assert.equal(mapCanonicalDealerRole('sales'), 'salesperson');
  assert.equal(mapCanonicalDealerRole('mystery'), 'salesperson');
  assert.equal(permissionsFor('salesperson').includes('billing'), false);
});

test('dealer APIs reject inspect_rooftop_id before any rooftop payload', async () => {
  const query = new Request('https://drevvy.test/api/dealer/v1/inbox?filter=all&inspect_rooftop_id=roof-1');
  const header = new Request('https://drevvy.test/api/dealer/v1/session', {
    headers: { inspect_rooftop_id: 'roof-1' },
  });
  const global = new Request('https://drevvy.test/api/dealer/v1/global/threads?inspect_rooftop_id=roof-1');
  const responses = await Promise.all([
    getDealerInbox(query),
    getDealerSession(header),
    getGlobalThreads(global),
  ]);
  for (const response of responses) {
    assert.equal(response.status, 403);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    const body = await response.json() as { error?: string; items?: unknown; threads?: unknown };
    assert.equal(body.error, 'inspect_forbidden');
    assert.equal(body.items, undefined);
    assert.equal(body.threads, undefined);
  }

  const root = join(HERE, '../../app/api/dealer/v1');
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name === 'route.ts') files.push(path);
    }
  };
  walk(root);
  assert.equal(files.length >= 8, true);
  const desk = readFileSync(join(HERE, 'desk-api.ts'), 'utf8');
  const messaging = readFileSync(join(HERE, 'global-messaging.ts'), 'utf8');
  assert.match(desk, /rejectDealerInspectBypass/);
  assert.match(messaging, /rejectDealerInspectBypass/);
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    const guarded = source.includes('withDealerApi')
      || source.includes('rejectDealerInspectBypass')
      || source.includes('handleListGlobalThreads')
      || source.includes('handleReadGlobalThread');
    assert.equal(guarded, true, file);
  }
});

test('inspect returns 500 and no rooftop data when the audit insert fails', async () => {
  const secret = 'SECRET MOTORS';
  let loaded = false;
  const rooftopId = '33333333-3333-4333-8333-333333333333';
  const summary: InspectSummary = {
    inspect: {
      mode: 'alpha_admin_read_only',
      rooftopId,
      rooftopName: secret,
      inspectedAt: '2026-12-13T00:00:00.000Z',
    },
    inbox: { open: 4, awaitingReply: 2, sold: 1 },
    analytics: { conversations: 4, replied: 2, otdShares: 1, itemized: 1, markedSold: 1 },
    team: [{ role: 'owner', count: 1 }],
  };
  const deps = {
    requireAlphaAdmin: async () => ({ userId: ADMIN, email: 'dw@drevvy.com' }),
    recordAccess: async () => {
      throw new Error('should not list');
    },
    recordInspection: async () => {
      throw new Error('audit down');
    },
    loadKpis: async () => ({ secret }),
    listRooftops: async () => [{ id: rooftopId, name: secret, qa: false }],
    loadSummary: async () => {
      loaded = true;
      return summary;
    },
  } satisfies AlphaAdminDeps;

  const failed = await handleInspectDashboard(
    new Request(`https://drevvy.test/api/admin/v1/inspect/rooftops/${rooftopId}/dashboard`, {
      headers: { 'x-forwarded-for': '203.0.113.10' },
    }),
    rooftopId,
    'dashboard',
    deps,
  );
  assert.equal(failed.status, 500);
  assert.equal(failed.headers.get('cache-control'), 'private, no-store');
  assert.equal(loaded, false);
  const failedBody = await failed.json() as { error?: string };
  assert.equal(failedBody.error, 'audit_failed');
  assert.equal(JSON.stringify(failedBody).includes(secret), false);

  const calls: string[] = [];
  const ok = await handleInspectDashboard(
    new Request(`https://drevvy.test/api/admin/v1/inspect/rooftops/${rooftopId}/dashboard`, {
      headers: { 'x-forwarded-for': '203.0.113.10' },
    }),
    rooftopId,
    'dashboard',
    {
      ...deps,
      recordInspection: async (input) => {
        calls.push('audit');
        assert.equal(input.ipHash, hashClientIp('203.0.113.10'));
        assert.equal(input.ipHash, createHash('sha256').update('203.0.113.10').digest('hex'));
        assert.equal(input.action, 'dashboard');
      },
      loadSummary: async () => {
        calls.push('load');
        return summary;
      },
    },
  );
  assert.deepEqual(calls, ['audit', 'load']);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('cache-control'), 'private, no-store');
  const body = await ok.json() as InspectSummary & { active_shoppers?: unknown };
  assert.equal(body.inspect.mode, 'alpha_admin_read_only');
  assert.equal(body.inspect.rooftopName, secret);
  assert.equal(body.active_shoppers, undefined);

  const analytics = await handlePlatformKpis(
    new Request('https://drevvy.test/api/admin/v1/analytics'),
    {
      ...deps,
      recordAccess: async () => {
        throw new Error('audit down');
      },
    },
  );
  assert.equal(analytics.status, 500);
  assert.equal(analytics.headers.get('cache-control'), 'private, no-store');
  const analyticsBody = await analytics.json() as { error?: string; data?: unknown };
  assert.equal(analyticsBody.error, 'audit_failed');
  assert.equal(analyticsBody.data, undefined);
});

test('phase 2A SQL is idempotent and the KPI function stays service-role only', async () => {
  assert.doesNotMatch(MIGRATION, /create index concurrently/i);
  assert.match(MIGRATION, /security definer/);
  assert.match(MIGRATION, /set search_path = public, pg_temp/);
  assert.match(MIGRATION, /revoke all on function public\.alpha_admin_platform_kpis\(integer\) from public, anon, authenticated/);
  assert.match(MIGRATION, /grant execute on function public\.alpha_admin_platform_kpis\(integer\) to service_role/);
  assert.doesNotMatch(
    MIGRATION,
    /grant execute on function public\.alpha_admin_platform_kpis\(integer\) to (public|anon|authenticated)/i,
  );
  const accessFn = MIGRATION.slice(
    MIGRATION.indexOf('create or replace function private.user_has_rooftop_access'),
    MIGRATION.indexOf('create or replace function public.record_alpha_admin_access'),
  );
  assert.equal(accessFn.includes('is_platform_admin'), false);
  assert.match(accessFn, /user_has_rooftop_access\(\s*target_dealership_id uuid,\s*target_dealer_id text\s*\)/);

  const indexStatements = INDEXES
    .split(';')
    .map((statement) => statement
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n')
      .trim())
    .filter((statement) => statement.length > 0);
  assert.equal(indexStatements.length, 17);
  for (const statement of indexStatements) {
    assert.match(statement, /^create index concurrently if not exists/i);
  }
  assert.match(INDEXES, /-- non-transactional/);
  assert.doesNotMatch(INDEXES, /dealership_id, created_at desc/i);
  assert.doesNotMatch(INDEXES, /conversation_id, sent_at desc/i);
  assert.match(INDEXES, /shopper_dealer_conversations \(rooftop_id, assigned_rep_id, created_at desc\)/i);
  assert.match(INDEXES, /where first_reply_at is null/i);
  assert.match(INDEXES, /where accepted_at is null and revoked_at is null/i);
  assert.match(INDEXES, /shopper_dealer_conversations \(created_at\)/i);
  assert.match(INDEXES, /shopper_deals \(created_at\)/i);
  assert.match(INDEXES, /shopper_credit_events \(created_at\)/i);
  assert.match(INDEXES, /dealer_close_fees \(created_at\)/i);
  assert.match(INDEXES, /shopper_market_unlocks \(unlocked_at\)/i);
  assert.match(INDEXES, /store_transactions \(granted_at\)/i);
  assert.match(INDEXES, /store_transactions \(reversed_at\)/i);
  assert.match(INDEXES, /where reversed_at is not null/i);
  assert.match(INDEXES, /drevvy_search_queries \(created_at\)/i);
  assert.match(INDEXES, /drevvy_fair_use_daily \(day\)/i);
  assert.match(INDEXES, /app_events \(occurred_at\)/i);
  assert.match(INDEXES, /brain_runs \(started_at\)/i);
  assert.match(INDEXES, /where author = 'shopper'/i);
  assert.match(INDEXES, /consumer_profiles \(created_at\)/i);
  assert.doesNotMatch(INDEXES, /\b(begin|commit)\b/i);
  assert.match(MIGRATION, /Platform admins can view profiles/);
  assert.match(MIGRATION, /Platform admins can view user preferences/);
  assert.match(MIGRATION, /Platform admins can view app sessions/);
  assert.match(MIGRATION, /Platform admins can view app events/);
  assert.match(MIGRATION, /general_sales_manager/);
  assert.match(MIGRATION, /when 'manager' then 'gsm'/);
  assert.match(MIGRATION, /when 'internet' then 'internet_rep'/);
  assert.match(MIGRATION, /when 'sales' then 'salesperson'/);
  assert.match(MIGRATION, /pg_temp\.alpha_admin_activity/);
  assert.doesNotMatch(MIGRATION, /drop trigger if exists security_events_no_truncate/);
  assert.doesNotMatch(MIGRATION, /alpha_admin_prior/);
  const discoverAssignments = MIGRATION.match(/v_discover :=/g) ?? [];
  assert.equal(discoverAssignments.length, 1);

  const db = new PGlite();
  const live = '44444444-4444-4444-8444-444444444444';
  const qa = '55555555-5555-4555-8555-555555555555';
  const users = [
    'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
    'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
    'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
    'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4',
    'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa5',
    'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa6',
  ];
  try {
    await db.exec(`
      create schema if not exists auth;
      create table auth.users (id uuid primary key);
      create or replace function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;
      create schema if not exists private;
      create or replace function private.user_has_dealer_access(target_dealer_id text)
      returns boolean language sql stable as $$ select false $$;
      create role anon nologin;
      create role authenticated nologin;
      create role service_role nologin;
      create table public.dealerships (
        id uuid primary key default gen_random_uuid(),
        name text not null,
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now()
      );
      create table public.user_dealerships (
        user_id uuid not null references auth.users(id),
        dealership_id uuid not null references public.dealerships(id),
        role text,
        created_at timestamptz not null default now(),
        primary key (user_id, dealership_id)
      );
      create table public.shopper_dealer_conversations (
        deal_id uuid primary key default gen_random_uuid(),
        rooftop_id uuid not null references public.dealerships(id),
        consumer_user_id uuid,
        created_at timestamptz not null default now(),
        first_reply_at timestamptz,
        written_otd_cents integer,
        otd_itemized_at timestamptz,
        dealer_marked_sold_at timestamptz
      );
      create table public.shopper_dealer_messages (
        id uuid primary key default gen_random_uuid(),
        deal_id uuid not null references public.shopper_dealer_conversations(deal_id),
        author text not null,
        body text not null,
        sent_at timestamptz not null default now()
      );
    `);
    await db.exec(`
      insert into auth.users (id) values
        ('${users[0]}'), ('${users[1]}'), ('${users[2]}'),
        ('${users[3]}'), ('${users[4]}'), ('${users[5]}');
      insert into public.dealerships (id, name) values ('${live}', 'North Motors');
      insert into public.user_dealerships (user_id, dealership_id, role) values
        ('${users[0]}', '${live}', 'owner'),
        ('${users[1]}', '${live}', 'owner_gm'),
        ('${users[2]}', '${live}', 'sales_manager'),
        ('${users[3]}', '${live}', 'bdc'),
        ('${users[4]}', '${live}', 'bdc_manager'),
        ('${users[5]}', '${live}', 'Salesperson');
    `);

    await db.exec(MIGRATION);
    await db.exec(MIGRATION);

    const roles = await db.query<{ role: string }>(
      `select role from public.user_dealerships order by role`,
    );
    assert.deepEqual(roles.rows.map((row) => row.role), [
      'gm', 'gsm', 'internet_lead', 'internet_rep', 'owner', 'salesperson',
    ]);

    const definition = await db.query<{ def: string }>(
      `select pg_get_functiondef('private.user_has_rooftop_access(uuid, text)'::regprocedure) as def`,
    );
    assert.equal(definition.rows[0]?.def.includes('is_platform_admin'), false);

    const anonExecute = await db.query<{ allowed: boolean }>(
      `select has_function_privilege('anon', 'public.alpha_admin_platform_kpis(integer)', 'execute') as allowed`,
    );
    const serviceExecute = await db.query<{ allowed: boolean }>(
      `select has_function_privilege('service_role', 'public.alpha_admin_platform_kpis(integer)', 'execute') as allowed`,
    );
    assert.equal(anonExecute.rows[0]?.allowed, false);
    assert.equal(serviceExecute.rows[0]?.allowed, true);

    await db.exec(`
      insert into public.dealerships (id, name, onboard_source) values ('${qa}', 'QA Store', 'qa');
      update public.dealerships set onboard_source = 'admin' where id = '${live}';
      insert into public.shopper_dealer_conversations (
        rooftop_id, created_at, first_reply_at, written_otd_cents
      ) values (
        '${live}',
        now() - interval '2 hours',
        now() - interval '110 minutes',
        2500000
      );
      insert into public.shopper_dealer_conversations (rooftop_id, created_at)
      values ('${live}', now() - interval '3 hours');
      insert into public.shopper_dealer_conversations (
        rooftop_id, created_at, first_reply_at
      ) values (
        '${qa}',
        now() - interval '5 hours',
        now() - interval '1 hour'
      );
    `);

    const kpis = await db.query<{ payload: { window_days: number; dealer_onboarding: { qa: number; live: number }; response_time_sla: { p50_minutes: number; breaches: number; top_rooftops: Array<{ name: string; n: number; meets_sample: boolean }> } } }>(
      `select public.alpha_admin_platform_kpis(30) as payload`,
    );
    const payload = kpis.rows[0]?.payload;
    assert.equal(payload?.window_days, 30);
    assert.equal(Number(payload?.dealer_onboarding.qa), 1);
    assert.equal(Number(payload?.dealer_onboarding.live) >= 1, true);
    assert.equal(Number(payload?.response_time_sla.p50_minutes), 10);
    assert.equal(Number(payload?.response_time_sla.breaches) >= 1, true);
    assert.equal(payload?.response_time_sla.top_rooftops.some((row) => row.name === 'QA Store'), false);
    assert.equal(payload?.response_time_sla.top_rooftops.some((row) => row.name === 'North Motors'), true);
    assert.equal(payload?.response_time_sla.top_rooftops[0]?.meets_sample, false);
    const missing = (payload as { missing?: string[] } | undefined)?.missing ?? [];
    assert.equal(missing.includes('public.drevvy_search_queries'), true);
    assert.equal(missing.includes('public.dealerships'), false);

    const blank = '66666666-6666-4666-8666-666666666666';
    const inbound = '77777777-7777-4777-8777-777777777777';
    await db.exec(`
      insert into public.dealerships (id, name) values ('${blank}', 'Blank Source');
      insert into public.dealerships (id, name, onboard_source) values ('${inbound}', 'Inbound Store', 'inbound');
      create table if not exists public.store_transactions (
        transaction_id text primary key,
        pack_price_cents integer,
        granted_at timestamptz,
        reversed_at timestamptz
      );
      insert into public.store_transactions (transaction_id, pack_price_cents, granted_at, reversed_at) values
        ('grant-open', 3500, now() - interval '1 day', null),
        ('grant-reversed', 5500, now() - interval '2 days', now() - interval '1 day'),
        ('old-reversed', 1000, now() - interval '40 days', now() - interval '1 day');
      create table if not exists public.dealer_close_fees (
        deal_id uuid primary key,
        rooftop_id uuid,
        amount_cents integer,
        status text,
        created_at timestamptz
      );
      insert into public.dealer_close_fees (deal_id, rooftop_id, amount_cents, status, created_at) values
        ('88888888-8888-4888-8888-888888888881', '${live}', 30000, 'due', now() - interval '1 day'),
        ('88888888-8888-4888-8888-888888888882', '${live}', 30000, 'void', now() - interval '1 day'),
        ('88888888-8888-4888-8888-888888888883', '${qa}', 30000, 'paid', now() - interval '1 day');
    `);
    const again = await db.query<{
      payload: {
        dealer_onboarding: { live: number; qa: number };
        fair_price_and_revenue: { gross_cents: number; refunds_cents: number; net_cents: number };
        otd_and_closed_deals: { close_fees: number; close_fee_cents: number; close_fee_status: { due: number; paid: number } };
        active_shoppers: { new_shoppers: number; returning_shoppers: number };
      };
    }>('select public.alpha_admin_platform_kpis(30) as payload');
    const second = again.rows[0]?.payload;
    assert.equal(Number(second?.dealer_onboarding.qa), 1);
    assert.equal(Number(second?.dealer_onboarding.live) >= 3, true);
    assert.equal(Number(second?.fair_price_and_revenue.gross_cents), 9000);
    assert.equal(Number(second?.fair_price_and_revenue.refunds_cents), 6500);
    assert.equal(Number(second?.fair_price_and_revenue.net_cents), 2500);
    assert.equal(Number(second?.otd_and_closed_deals.close_fees), 1);
    assert.equal(Number(second?.otd_and_closed_deals.close_fee_cents), 30000);
    assert.equal(Number(second?.otd_and_closed_deals.close_fee_status.due), 1);
    assert.equal(Number(second?.otd_and_closed_deals.close_fee_status.paid), 0);
    assert.equal(Number(second?.active_shoppers.new_shoppers), 0);
    assert.equal(Number(second?.active_shoppers.returning_shoppers) >= 0, true);

    const clamped = await db.query<{ days: number }>(
      `select (public.alpha_admin_platform_kpis(0) ->> 'window_days')::int as days`,
    );
    const wide = await db.query<{ days: number }>(
      `select (public.alpha_admin_platform_kpis(1000) ->> 'window_days')::int as days`,
    );
    assert.equal(clamped.rows[0]?.days, 1);
    assert.equal(wide.rows[0]?.days, 92);

    await db.query(
      `select public.record_alpha_admin_inspection(
        $1::uuid, 'dw@drevvy.com', $2::uuid, 'dashboard',
        '/api/admin/v1/inspect/rooftops/${live}/dashboard', null
      )`,
      [ADMIN, live],
    );
    await assert.rejects(() => db.exec(`update private.admin_inspect_audit set action = 'rewrite'`));
    await assert.rejects(() => db.exec(`delete from private.admin_inspect_audit`));
    await assert.rejects(() => db.exec(`truncate private.admin_inspect_audit`));
    const auditCount = await db.query<{ n: string }>(
      `select count(*)::text as n from private.admin_inspect_audit`,
    );
    const eventCount = await db.query<{ n: string }>(
      `select count(*)::text as n from public.security_events`,
    );
    assert.equal(auditCount.rows[0]?.n, '1');
    assert.equal(eventCount.rows[0]?.n, '1');

    await db.exec('set role authenticated');
    await assert.rejects(() => db.query(`select public.alpha_admin_platform_kpis(7)`));
    await db.exec('reset role');
  } finally {
    await db.close();
  }
});
