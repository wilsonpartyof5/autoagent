-- Phase 2A: multi-tenant groups, the 6-role rooftop hierarchy, and Alpha Admin.
-- Idempotent. Writes migration files only. Do not apply this from app code.
-- Concurrent indexes live in 20261213050001_phase_2a_analytics_indexes.sql.
--
-- private.user_has_rooftop_access keeps its existing signature (uuid, text).
-- The platform-admin bypass is removed so a platform_admin JWT cannot read
-- every rooftop through PostgREST. Inspection goes through the audited API.

create schema if not exists private;

create table if not exists public.dealer_groups (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  primary_domain text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint dealer_groups_name_not_blank check (char_length(btrim(name)) > 0)
);

alter table public.dealerships
  add column if not exists dealer_group_id uuid;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'dealerships_dealer_group_id_fkey'
      and conrelid = 'public.dealerships'::regclass
  ) then
    alter table public.dealerships
      add constraint dealerships_dealer_group_id_fkey
      foreign key (dealer_group_id) references public.dealer_groups(id);
  end if;
end $$;

alter table public.dealerships
  add column if not exists onboard_source text;

alter table public.dealerships
  add column if not exists is_qa boolean not null default false;

-- Prod already has dealerships_onboard_source_check for
-- ('otd_request','sales','inbound','referral'), including live inbound and
-- NULL rows. Drop and re-add the union so self_serve, admin, and qa fit
-- without rejecting those existing values. NULL stays allowed.
alter table public.dealerships
  drop constraint if exists dealerships_onboard_source_check;

alter table public.dealerships
  add constraint dealerships_onboard_source_check
  check (
    onboard_source is null
    or onboard_source in (
      'otd_request', 'sales', 'inbound', 'referral', 'self_serve', 'admin', 'qa'
    )
  );

create table if not exists public.dealer_invites (
  id uuid primary key default gen_random_uuid(),
  dealership_id uuid references public.dealerships(id),
  dealer_group_id uuid references public.dealer_groups(id),
  email text not null,
  role text not null,
  token_hash text not null unique,
  invited_by uuid not null,
  expires_at timestamptz not null,
  accepted_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  constraint dealer_invites_target_present check (
    dealership_id is not null or dealer_group_id is not null
  ),
  constraint dealer_invites_email_shape check (
    position('@' in email) > 1 and char_length(email) <= 320
  )
);

-- dealer_alias_domains already stores one Telnyx sending domain per dealer
-- (dealer_id, alias_domain). Those rows stay. Multi-tenant rooftop and group
-- domains are extra columns on the same table. Identity inserts that write
-- only dealer_id and alias_domain must keep succeeding, so domain stays
-- nullable when that legacy table is already present.
create table if not exists public.dealer_alias_domains (
  id uuid primary key default gen_random_uuid(),
  dealership_id uuid references public.dealerships(id),
  dealer_group_id uuid references public.dealer_groups(id),
  domain text not null,
  is_qa boolean not null default false,
  expires_at timestamptz,
  created_by uuid,
  created_at timestamptz not null default now(),
  constraint dealer_alias_domains_target_present check (
    dealership_id is not null or dealer_group_id is not null
  ),
  constraint dealer_alias_domains_domain_shape check (
    char_length(btrim(domain)) between 3 and 253
  )
);

alter table public.dealer_alias_domains
  add column if not exists id uuid default gen_random_uuid();

alter table public.dealer_alias_domains
  add column if not exists dealership_id uuid;

alter table public.dealer_alias_domains
  add column if not exists dealer_group_id uuid;

alter table public.dealer_alias_domains
  add column if not exists domain text;

alter table public.dealer_alias_domains
  add column if not exists is_qa boolean not null default false;

alter table public.dealer_alias_domains
  add column if not exists expires_at timestamptz;

alter table public.dealer_alias_domains
  add column if not exists created_by uuid;

alter table public.dealer_alias_domains
  add column if not exists created_at timestamptz not null default now();

do $$
begin
  if exists (
    select 1
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'dealer_alias_domains'
      and column_name = 'alias_domain'
  ) then
    update public.dealer_alias_domains
    set domain = alias_domain
    where domain is null
      and alias_domain is not null;
  end if;
end $$;

do $$
begin
  if not exists (
    select 1
    from pg_constraint c
    join pg_attribute a
      on a.attrelid = c.conrelid
     and a.attnum = any (c.conkey)
    where c.conrelid = 'public.dealer_alias_domains'::regclass
      and c.contype = 'f'
      and a.attname = 'dealership_id'
  ) then
    alter table public.dealer_alias_domains
      add constraint dealer_alias_domains_dealership_id_fkey
      foreign key (dealership_id) references public.dealerships(id);
  end if;

  if not exists (
    select 1
    from pg_constraint c
    join pg_attribute a
      on a.attrelid = c.conrelid
     and a.attnum = any (c.conkey)
    where c.conrelid = 'public.dealer_alias_domains'::regclass
      and c.contype = 'f'
      and a.attname = 'dealer_group_id'
  ) then
    alter table public.dealer_alias_domains
      add constraint dealer_alias_domains_dealer_group_id_fkey
      foreign key (dealer_group_id) references public.dealer_groups(id);
  end if;

  if not exists (
    select 1
    from pg_constraint
    where conname = 'dealer_alias_domains_target_present'
      and conrelid = 'public.dealer_alias_domains'::regclass
  ) then
    if exists (
      select 1
      from information_schema.columns
      where table_schema = 'public'
        and table_name = 'dealer_alias_domains'
        and column_name = 'dealer_id'
    ) then
      alter table public.dealer_alias_domains
        add constraint dealer_alias_domains_target_present
        check (
          dealership_id is not null
          or dealer_group_id is not null
          or dealer_id is not null
        );
    else
      alter table public.dealer_alias_domains
        add constraint dealer_alias_domains_target_present
        check (dealership_id is not null or dealer_group_id is not null);
    end if;
  end if;

  if not exists (
    select 1
    from pg_constraint
    where conname = 'dealer_alias_domains_domain_shape'
      and conrelid = 'public.dealer_alias_domains'::regclass
  ) then
    alter table public.dealer_alias_domains
      add constraint dealer_alias_domains_domain_shape
      check (domain is null or char_length(btrim(domain)) between 3 and 253);
  end if;
