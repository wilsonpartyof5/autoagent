import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { PGlite } from '@electric-sql/pglite';

const HERE = dirname(fileURLToPath(import.meta.url));
const SQL = readFileSync(
  join(HERE, '../../../../../supabase/migrations/20261213031500_phase_1a_urgent_security_lockdown.sql'),
  'utf8',
);

const OWNER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const ROOF = '33333333-3333-4333-8333-333333333333';

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function boot(): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(`
    create schema if not exists auth;
    create schema if not exists private;

    create role anon nologin;
    create role authenticated nologin;
    create role service_role nologin bypassrls;
    create role supabase_admin nologin bypassrls;

    grant usage on schema public to anon, authenticated, service_role, supabase_admin;
    grant usage on schema auth to anon, authenticated, service_role, supabase_admin;
    grant usage on schema private to authenticated, service_role;

    create or replace function auth.uid()
    returns uuid
    language sql
    stable
    as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
    $$;

    create or replace function auth.role()
    returns text
    language sql
    stable
    as $$
      select nullif(current_setting('request.jwt.claim.role', true), '');
    $$;

    create table public.dealerships (
      id uuid primary key default gen_random_uuid(),
      name text not null,
      marketcheck_dealer_id text,
      marketcheck_zip text,
      marketcheck_website_url text,
      logo_url text,
      created_by uuid,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    );

    create table public.user_dealerships (
      user_id uuid not null,
      dealership_id uuid not null references public.dealerships(id) on delete cascade,
      role text default 'owner',
      created_at timestamptz not null default now(),
      primary key (user_id, dealership_id)
    );

    create table public.profiles (
      id uuid primary key,
      email text
    );

    create table public.leads (
      id text primary key,
      dealer_id text,
      dealership_id uuid
    );

    create table public.uvs_vehicles (
      id text primary key,
      dealer_id text,
      dealership_id uuid,
      updated_at timestamptz not null default now()
    );

    create table public.lead_delivery_logs (
      id uuid primary key default gen_random_uuid(),
      lead_id text not null,
      dealer_id text
    );

    create table public.dealer_close_fees (
      deal_id uuid primary key
    );

    create table public.demo_requests (
      id uuid primary key default gen_random_uuid(),
      email text not null
    );

    create or replace function public.create_own_dealership(
      p_name text,
      p_marketcheck_dealer_id text default null,
      p_marketcheck_zip text default null,
      p_marketcheck_website_url text default null,
      p_logo_url text default null
    )
    returns uuid
    language sql
    security definer
    set search_path = ''
    as $$ select gen_random_uuid() $$;

    create or replace function public.create_own_dealership(p_name text)
    returns uuid
    language sql
    security definer
    set search_path = ''
    as $$ select gen_random_uuid() $$;

    create or replace function private.alias_domains_valid(domains text[])
    returns boolean
    language sql
    immutable
    as $$
      select domains is not null and cardinality(domains) >= 1;
    $$;

    create or replace function public.update_uvs_vehicles_updated_at()
    returns trigger
    language plpgsql
    as $$
    begin
      new.updated_at = now();
      return new;
    end;
    $$;

    alter table public.dealerships enable row level security;
    alter table public.user_dealerships enable row level security;
    alter table public.profiles enable row level security;
    alter table public.leads enable row level security;
    alter table public.uvs_vehicles enable row level security;
    alter table public.lead_delivery_logs enable row level security;
    alter table public.dealer_close_fees enable row level security;
    alter table public.demo_requests enable row level security;

    grant select, insert, update, delete on public.dealerships to public, anon, authenticated, service_role;
    grant select, insert, update, delete on public.user_dealerships to public, anon, authenticated, service_role;
    grant select, insert, update, delete on public.profiles to public, anon, authenticated, service_role;
    grant select, insert, update, delete on public.leads to public, anon, authenticated, service_role;
    grant select, insert, update, delete on public.uvs_vehicles to public, anon, authenticated, service_role;
    grant select, insert, update, delete on public.lead_delivery_logs to public, anon, authenticated, service_role;
    grant select, insert, update, delete on public.dealer_close_fees to public, anon, authenticated, service_role;
    grant select, insert, update, delete on public.demo_requests to public, anon, authenticated, service_role;
    grant execute on function public.create_own_dealership(text, text, text, text, text) to public, anon, authenticated;
    grant execute on function public.create_own_dealership(text) to public, anon, authenticated;
    grant execute on function public.update_uvs_vehicles_updated_at() to public, anon, authenticated;

    create policy "Users can view their memberships"
      on public.user_dealerships for select to authenticated
      using (user_id = (select auth.uid()));

    create policy "Users can view their dealerships"
      on public.dealerships for select to authenticated
      using (
        exists (
          select 1 from public.user_dealerships
          where user_dealerships.dealership_id = dealerships.id
            and user_dealerships.user_id = (select auth.uid())
        )
      );

    create policy "Users can update their dealerships"
      on public.dealerships for update to authenticated
      using (true);

    create policy "Users can insert their memberships"
      on public.user_dealerships for insert to authenticated
      with check (true);

    create policy "Service role can insert memberships"
      on public.user_dealerships for insert
      with check (auth.role() = 'service_role');

    create policy "Members can update dealership leads"
      on public.leads for update to authenticated
      using (true) with check (true);

    create policy "Platform admins can update leads"
      on public.leads for update to authenticated
      using (true) with check (true);

    create policy "Members can view dealership leads"
      on public.leads for select to authenticated
      using (true);

    create policy "Members can update rooftop vehicles"
      on public.uvs_vehicles for update to authenticated
      using (true) with check (true);

    create policy "Members can insert dealership delivery logs"
      on public.lead_delivery_logs for insert to authenticated
      with check (true);

    create policy "Members can view dealership delivery logs"
      on public.lead_delivery_logs for select to authenticated
      using (true);

    create policy "Anyone can insert demo requests"
      on public.demo_requests for insert to anon, authenticated
      with check (true);

    insert into public.dealerships (
      id, name, marketcheck_dealer_id, marketcheck_website_url, created_by
    ) values (
      '${ROOF}', 'Lakeside Honda', '1038994', 'https://lakeside.example', '${OWNER}'
    );

    insert into public.user_dealerships (user_id, dealership_id, role) values
      ('${OWNER}', '${ROOF}', 'owner'),
      ('${OTHER}', '${ROOF}', 'salesperson');

    insert into public.leads (id, dealer_id, dealership_id) values ('lead-1', '1038994', '${ROOF}');
    insert into public.uvs_vehicles (id, dealer_id, dealership_id) values ('veh-1', '1038994', '${ROOF}');
    insert into public.lead_delivery_logs (lead_id, dealer_id) values ('lead-1', '1038994');
  `);
  await db.exec(SQL);
  await db.exec(SQL);
  return db;
}