end $$;

-- Rooftop and group domains are unique. Shared Telnyx sending domains
-- (dealership_id and dealer_group_id both null) stay outside this index.
create unique index if not exists dealer_alias_domains_domain_uidx
  on public.dealer_alias_domains (lower(domain))
  where domain is not null
    and (dealership_id is not null or dealer_group_id is not null);

create unique index if not exists dealer_alias_domains_id_uidx
  on public.dealer_alias_domains (id);

-- Legacy desk strings become the canonical six before the check is added.
-- owner and salesperson are already canonical and stay put.
update public.user_dealerships
set role = case lower(regexp_replace(btrim(role), '[[:space:]/-]+', '_', 'g'))
  when 'owner_gm' then 'gm'
  when 'general_manager' then 'gm'
  when 'general_sales_manager' then 'gsm'
  when 'sales_manager' then 'gsm'
  when 'manager' then 'gsm'
  when 'bdc_manager' then 'internet_lead'
  when 'internet_manager' then 'internet_lead'
  when 'bdc' then 'internet_rep'
  when 'internet' then 'internet_rep'
  when 'sales' then 'salesperson'
  when 'owner' then 'owner'
  when 'gm' then 'gm'
  when 'gsm' then 'gsm'
  when 'internet_lead' then 'internet_lead'
  when 'internet_rep' then 'internet_rep'
  when 'salesperson' then 'salesperson'
  else role
end
where role is not null
  and role is distinct from case lower(regexp_replace(btrim(role), '[[:space:]/-]+', '_', 'g'))
    when 'owner_gm' then 'gm'
    when 'general_manager' then 'gm'
    when 'general_sales_manager' then 'gsm'
    when 'sales_manager' then 'gsm'
    when 'manager' then 'gsm'
    when 'bdc_manager' then 'internet_lead'
    when 'internet_manager' then 'internet_lead'
    when 'bdc' then 'internet_rep'
    when 'internet' then 'internet_rep'
    when 'sales' then 'salesperson'
    when 'owner' then 'owner'
    when 'gm' then 'gm'
    when 'gsm' then 'gsm'
    when 'internet_lead' then 'internet_lead'
    when 'internet_rep' then 'internet_rep'
    when 'salesperson' then 'salesperson'
    else role
  end;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'user_dealerships_role_check'
      and conrelid = 'public.user_dealerships'::regclass
  ) then
    alter table public.user_dealerships
      add constraint user_dealerships_role_check
      check (role in ('owner', 'gm', 'gsm', 'internet_lead', 'internet_rep', 'salesperson'));
  end if;
end $$;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'dealer_invites_role_check'
      and conrelid = 'public.dealer_invites'::regclass
  ) then
    alter table public.dealer_invites
      add constraint dealer_invites_role_check
      check (role in ('owner', 'gm', 'gsm', 'internet_lead', 'internet_rep', 'salesperson'));
  end if;
end $$;

do $$
begin
  if to_regclass('public.shopper_dealer_conversations') is null then
    return;
  end if;

  if not exists (
    select 1
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'shopper_dealer_conversations'
      and column_name = 'assigned_rep_id'
  ) then
    alter table public.shopper_dealer_conversations
      add column assigned_rep_id uuid references auth.users(id);
  elsif not exists (
    select 1
    from pg_constraint
    where conname = 'shopper_dealer_conversations_assigned_rep_id_fkey'
      and conrelid = 'public.shopper_dealer_conversations'::regclass
  ) then
    alter table public.shopper_dealer_conversations
      add constraint shopper_dealer_conversations_assigned_rep_id_fkey
      foreign key (assigned_rep_id) references auth.users(id);
  end if;

  -- rooftop_id is the stored rooftop. dealership_id mirrors it for the
  -- analytics indexes in the companion file.
  if not exists (
    select 1
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'shopper_dealer_conversations'
      and column_name = 'dealership_id'
  ) then
    alter table public.shopper_dealer_conversations
      add column dealership_id uuid generated always as (rooftop_id) stored;
  end if;
end $$;

do $$
begin
  if to_regclass('public.shopper_dealer_messages') is null then
    return;
  end if;

  if not exists (
    select 1
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'shopper_dealer_messages'
      and column_name = 'sender_user_id'
  ) then
    alter table public.shopper_dealer_messages
      add column sender_user_id uuid;
  end if;

  if not exists (
    select 1
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'shopper_dealer_messages'
      and column_name = 'conversation_id'
  ) then
    alter table public.shopper_dealer_messages
      add column conversation_id uuid generated always as (deal_id) stored;
  end if;
end $$;

-- 20261213031500 already created public.security_events
-- (event_type, actor_role, dealership_id, metadata) with immutability triggers.
-- Create that same shape only when this file runs on a database that lacks it.
create table if not exists public.security_events (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  event_type text not null,
  actor_user_id uuid,
  actor_role text,
  dealership_id uuid,
  target_type text,
  target_id text,
  ip_hash text,
  metadata jsonb not null default '{}'::jsonb
);

create table if not exists private.admin_inspect_audit (
  id uuid primary key default gen_random_uuid(),
  admin_user_id uuid not null,
  admin_email text not null,
  target_dealership_id uuid not null,
  action text not null,
  route text not null,
  ip_hash text,
  created_at timestamptz not null default now(),
  constraint admin_inspect_audit_email_length check (char_length(admin_email) between 3 and 320),
  constraint admin_inspect_audit_action_length check (char_length(action) between 1 and 80),
  constraint admin_inspect_audit_route_length check (char_length(route) between 1 and 240),
  constraint admin_inspect_audit_ip_hash_shape check (ip_hash is null or ip_hash ~ '^[0-9a-f]{64}$')
);

comment on table private.admin_inspect_audit is
  'Append-only Alpha Admin inspection log. Platform admins do not get a silent rooftop bypass.';

create or replace function private.reject_append_only_mutation()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  raise exception '% is append-only', tg_table_schema || '.' || tg_table_name
    using errcode = '55000';
end;
$$;

drop trigger if exists admin_inspect_audit_no_update_delete on private.admin_inspect_audit;
create trigger admin_inspect_audit_no_update_delete
  before update or delete on private.admin_inspect_audit
  for each row
  execute function private.reject_append_only_mutation();

drop trigger if exists admin_inspect_audit_no_truncate on private.admin_inspect_audit;
create trigger admin_inspect_audit_no_truncate
  before truncate on private.admin_inspect_audit
  for each statement
  execute function private.reject_append_only_mutation();

-- Phase 1A already installed security_events_immutable and
-- security_events_no_truncate. Do not drop or replace those triggers.

alter table public.dealer_groups enable row level security;
alter table public.dealer_groups force row level security;
alter table public.dealer_invites enable row level security;
alter table public.dealer_invites force row level security;
alter table public.dealer_alias_domains enable row level security;
alter table public.dealer_alias_domains force row level security;
alter table public.security_events enable row level security;
alter table public.security_events force row level security;
alter table private.admin_inspect_audit enable row level security;
alter table private.admin_inspect_audit force row level security;

revoke all on table public.dealer_groups from public, anon, authenticated;
revoke all on table public.dealer_invites from public, anon, authenticated;
revoke all on table public.dealer_alias_domains from public, anon, authenticated;
revoke all on table public.security_events from public, anon, authenticated;
revoke all on table private.admin_inspect_audit from public, anon, authenticated;

grant select, insert, update, delete on table public.dealer_groups to service_role;
grant select, insert, update, delete on table public.dealer_invites to service_role;
grant select, insert, update, delete on table public.dealer_alias_domains to service_role;
grant select, insert on table public.security_events to service_role;
grant select, insert on table private.admin_inspect_audit to service_role;

revoke all on function private.reject_append_only_mutation() from public, anon, authenticated;

-- Membership only. A platform_admin flag is not a rooftop membership.
create or replace function private.user_has_rooftop_access(
  target_dealership_id uuid,
  target_dealer_id text
)
returns boolean
language sql
security definer
set search_path = ''
stable
as $$
  select
    (select auth.uid()) is not null
    and (
      (
        target_dealership_id is not null
        and exists (
          select 1
          from public.user_dealerships ud
          where ud.user_id = (select auth.uid())
            and ud.dealership_id = target_dealership_id
        )
      )
      or (
        target_dealership_id is null
        and (select private.user_has_dealer_access(target_dealer_id))
      )
    );
$$;

revoke all on function private.user_has_rooftop_access(uuid, text) from public, anon;
grant execute on function private.user_has_rooftop_access(uuid, text) to authenticated;

-- The null-rooftop fallback and the older select policies also granted every
-- rooftop to a platform admin. Membership is the only PostgREST path.
do $$
begin
  if to_regprocedure('private.user_has_dealer_access(text)') is not null
     and exists (
       select 1
       from information_schema.columns
       where table_schema = 'public'
         and table_name = 'dealerships'
         and column_name = 'marketcheck_dealer_id'
     )
  then
    execute $fn$
      create or replace function private.user_has_dealer_access(target_dealer_id text)
      returns boolean
      language sql
      security definer
      set search_path = ''
      stable
      as $body$
        select
          coalesce(target_dealer_id, '') <> ''
          and exists (
            select 1
            from public.user_dealerships ud
            join public.dealerships d on d.id = ud.dealership_id
            where ud.user_id = (select auth.uid())
              and d.marketcheck_dealer_id = target_dealer_id
          );
      $body$;
    $fn$;
    execute 'revoke all on function private.user_has_dealer_access(text) from public';
    execute 'grant execute on function private.user_has_dealer_access(text) to authenticated';
  end if;

  if to_regprocedure('private.user_can_access_uvs_vehicle(uuid, text)') is not null then
    execute $fn$
      create or replace function private.user_can_access_uvs_vehicle(
        target_dealership_id uuid,
        target_dealer_id text
      )
      returns boolean
      language sql
      security definer
      set search_path = ''
      stable
      as $body$
        select
          (
            target_dealership_id is not null
            and exists (
              select 1
              from public.user_dealerships ud
              where ud.user_id = (select auth.uid())
                and ud.dealership_id = target_dealership_id
            )
          )
          or (
            target_dealership_id is null
            and (select private.user_has_dealer_access(target_dealer_id))
          );
      $body$;
    $fn$;
    execute 'revoke all on function private.user_can_access_uvs_vehicle(uuid, text) from public, anon';
    execute 'grant execute on function private.user_can_access_uvs_vehicle(uuid, text) to authenticated';
  end if;

  if to_regclass('public.dealerships') is not null then
    execute 'drop policy if exists "Platform admins can view dealerships" on public.dealerships';
  end if;
  if to_regclass('public.user_dealerships') is not null then
    execute 'drop policy if exists "Platform admins can view memberships" on public.user_dealerships';
  end if;
  if to_regclass('public.leads') is not null then
    execute 'drop policy if exists "Platform admins can view leads" on public.leads';
  end if;
  if to_regclass('public.inventory_vehicles') is not null then
    execute 'drop policy if exists "Platform admins can view legacy inventory" on public.inventory_vehicles';
  end if;
  if to_regclass('public.profiles') is not null then
    execute 'drop policy if exists "Platform admins can view profiles" on public.profiles';
  end if;
  if to_regclass('public.user_preferences') is not null then
    execute 'drop policy if exists "Platform admins can view user preferences" on public.user_preferences';
    execute 'drop policy if exists "Platform admins can view preferences" on public.user_preferences';
  end if;
  if to_regclass('public.app_sessions') is not null then
    execute 'drop policy if exists "Platform admins can view app sessions" on public.app_sessions';
  end if;
  if to_regclass('public.app_events') is not null then
    execute 'drop policy if exists "Platform admins can view app events" on public.app_events';
  end if;
  if to_regclass('public.dealership_billing_accounts') is not null then
    execute $p$
      drop policy if exists "Members can view dealership billing accounts"
        on public.dealership_billing_accounts;
      create policy "Members can view dealership billing accounts"
        on public.dealership_billing_accounts
        for select
        to authenticated
        using (
          exists (
            select 1
            from public.user_dealerships ud
            where ud.user_id = (select auth.uid())
              and ud.dealership_id = dealership_billing_accounts.dealership_id
          )
        );
    $p$;
  end if;