async function withRole(
  db: PGlite,
  role: string,
  jwtSub: string | null,
  run: (tx: PGlite) => Promise<void>,
  jwtRole: string | null = role,
): Promise<void> {
  await db.query('begin');
  try {
    await db.query(`set local role ${role}`);
    if (jwtSub) {
      await db.query(`select set_config('request.jwt.claim.sub', $1, true)`, [jwtSub]);
    }
    if (jwtRole) {
      await db.query(`select set_config('request.jwt.claim.role', $1, true)`, [jwtRole]);
    }
    await run(db);
    await db.query('commit');
  } catch (error) {
    await db.query('rollback');
    throw error;
  }
}

test('the migration states the client role gate and the service_role-only rpc', () => {
  assert.match(SQL, /revoke all on function public\.create_own_dealership\(text, text, text, text, text\)/);
  assert.match(SQL, /from public, anon, authenticated/);
  assert.match(SQL, /grant execute on function public\.create_own_dealership\(text, text, text, text, text\)/);
  assert.match(SQL, /to service_role/);
  assert.match(SQL, /current_setting\('role', true\) is distinct from 'service_role'/);
  assert.match(SQL, /auth\.role\(\) is distinct from 'service_role'/);
  assert.match(SQL, /revoke update on table public\.leads from public, anon, authenticated/);
  assert.match(SQL, /revoke update on table public\.uvs_vehicles from public, anon, authenticated/);
  assert.match(SQL, /revoke insert on table public\.lead_delivery_logs from public, anon, authenticated/);
  assert.match(SQL, /grant select, insert on table public\.security_events to service_role/);
  assert.equal(SQL.includes('update, delete on table public.security_events to'), false);
  assert.match(SQL, /search_path = pg_catalog, private, pg_temp/);
  assert.match(SQL, /revoke execute on function public\.update_uvs_vehicles_updated_at\(\)/);
  assert.equal(SQL.includes('delete_consumer_account'), false);
  assert.equal(SQL.includes('consumer_account_deletion'), false);
});