end $$;

create or replace function public.record_alpha_admin_access(
  p_admin_user_id uuid,
  p_admin_email text,
  p_route text,
  p_ip_hash text
)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_id uuid;
  v_email text;
  v_route text;
begin
  if p_admin_user_id is null then
    raise exception 'admin actor is required';
  end if;
  v_email := lower(btrim(coalesce(p_admin_email, '')));
  v_route := btrim(coalesce(p_route, ''));
  if v_email = '' or position('@' in v_email) = 0 or char_length(v_email) > 320 then
    raise exception 'admin actor is required';
  end if;
  if v_route = '' or char_length(v_route) > 240 then
    raise exception 'admin route is required';
  end if;
  if p_ip_hash is not null and p_ip_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'ip hash is invalid';
  end if;

  insert into public.security_events (
    event_type,
    actor_user_id,
    actor_role,
    target_type,
    target_id,
    ip_hash,
    metadata
  ) values (
    'alpha_admin_access',
    p_admin_user_id,
    'platform_admin',
    'route',
    v_route,
    p_ip_hash,
    jsonb_build_object('actor_email', v_email)
  )
  returning id into v_id;

  return v_id;
end;
$$;

create or replace function public.record_alpha_admin_inspection(
  p_admin_user_id uuid,
  p_admin_email text,
  p_target_dealership_id uuid,
  p_action text,
  p_route text,
  p_ip_hash text
)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_id uuid;
  v_email text;
  v_action text;
  v_route text;
begin
  if p_admin_user_id is null or p_target_dealership_id is null then
    raise exception 'inspection target is required';
  end if;
  v_email := lower(btrim(coalesce(p_admin_email, '')));
  v_action := btrim(coalesce(p_action, ''));
  v_route := btrim(coalesce(p_route, ''));
  if v_email = '' or position('@' in v_email) = 0 or char_length(v_email) > 320 then
    raise exception 'inspection actor is required';
  end if;
  if v_action = '' or char_length(v_action) > 80 or v_route = '' or char_length(v_route) > 240 then
    raise exception 'inspection route is required';
  end if;
  if p_ip_hash is not null and p_ip_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'ip hash is invalid';
  end if;

  insert into private.admin_inspect_audit (
    admin_user_id,
    admin_email,
    target_dealership_id,
    action,
    route,
    ip_hash
  ) values (
    p_admin_user_id,
    v_email,
    p_target_dealership_id,
    v_action,
    v_route,
    p_ip_hash
  )
  returning id into v_id;

  insert into public.security_events (
    event_type,
    actor_user_id,
    actor_role,
    dealership_id,
    target_type,
    target_id,
    ip_hash,
    metadata
  ) values (
    'alpha_admin_inspect',
    p_admin_user_id,
    'platform_admin',
    p_target_dealership_id,
    'rooftop',
    p_target_dealership_id::text,
    p_ip_hash,
    jsonb_build_object(
      'action', v_action,
      'route', v_route,
      'actor_email', v_email,
      'audit_id', v_id
    )
  );

  return v_id;
end;
$$;

create or replace function public.alpha_admin_platform_kpis(p_days integer default 30)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $kpi$
declare
  v_days integer;
  v_since timestamptz;
  v_scan_start timestamptz;
  v_active jsonb;
  v_searches jsonb;
  v_scratch jsonb;
  v_fair_use jsonb;
  v_discover jsonb;
  v_revenue jsonb;
  v_onboarding jsonb;
  v_sla jsonb;
  v_otd jsonb;
  v_vendor jsonb;
  v_billing bigint;
  v_new bigint;
  v_window bigint;
  v_missing jsonb := '[]'::jsonb;
begin
  v_days := least(92, greatest(1, coalesce(p_days, 30)));
  v_since := pg_catalog.now() - make_interval(days => v_days);
  v_scan_start := pg_catalog.now() - make_interval(days => greatest(v_days, 30));

  create temporary table if not exists pg_temp.alpha_admin_activity (
    user_id uuid not null,
    active_at timestamptz not null
  ) on commit drop;
  truncate pg_temp.alpha_admin_activity;

  begin
    insert into pg_temp.alpha_admin_activity (user_id, active_at)
    select d.consumer_user_id, d.created_at
    from public.shopper_deals d
    where d.created_at >= v_scan_start
      and d.consumer_user_id is not null;
    insert into pg_temp.alpha_admin_activity (user_id, active_at)
    select d.consumer_user_id, d.updated_at
    from public.shopper_deals d
    where d.updated_at >= v_scan_start
      and d.consumer_user_id is not null;
  exception
    when undefined_table or undefined_column then
      v_missing := v_missing || jsonb_build_array('public.shopper_deals');
  end;

  begin
    insert into pg_temp.alpha_admin_activity (user_id, active_at)
    select e.user_id, e.created_at
    from public.shopper_credit_events e
    where e.created_at >= v_scan_start
      and e.user_id is not null;
  exception
    when undefined_table or undefined_column then
      v_missing := v_missing || jsonb_build_array('public.shopper_credit_events');
  end;

  begin
    if to_regclass('public.shopper_market_lookup_hits') is null then
      v_missing := v_missing || jsonb_build_array('public.shopper_market_lookup_hits');
    else
      insert into pg_temp.alpha_admin_activity (user_id, active_at)
      select h.user_id, h.created_at
      from public.shopper_market_lookup_hits h
      where h.created_at >= v_scan_start;
    end if;
  exception
    when undefined_table or undefined_column then
      v_missing := v_missing || jsonb_build_array('public.shopper_market_lookup_hits');
  end;

  begin
    insert into pg_temp.alpha_admin_activity (user_id, active_at)
    select c.consumer_user_id, m.sent_at
    from public.shopper_dealer_messages m
    join public.shopper_dealer_conversations c on c.deal_id = m.deal_id
    where m.author = 'shopper'
      and m.sent_at >= v_scan_start
      and c.consumer_user_id is not null;
  exception
    when undefined_table or undefined_column then
      v_missing := v_missing || jsonb_build_array('public.shopper_dealer_messages');
  end;

  begin
    if to_regclass('public.drevvy_search_queries') is null then
      v_missing := v_missing || jsonb_build_array('public.drevvy_search_queries');
    else
      execute $search_activity$
        insert into pg_temp.alpha_admin_activity (user_id, active_at)
        select q.consumer_user_id, q.created_at
        from public.drevvy_search_queries q
        where q.created_at >= $1
          and q.consumer_user_id is not null
      $search_activity$ using v_scan_start;
    end if;
  exception
    when undefined_table or undefined_column then
      v_missing := v_missing || jsonb_build_array('public.drevvy_search_queries');
  end;

  begin
    if to_regclass('public.drevvy_fair_use_daily') is null then
      v_missing := v_missing || jsonb_build_array('public.drevvy_fair_use_daily');
    else
      execute $fair_activity$
        insert into pg_temp.alpha_admin_activity (user_id, active_at)
        select f.consumer_user_id, f.day::timestamptz
        from public.drevvy_fair_use_daily f
        where f.day >= $1::date
          and f.consumer_user_id is not null
      $fair_activity$ using v_scan_start;
    end if;
  exception
    when undefined_table or undefined_column then
      v_missing := v_missing || jsonb_build_array('public.drevvy_fair_use_daily');
  end;

  begin
    delete from pg_temp.alpha_admin_activity a
    using public.consumer_profiles p
    where p.user_id = a.user_id
      and p.status = 'disabled';
  exception
    when undefined_table or undefined_column then
      v_missing := v_missing || jsonb_build_array('public.consumer_profiles');
  end;

  select count(distinct user_id)
  into v_window
  from pg_temp.alpha_admin_activity
  where active_at >= v_since;

  v_new := 0;
  begin
    select count(*)
    into v_new
    from public.consumer_profiles p
    where p.created_at >= v_since
      and coalesce(p.status, 'active') <> 'disabled';
  exception
    when undefined_table or undefined_column then
      v_missing := v_missing || jsonb_build_array('public.consumer_profiles');
      v_new := 0;
  end;

  select jsonb_build_object(
    'dau', (
      select count(distinct user_id)
      from pg_temp.alpha_admin_activity
      where active_at >= pg_catalog.now() - interval '1 day'
    ),
    'wau', (
      select count(distinct user_id)
      from pg_temp.alpha_admin_activity
      where active_at >= pg_catalog.now() - interval '7 days'
    ),
    'mau', (
      select count(distinct user_id)
      from pg_temp.alpha_admin_activity
      where active_at >= pg_catalog.now() - interval '30 days'
    ),
    'window_active', v_window,
    'new_shoppers', v_new,
    'returning_shoppers', greatest(0, v_window - v_new)
  )
  into v_active;

  v_searches := jsonb_build_object(
    'available', false,
    'total', 0,
    'by_mode', '{}'::jsonb,
    'zero_result_rate', null,
    'top_make_model', '[]'::jsonb
  );
  begin
    if to_regclass('public.drevvy_search_queries') is null then
      v_missing := v_missing || jsonb_build_array('public.drevvy_search_queries');
    else
      execute $search_panel$
        with rows as (
          select
            coalesce(mode::text, 'unknown') as mode,
            coalesce(make::text, '') as make,
            coalesce(model::text, '') as model,
            case
              when result_count is not null then result_count = 0
              else false
            end as zero_hit
          from public.drevvy_search_queries
          where created_at >= $1
        )
        select jsonb_build_object(
          'available', true,
          'total', count(*),
          'by_mode', coalesce((
            select jsonb_object_agg(mode, c)
            from (select mode, count(*) as c from rows group by mode) modes
          ), '{}'::jsonb),
          'zero_result_rate', case
            when count(*) = 0 then 0
            else round((count(*) filter (where zero_hit))::numeric / count(*), 4)
          end,
          'top_make_model', coalesce((
            select jsonb_agg(jsonb_build_object('make', make, 'model', model, 'count', c) order by c desc)
            from (
              select make, model, count(*) as c
              from rows
              where make <> '' or model <> ''
              group by make, model
              order by c desc
              limit 10
            ) top_pairs
          ), '[]'::jsonb)
        )
        from rows
      $search_panel$
      into v_searches
      using v_since;
    end if;
  exception
    when undefined_table or undefined_column then
      v_missing := v_missing || jsonb_build_array('public.drevvy_search_queries');
  end;

  v_fair_use := jsonb_build_object('available', false, 'total_asks', 0, 'cap_hits', 0);
  begin
    if to_regclass('public.drevvy_fair_use_daily') is null then
      v_missing := v_missing || jsonb_build_array('public.drevvy_fair_use_daily');
    else
      execute $fair_panel$
        select jsonb_build_object(
          'available', true,
          'total_asks', coalesce(sum(asks), 0),
          'cap_hits', coalesce(sum(case when cap_hit_logged then 1 else 0 end), 0)
        )
        from public.drevvy_fair_use_daily
        where day >= $1::date
      $fair_panel$
      into v_fair_use
      using v_since;
    end if;
  exception
    when undefined_table or undefined_column then
      v_missing := v_missing || jsonb_build_array('public.drevvy_fair_use_daily');
  end;

  -- Current buckets only. The table is pruned daily, so this is not a window sum.
  v_discover := jsonb_build_object(
    'scope', 'point_in_time',
    'note', 'public_discover_rate_limits is pruned daily and is not a 30-day cumulative total',
    'disc_search', 0,
    'disc_detail', 0,
    'ask_user', 0,
    'ask_ip', 0
  );
  begin
    if to_regclass('public.public_discover_rate_limits') is null then
      v_missing := v_missing || jsonb_build_array('public.public_discover_rate_limits');
    else
      select jsonb_build_object(
        'scope', 'point_in_time',
        'note', 'public_discover_rate_limits is pruned daily and is not a 30-day cumulative total',
        'disc_search', coalesce(sum(hit_count) filter (where bucket like 'disc:search%'), 0),
        'disc_detail', coalesce(sum(hit_count) filter (where bucket like 'disc:detail%'), 0),
        'ask_user', coalesce(sum(hit_count) filter (where bucket like 'ask:u%'), 0),
        'ask_ip', coalesce(sum(hit_count) filter (where bucket like 'ask:ip%'), 0)
      )
      into v_discover
      from public.public_discover_rate_limits;
    end if;
  exception
    when undefined_table or undefined_column then
      v_missing := v_missing || jsonb_build_array('public.public_discover_rate_limits');
  end;

  v_revenue := jsonb_build_object(
    'unlocks', 0,
    'credit_events', '[]'::jsonb,
    'store_available', false,
    'store_transactions', 0,
    'gross_cents', 0,
    'refunds_cents', 0,
    'net_cents', 0,
    'store_revenue_cents', 0,
    'revenuecat_available', false,
    'revenuecat_events', 0
  );
  begin
    select count(*)
    into v_billing
    from public.shopper_market_unlocks
    where unlocked_at >= v_since;
    v_revenue := v_revenue || jsonb_build_object('unlocks', coalesce(v_billing, 0));
  exception
    when undefined_table or undefined_column then
      v_missing := v_missing || jsonb_build_array('public.shopper_market_unlocks');
  end;

  begin
    select coalesce(jsonb_agg(jsonb_build_object(
      'event_type', event_type,
      'key_kind', key_kind,
      'count', n,
      'amount', amount
    ) order by event_type, key_kind), '[]'::jsonb)
    into v_scratch
    from (
      select
        event_type,
        coalesce(key_kind, 'unspecified') as key_kind,
        count(*) as n,
        coalesce(sum(amount), 0) as amount
      from public.shopper_credit_events
      where created_at >= v_since
      group by event_type, coalesce(key_kind, 'unspecified')
    ) grouped;
    v_revenue := v_revenue || jsonb_build_object(
      'credit_events', coalesce(v_scratch, '[]'::jsonb),
      'credit_event_count', coalesce((
        select sum((item->>'count')::bigint)
        from jsonb_array_elements(coalesce(v_scratch, '[]'::jsonb)) item
      ), 0)
    );
  exception
    when undefined_table or undefined_column then
      v_missing := v_missing || jsonb_build_array('public.shopper_credit_events');
  end;

  begin
    if to_regclass('public.store_transactions') is null then
      v_missing := v_missing || jsonb_build_array('public.store_transactions');
    else
      execute $store_panel$
        select jsonb_build_object(
          'store_available', true,
          'store_transactions', count(*) filter (where granted_at >= $1),
          'gross_cents', coalesce(sum(pack_price_cents) filter (where granted_at >= $1), 0),
          'refunds_cents', coalesce(sum(pack_price_cents) filter (where reversed_at >= $1), 0),
          'net_cents',
            coalesce(sum(pack_price_cents) filter (where granted_at >= $1), 0)
            - coalesce(sum(pack_price_cents) filter (where reversed_at >= $1), 0),
          'store_revenue_cents',
            coalesce(sum(pack_price_cents) filter (where granted_at >= $1), 0)
            - coalesce(sum(pack_price_cents) filter (where reversed_at >= $1), 0)
        )
        from public.store_transactions
        where granted_at >= $1
           or reversed_at >= $1
      $store_panel$
      into v_scratch
      using v_since;
      v_revenue := v_revenue || v_scratch;
    end if;
  exception
    when undefined_table or undefined_column then
      v_missing := v_missing || jsonb_build_array('public.store_transactions');
  end;

  begin
    if to_regclass('public.drevvy_revenuecat_events') is null then
      v_missing := v_missing || jsonb_build_array('public.drevvy_revenuecat_events');
    else
      execute $rc_panel$
        select count(*)
        from public.drevvy_revenuecat_events
        where received_at >= $1
          and upper(coalesce(environment, '')) <> 'SANDBOX'
      $rc_panel$
      into v_billing
      using v_since;
      v_revenue := v_revenue || jsonb_build_object(
        'revenuecat_available', true,
        'revenuecat_events', coalesce(v_billing, 0)
      );
    end if;
  exception
    when undefined_table or undefined_column then
      v_missing := v_missing || jsonb_build_array('public.drevvy_revenuecat_events');
  end;

  v_onboarding := jsonb_build_object(
    'total', 0,
    'live', 0,
    'qa', 0,
    'onboarded', 0,
    'by_onboard_source', '[]'::jsonb,
    'roles', '[]'::jsonb,
    'invites_pending', 0,
    'invites_accepted', 0,
    'billing_accounts', 0
  );
  begin
    with roofs as (
      select
        d.id,
        coalesce(d.onboard_source, 'unknown') as source,
        (coalesce(d.onboard_source = 'qa', false) or coalesce(d.is_qa, false)) as is_qa,
        exists (
          select 1
          from public.user_dealerships ud
          where ud.dealership_id = d.id
        ) as has_member
      from public.dealerships d
    )
    select jsonb_build_object(
      'total', count(*),
      'qa', count(*) filter (where is_qa),
      'live', count(*) filter (where not is_qa),
      'onboarded', count(*) filter (
        where not is_qa
          and (source in ('self_serve', 'admin') or has_member)
      ),
      'by_onboard_source', coalesce((
        select jsonb_agg(jsonb_build_object('source', source, 'count', n) order by source)
        from (
          select source, count(*) as n
          from roofs
          where not is_qa
          group by source
        ) sources
      ), '[]'::jsonb),
      'roles', coalesce((
        select jsonb_agg(jsonb_build_object('role', role, 'count', n) order by role)
        from (
          select ud.role, count(*) as n
          from public.user_dealerships ud
          join public.dealerships d on d.id = ud.dealership_id
          where not (coalesce(d.onboard_source = 'qa', false) or coalesce(d.is_qa, false))
          group by ud.role
        ) role_counts
      ), '[]'::jsonb),
      'invites_pending', (
        select count(*)
        from public.dealer_invites i
        where i.accepted_at is null
          and i.revoked_at is null
          and i.expires_at > pg_catalog.now()
      ),
      'invites_accepted', (
        select count(*)
        from public.dealer_invites i
        where i.accepted_at is not null
      ),
      'billing_accounts', 0
    )
    into v_onboarding
    from roofs;
  exception
    when undefined_table or undefined_column then
      v_missing := v_missing || jsonb_build_array('public.dealerships');
  end;

  begin
    select count(*)
    into v_billing
    from public.dealership_billing_accounts b
    join public.dealerships d on d.id = b.dealership_id
    where not (coalesce(d.onboard_source = 'qa', false) or coalesce(d.is_qa, false));
    v_onboarding := v_onboarding || jsonb_build_object('billing_accounts', coalesce(v_billing, 0));
  exception
    when undefined_table or undefined_column then
      v_missing := v_missing || jsonb_build_array('public.dealership_billing_accounts');
  end;

  v_sla := jsonb_build_object(
    'replied', 0,
    'unanswered', 0,
    'p50_minutes', null,
    'p90_minutes', null,
    'within_15m', null,
    'within_30m', null,
    'within_60m', null,
    'breaches', 0,
    'top_rooftops', '[]'::jsonb
  );
  begin
    with live_threads as (
      select
        c.rooftop_id,
        d.name,
        c.created_at,
        c.first_reply_at,
        case
          when c.first_reply_at is not null and c.first_reply_at >= c.created_at
            then extract(epoch from (c.first_reply_at - c.created_at)) / 60.0
          else null
        end as minutes
      from public.shopper_dealer_conversations c
      join public.dealerships d on d.id = c.rooftop_id
      where c.created_at >= v_since
        and not (coalesce(d.onboard_source = 'qa', false) or coalesce(d.is_qa, false))
    )
    select jsonb_build_object(
      'replied', count(*) filter (where first_reply_at is not null),
      'unanswered', count(*) filter (where first_reply_at is null),
      'p50_minutes', round((percentile_cont(0.5) within group (order by minutes))::numeric, 1),
      'p90_minutes', round((percentile_cont(0.9) within group (order by minutes))::numeric, 1),
      'within_15m', round(
        100.0 * count(*) filter (where minutes is not null and minutes <= 15)
        / nullif(count(*) filter (where first_reply_at is not null), 0),
        1
      ),
      'within_30m', round(
        100.0 * count(*) filter (where minutes is not null and minutes <= 30)
        / nullif(count(*) filter (where first_reply_at is not null), 0),
        1
      ),
      'within_60m', round(
        100.0 * count(*) filter (where minutes is not null and minutes <= 60)
        / nullif(count(*) filter (where first_reply_at is not null), 0),
        1
      ),
      'breaches', count(*) filter (
        where (minutes is not null and minutes > 60)
          or (
            first_reply_at is null
            and created_at <= pg_catalog.now() - interval '60 minutes'
          )
      ),
      'top_rooftops', coalesce((
        select jsonb_agg(item order by (item->>'n')::int desc, item->>'name')
        from (
          select jsonb_build_object(
            'rooftop_id', rooftop_id,
            'name', name,
            'n', n,
            'p50_minutes', round(p50::numeric, 1),
            'meets_sample', n >= 10
          ) as item
          from (
            select
              rooftop_id,
              name,
              count(*) as n,
              percentile_cont(0.5) within group (order by minutes) as p50
            from live_threads
            group by rooftop_id, name
            having count(*) >= 1
            order by count(*) desc, name
            limit 10
          ) ranked
        ) packed
      ), '[]'::jsonb)
    )
    into v_sla
    from live_threads;
  exception
    when undefined_table or undefined_column then
      v_missing := v_missing || jsonb_build_array('public.shopper_dealer_conversations');
  end;

  v_otd := jsonb_build_object(
    'off_network_requests', 0,
    'otd_shares', 0,
    'itemized', 0,
    'marked_sold', 0,
    'close_fees', 0,
    'close_fee_cents', 0
  );
  begin
    select count(*)
    into v_billing
    from public.off_network_otd_requests
    where created_at >= v_since;
    v_otd := v_otd || jsonb_build_object('off_network_requests', coalesce(v_billing, 0));
  exception
    when undefined_table or undefined_column then
      v_missing := v_missing || jsonb_build_array('public.off_network_otd_requests');
  end;

  begin
    select jsonb_build_object(
      'otd_shares', count(*) filter (where c.written_otd_cents is not null),
      'itemized', count(*) filter (where c.otd_itemized_at is not null),
      'marked_sold', count(*) filter (where c.dealer_marked_sold_at is not null)
    )
    into v_scratch
    from public.shopper_dealer_conversations c
    join public.dealerships d on d.id = c.rooftop_id
    where c.created_at >= v_since
      and not (coalesce(d.onboard_source = 'qa', false) or coalesce(d.is_qa, false));
    v_otd := v_otd || coalesce(v_scratch, '{}'::jsonb);
  exception
    when undefined_table or undefined_column then
      v_missing := v_missing || jsonb_build_array('public.shopper_dealer_conversations');
  end;

  begin
    select jsonb_build_object(
      'close_fees', count(*) filter (where f.status <> 'void'),
      'close_fee_cents', coalesce(sum(f.amount_cents) filter (where f.status <> 'void'), 0),
      'close_fee_status', jsonb_build_object(
        'due', count(*) filter (where f.status = 'due'),
        'invoiced', count(*) filter (where f.status = 'invoiced'),
        'paid', count(*) filter (where f.status = 'paid')
      )
    )
    into v_scratch
    from public.dealer_close_fees f
    left join public.dealerships d on d.id = f.rooftop_id
    where f.created_at >= v_since
      and f.status <> 'void'
      and (
        d.id is null
        or not (coalesce(d.onboard_source = 'qa', false) or coalesce(d.is_qa, false))
      );
    v_otd := v_otd || coalesce(v_scratch, '{}'::jsonb);
  exception
    when undefined_table or undefined_column then
      v_missing := v_missing || jsonb_build_array('public.dealer_close_fees');
  end;

  v_vendor := jsonb_build_object(
    'rate_limits', jsonb_build_object(
      'mc_car', 0,
      'mc_photo', 0,
      'ask', 0,
      'photo_ip', 0
    ),
    'app_event_errors', 0,
    'app_event_canaries', 0,
    'input_tokens', 0,
    'output_tokens', 0,
    'cost_usd', 0,
    'platform_bills_available', false,
    'platform_bills_usd', 0,
    'vendor_incidents_available', false,
    'open_vendor_incidents', 0
  );
  begin
    select jsonb_build_object(
      'mc_car', coalesce(sum(hit_count) filter (where bucket like 'mc:car%'), 0),
      'mc_photo', coalesce(sum(hit_count) filter (where bucket like 'mc:photo%'), 0),
      'ask', coalesce(sum(hit_count) filter (where bucket like 'ask:%'), 0),
      'photo_ip', coalesce(sum(hit_count) filter (where bucket like 'photo:ip%'), 0)
    )
    into v_scratch
    from public.public_discover_rate_limits;
    v_scratch := coalesce(v_scratch, '{}'::jsonb) || jsonb_build_object(
      'scope', 'point_in_time',
      'note', 'public_discover_rate_limits is pruned daily and is not a 30-day cumulative total'
    );
    v_vendor := v_vendor || jsonb_build_object('rate_limits', v_scratch);
  exception
    when undefined_table or undefined_column then
      v_missing := v_missing || jsonb_build_array('public.public_discover_rate_limits');
  end;

  begin
    select jsonb_build_object(
      'app_event_errors', count(*) filter (
        where error_code is not null or status = 'error'
      ),
      'app_event_canaries', count(*) filter (
        where event_name ilike '%canary%'
      )
    )
    into v_scratch
    from public.app_events
    where occurred_at >= v_since;
    v_vendor := v_vendor || coalesce(v_scratch, '{}'::jsonb);
  exception
    when undefined_table or undefined_column then
      v_missing := v_missing || jsonb_build_array('public.app_events');
  end;

  begin
    select jsonb_build_object(
      'input_tokens', coalesce(sum(input_tokens), 0),
      'output_tokens', coalesce(sum(output_tokens), 0),
      'cost_usd', coalesce(sum(cost_usd), 0)
    )
    into v_scratch
    from public.brain_runs
    where started_at >= v_since;
    v_vendor := v_vendor || coalesce(v_scratch, '{}'::jsonb);
  exception
    when undefined_table or undefined_column then
      v_missing := v_missing || jsonb_build_array('public.brain_runs');
  end;

  begin
    if to_regclass('public.platform_bills') is not null then
      execute $bills$
        select coalesce(sum(amount_usd), 0)
        from public.platform_bills
        where billed_month >= date_trunc('month', $1::timestamptz)::date
      $bills$
      into v_billing
      using v_since;
      v_vendor := v_vendor || jsonb_build_object(
        'platform_bills_available', true,
        'platform_bills_usd', coalesce(v_billing, 0)
      );
    end if;
  exception
    when undefined_table or undefined_column then
      v_vendor := v_vendor || jsonb_build_object('platform_bills_available', false);
      v_missing := v_missing || jsonb_build_array('public.platform_bills');
  end;

  begin
    if to_regclass('public.vendor_incidents') is not null then
      execute $incidents$
        select count(*)
        from public.vendor_incidents
        where resolved_at is null
      $incidents$
      into v_billing;
      v_vendor := v_vendor || jsonb_build_object(
        'vendor_incidents_available', true,
        'open_vendor_incidents', coalesce(v_billing, 0)
      );
    end if;
  exception
    when undefined_table or undefined_column then
      v_vendor := v_vendor || jsonb_build_object('vendor_incidents_available', false);
      v_missing := v_missing || jsonb_build_array('public.vendor_incidents');
  end;

  select coalesce(jsonb_agg(distinct item), '[]'::jsonb)
  into v_missing
  from jsonb_array_elements(v_missing) item;

  return jsonb_build_object(
    'window_days', v_days,
    'generated_at', pg_catalog.now(),
    'missing', coalesce(v_missing, '[]'::jsonb),
    'active_shoppers', v_active,
    'searches_and_discovery', jsonb_build_object(
      'searches', v_searches,
      'fair_use', v_fair_use,
      'rate_limits', v_discover
    ),
    'fair_price_and_revenue', v_revenue,
    'dealer_onboarding', v_onboarding,
    'response_time_sla', v_sla,
    'otd_and_closed_deals', v_otd,
    'vendor_cost_health', v_vendor
  );
end;
$kpi$;

comment on function public.alpha_admin_platform_kpis(integer) is
  'Pre-aggregated Alpha Admin KPIs. Counts and grouped totals only. No shopper rows and no MarketCheck resale payloads.';

revoke all on function public.record_alpha_admin_access(uuid, text, text, text) from public, anon, authenticated;
revoke all on function public.record_alpha_admin_inspection(uuid, text, uuid, text, text, text) from public, anon, authenticated;
revoke all on function public.alpha_admin_platform_kpis(integer) from public, anon, authenticated;

grant execute on function public.record_alpha_admin_access(uuid, text, text, text) to service_role;
grant execute on function public.record_alpha_admin_inspection(uuid, text, uuid, text, text, text) to service_role;
grant execute on function public.alpha_admin_platform_kpis(integer) to service_role;