test('client writes are revoked and identity columns stay locked', async () => {
  const db = await boot();
  try {
    const fn = await db.query<{
      anon_exec: boolean;
      auth_exec: boolean;
      service_exec: boolean;
      overload_auth: boolean;
      overload_service: boolean;
    }>(`
      select
        has_function_privilege('anon', 'public.create_own_dealership(text, text, text, text, text)', 'execute') as anon_exec,
        has_function_privilege('authenticated', 'public.create_own_dealership(text, text, text, text, text)', 'execute') as auth_exec,
        has_function_privilege('service_role', 'public.create_own_dealership(text, text, text, text, text)', 'execute') as service_exec,
        has_function_privilege('authenticated', 'public.create_own_dealership(text)', 'execute') as overload_auth,
        has_function_privilege('service_role', 'public.create_own_dealership(text)', 'execute') as overload_service
    `);
    assert.equal(fn.rows[0]?.anon_exec, false);
    assert.equal(fn.rows[0]?.auth_exec, false);
    assert.equal(fn.rows[0]?.service_exec, true);
    assert.equal(fn.rows[0]?.overload_auth, false);
    assert.equal(fn.rows[0]?.overload_service, true);

    const privileges = await db.query<{
      auth_lead_update: boolean;
      anon_lead_update: boolean;
      service_lead_update: boolean;
      auth_uvs_update: boolean;
      anon_uvs_update: boolean;
      auth_log_insert: boolean;
      anon_log_insert: boolean;
      service_log_insert: boolean;
      auth_dealer_insert: boolean;
      auth_dealer_update: boolean;
      auth_dealer_delete: boolean;
      anon_dealer_update: boolean;
      auth_member_insert: boolean;
      auth_member_update: boolean;
      auth_member_delete: boolean;
      auth_member_select: boolean;
      auth_profile_insert: boolean;
      auth_profile_update: boolean;
      auth_profile_delete: boolean;
      anon_profile_update: boolean;
      auth_fee_insert: boolean;
      service_fee_insert: boolean;
      auth_demo_insert: boolean;
      anon_demo_insert: boolean;
      auth_events_insert: boolean;
      service_events_insert: boolean;
      service_events_update: boolean;
      service_events_delete: boolean;
    }>(`
      select
        has_table_privilege('authenticated', 'public.leads', 'UPDATE') as auth_lead_update,
        has_table_privilege('anon', 'public.leads', 'UPDATE') as anon_lead_update,
        has_table_privilege('service_role', 'public.leads', 'UPDATE') as service_lead_update,
        has_table_privilege('authenticated', 'public.uvs_vehicles', 'UPDATE') as auth_uvs_update,
        has_table_privilege('anon', 'public.uvs_vehicles', 'UPDATE') as anon_uvs_update,
        has_table_privilege('authenticated', 'public.lead_delivery_logs', 'INSERT') as auth_log_insert,
        has_table_privilege('anon', 'public.lead_delivery_logs', 'INSERT') as anon_log_insert,
        has_table_privilege('service_role', 'public.lead_delivery_logs', 'INSERT') as service_log_insert,
        has_table_privilege('authenticated', 'public.dealerships', 'INSERT') as auth_dealer_insert,
        has_table_privilege('authenticated', 'public.dealerships', 'UPDATE') as auth_dealer_update,
        has_table_privilege('authenticated', 'public.dealerships', 'DELETE') as auth_dealer_delete,
        has_table_privilege('anon', 'public.dealerships', 'UPDATE') as anon_dealer_update,
        has_table_privilege('authenticated', 'public.user_dealerships', 'INSERT') as auth_member_insert,
        has_table_privilege('authenticated', 'public.user_dealerships', 'UPDATE') as auth_member_update,
        has_table_privilege('authenticated', 'public.user_dealerships', 'DELETE') as auth_member_delete,
        has_table_privilege('authenticated', 'public.user_dealerships', 'SELECT') as auth_member_select,
        has_table_privilege('authenticated', 'public.profiles', 'INSERT') as auth_profile_insert,
        has_table_privilege('authenticated', 'public.profiles', 'UPDATE') as auth_profile_update,
        has_table_privilege('authenticated', 'public.profiles', 'DELETE') as auth_profile_delete,
        has_table_privilege('anon', 'public.profiles', 'UPDATE') as anon_profile_update,
        has_table_privilege('authenticated', 'public.dealer_close_fees', 'INSERT') as auth_fee_insert,
        has_table_privilege('service_role', 'public.dealer_close_fees', 'INSERT') as service_fee_insert,
        has_table_privilege('authenticated', 'public.demo_requests', 'INSERT') as auth_demo_insert,
        has_table_privilege('anon', 'public.demo_requests', 'INSERT') as anon_demo_insert,
        has_table_privilege('authenticated', 'public.security_events', 'INSERT') as auth_events_insert,
        has_table_privilege('service_role', 'public.security_events', 'INSERT') as service_events_insert,
        has_table_privilege('service_role', 'public.security_events', 'UPDATE') as service_events_update,
        has_table_privilege('service_role', 'public.security_events', 'DELETE') as service_events_delete
    `);
    const row = privileges.rows[0];
    assert.equal(row?.auth_lead_update, false);
    assert.equal(row?.anon_lead_update, false);
    assert.equal(row?.service_lead_update, true);
    assert.equal(row?.auth_uvs_update, false);
    assert.equal(row?.anon_uvs_update, false);
    assert.equal(row?.auth_log_insert, false);
    assert.equal(row?.anon_log_insert, false);
    assert.equal(row?.service_log_insert, true);
    assert.equal(row?.auth_dealer_insert, false);
    assert.equal(row?.auth_dealer_update, true);
    assert.equal(row?.auth_dealer_delete, false);
    assert.equal(row?.anon_dealer_update, false);
    assert.equal(row?.auth_member_insert, false);
    assert.equal(row?.auth_member_update, false);
    assert.equal(row?.auth_member_delete, false);
    assert.equal(row?.auth_member_select, true);
    assert.equal(row?.auth_profile_insert, false);
    assert.equal(row?.auth_profile_update, true);
    assert.equal(row?.auth_profile_delete, false);
    assert.equal(row?.anon_profile_update, false);
    assert.equal(row?.auth_fee_insert, false);
    assert.equal(row?.service_fee_insert, true);
    assert.equal(row?.auth_demo_insert, false);
    assert.equal(row?.anon_demo_insert, false);
    assert.equal(row?.auth_events_insert, false);
    assert.equal(row?.service_events_insert, true);
    assert.equal(row?.service_events_update, false);
    assert.equal(row?.service_events_delete, false);

    const policies = await db.query<{ name: string; command: string }>(`
      select c.relname || ':' || p.polname as name, p.polcmd as command
      from pg_policy p
      join pg_class c on c.oid = p.polrelid
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public'
        and c.relname in (
          'leads', 'uvs_vehicles', 'lead_delivery_logs', 'user_dealerships', 'demo_requests', 'dealerships'
        )
    `);
    const names = policies.rows.map((item) => item.name);
    assert.equal(names.includes('leads:Members can update dealership leads'), false);
    assert.equal(names.includes('leads:Platform admins can update leads'), false);
    assert.equal(names.includes('leads:Members can view dealership leads'), true);
    assert.equal(names.includes('uvs_vehicles:Members can update rooftop vehicles'), false);
    assert.equal(names.includes('lead_delivery_logs:Members can insert dealership delivery logs'), false);
    assert.equal(names.includes('lead_delivery_logs:Members can view dealership delivery logs'), true);
    assert.equal(names.includes('user_dealerships:Users can insert their memberships'), false);
    assert.equal(names.includes('user_dealerships:Service role can insert memberships'), false);
    assert.equal(names.includes('demo_requests:Anyone can insert demo requests'), false);
    assert.equal(names.includes('dealerships:Users can update their dealerships'), true);

    const qual = await db.query<{ with_check: string | null }>(`
      select pg_get_expr(p.polwithcheck, p.polrelid) as with_check
      from pg_policy p
      join pg_class c on c.oid = p.polrelid
      where c.relname = 'dealerships'
        and p.polname = 'Users can update their dealerships'
    `);
    assert.match(qual.rows[0]?.with_check ?? '', /dealership_identity_row_unchanged/);
    assert.match(qual.rows[0]?.with_check ?? '', /role = 'owner'/);

    await withRole(db, 'authenticated', OWNER, async (tx) => {
      await tx.query(`update public.dealerships set name = 'Lakeside Honda North' where id = $1`, [ROOF]);
    });
    const renamed = await db.query<{ name: string; dealer_id: string }>(
      `select name, marketcheck_dealer_id as dealer_id from public.dealerships where id = $1`,
      [ROOF],
    );
    assert.equal(renamed.rows[0]?.name, 'Lakeside Honda North');
    assert.equal(renamed.rows[0]?.dealer_id, '1038994');

    await assert.rejects(
      () => withRole(db, 'authenticated', OWNER, async (tx) => {
        await tx.query(
          `update public.dealerships set marketcheck_dealer_id = '999' where id = $1`,
          [ROOF],
        );
      }),
      (error: unknown) => /dealership identity columns cannot be changed from the client/i.test(messageOf(error)),
    );
    await assert.rejects(
      () => withRole(db, 'authenticated', OWNER, async (tx) => {
        await tx.query(
          `update public.dealerships set marketcheck_website_url = 'https://evil.example' where id = $1`,
          [ROOF],
        );
      }),
      (error: unknown) => /dealership identity columns cannot be changed from the client/i.test(messageOf(error)),
    );
    await assert.rejects(
      () => withRole(db, 'authenticated', OWNER, async (tx) => {
        await tx.query(`update public.dealerships set created_by = $2 where id = $1`, [ROOF, OTHER]);
      }),
      (error: unknown) => /dealership identity columns cannot be changed from the client/i.test(messageOf(error)),
    );

    await withRole(db, 'authenticated', OWNER, async (tx) => {
      await tx.query(`select set_config('request.jwt.claim.role', 'service_role', true)`);
      await tx.query(
        `update public.dealerships set marketcheck_dealer_id = 'spoofed' where id = $1`,
        [ROOF],
      );
    }).then(
      () => assert.fail('forged auth.role() updated a dealership identity column'),
      (error: unknown) => {
        assert.match(messageOf(error), /dealership identity columns cannot be changed from the client/i);
      },
    );

    await withRole(db, 'authenticated', OTHER, async (tx) => {
      await tx.query(`update public.dealerships set name = 'Stolen rooftop' where id = $1`, [ROOF]);
    });
    const stillOwnerName = await db.query<{ name: string }>(
      `select name from public.dealerships where id = $1`,
      [ROOF],
    );
    assert.equal(stillOwnerName.rows[0]?.name, 'Lakeside Honda North');

    await withRole(db, 'service_role', null, async (tx) => {
      await tx.query(
        `update public.dealerships
         set marketcheck_dealer_id = '1040000', marketcheck_website_url = 'https://real.example'
         where id = $1`,
        [ROOF],
      );
    }, 'service_role');
    const serviceEdited = await db.query<{ dealer_id: string; website: string }>(
      `select marketcheck_dealer_id as dealer_id, marketcheck_website_url as website
       from public.dealerships where id = $1`,
      [ROOF],
    );
    assert.equal(serviceEdited.rows[0]?.dealer_id, '1040000');
    assert.equal(serviceEdited.rows[0]?.website, 'https://real.example');

    await db.exec(`alter table public.dealerships add column onboarded_at timestamptz`);
    await db.exec(`alter table public.dealerships add column onboard_source text`);
    await db.query(
      `update public.dealerships set onboarded_at = '2026-01-01T00:00:00Z', onboard_source = 'marketcheck' where id = $1`,
      [ROOF],
    );
    await assert.rejects(
      () => withRole(db, 'authenticated', OWNER, async (tx) => {
        await tx.query(
          `update public.dealerships set onboard_source = 'client' where id = $1`,
          [ROOF],
        );
      }),
      (error: unknown) => /dealership identity columns cannot be changed from the client/i.test(messageOf(error)),
    );
    await assert.rejects(
      () => withRole(db, 'authenticated', OWNER, async (tx) => {
        await tx.query(
          `update public.dealerships set onboarded_at = now() where id = $1`,
          [ROOF],
        );
      }),
      (error: unknown) => /dealership identity columns cannot be changed from the client/i.test(messageOf(error)),
    );

    await db.exec(`alter table public.dealerships disable trigger prevent_dealership_identity_client_change`);
    await assert.rejects(
      () => withRole(db, 'authenticated', OWNER, async (tx) => {
        await tx.query(
          `update public.dealerships set marketcheck_dealer_id = 'with-check' where id = $1`,
          [ROOF],
        );
      }),
      (error: unknown) => /row-level security policy/i.test(messageOf(error)),
    );
    await db.exec(`alter table public.dealerships enable trigger prevent_dealership_identity_client_change`);

    await assert.rejects(
      () => withRole(db, 'authenticated', OWNER, async (tx) => {
        await tx.query(`update public.leads set dealer_id = 'hacked' where id = 'lead-1'`);
      }),
      (error: unknown) => /permission denied for table leads/i.test(messageOf(error)),
    );
    await assert.rejects(
      () => withRole(db, 'authenticated', OWNER, async (tx) => {
        await tx.query(`update public.uvs_vehicles set dealer_id = 'hacked' where id = 'veh-1'`);
      }),
      (error: unknown) => /permission denied for table uvs_vehicles/i.test(messageOf(error)),
    );
    await assert.rejects(
      () => withRole(db, 'authenticated', OWNER, async (tx) => {
        await tx.query(`insert into public.lead_delivery_logs (lead_id, dealer_id) values ('lead-1', '1038994')`);
      }),
      (error: unknown) => /permission denied for table lead_delivery_logs/i.test(messageOf(error)),
    );

    await withRole(db, 'service_role', null, async (tx) => {
      await tx.query(
        `insert into public.security_events (event_type, actor_role, dealership_id, metadata)
         values ('dealership_identity_locked', 'service_role', $1, '{"ok":true}'::jsonb)`,
        [ROOF],
      );
    }, 'service_role');
    const events = await db.query<{ event_type: string }>(
      `select event_type from public.security_events`,
    );
    assert.equal(events.rows.length, 1);
    assert.equal(events.rows[0]?.event_type, 'dealership_identity_locked');

    await assert.rejects(
      () => db.query(`update public.security_events set event_type = 'tampered'`),
      (error: unknown) => /security_events is append-only/i.test(messageOf(error)),
    );
    await assert.rejects(
      () => db.query(`delete from public.security_events`),
      (error: unknown) => /security_events is append-only/i.test(messageOf(error)),
    );
    await assert.rejects(
      () => db.query(`truncate public.security_events`),
      (error: unknown) => /security_events is append-only/i.test(messageOf(error)),
    );

    const flags = await db.query<{ rls: boolean; search_path: string | null; uvs_exec: boolean }>(`
      select c.relrowsecurity as rls,
             (
               select p.proconfig
               from pg_proc p
               join pg_namespace n on n.oid = p.pronamespace
               where n.nspname = 'private' and p.proname = 'alias_domains_valid'
             )::text as search_path,
             has_function_privilege('authenticated', 'public.update_uvs_vehicles_updated_at()', 'execute') as uvs_exec
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relname = 'security_events'
    `);
    assert.equal(flags.rows[0]?.rls, true);
    assert.match(flags.rows[0]?.search_path ?? '', /search_path=pg_catalog, private, pg_temp/);
    assert.equal(flags.rows[0]?.uvs_exec, false);

    const indexes = await db.query<{ indexdef: string }>(`
      select indexdef
      from pg_indexes
      where schemaname = 'public' and tablename = 'security_events'
    `);
    const defs = indexes.rows.map((item) => item.indexdef).join('\n');
    assert.match(defs, /created_at DESC/);
    assert.match(defs, /event_type, created_at DESC/);
    assert.match(defs, /dealership_id, created_at DESC/);
  } finally {
    await db.close();
  }
});

test('guards no-op when the advisor functions and demo_requests are absent', async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      create schema if not exists auth;
      create role anon nologin;
      create role authenticated nologin;
      create role service_role nologin bypassrls;
      create or replace function auth.uid()
      returns uuid language sql stable as $$ select null::uuid $$;
      create or replace function auth.role()
      returns text language sql stable as $$ select null::text $$;
      create table public.dealerships (
        id uuid primary key default gen_random_uuid(),
        name text not null,
        marketcheck_dealer_id text,
        marketcheck_zip text,
        marketcheck_website_url text,
        logo_url text,
        created_by uuid,
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now()
      );
      create table public.user_dealerships (
        user_id uuid not null,
        dealership_id uuid not null references public.dealerships(id),
        role text default 'owner',
        primary key (user_id, dealership_id)
      );
      create table public.profiles (id uuid primary key);
      create table public.leads (id text primary key);
      create table public.uvs_vehicles (id text primary key);
      create table public.lead_delivery_logs (id uuid primary key default gen_random_uuid(), lead_id text not null);
      create table public.dealer_close_fees (deal_id uuid primary key);
      alter table public.dealerships enable row level security;
    `);
    await db.exec(SQL);
    const present = await db.query<{ events: string | null; demo: string | null }>(`
      select to_regclass('public.security_events')::text as events,
             to_regclass('public.demo_requests')::text as demo
    `);
    assert.equal(present.rows[0]?.events, 'security_events');
    assert.equal(present.rows[0]?.demo, null);
  } finally {
    await db.close();
  }
});
