-- Phase 1A urgent security lockdown (S1 + High).
--
-- Live dealer and shopper writes in apps/drevvy-backend go through
-- createAdminClient() (service_role): rooftop reads, profile reads, close-fee
-- inserts, and the desk API. No route writes public.leads, public.uvs_vehicles,
-- or public.lead_delivery_logs with the anon or authenticated JWT. The browser
-- Supabase client is used for auth only. create_own_dealership(text, text,
-- text, text, text) is the only signature in supabase/migrations.
--
-- Identity columns on public.dealerships stay writable by service_role,
-- postgres, and supabase_admin. Owners may still update the other columns.
-- The client gate is current_setting('role', true) IS DISTINCT FROM
-- 'service_role' AND auth.role() IS DISTINCT FROM 'service_role'. current_user
-- is what the trigger trusts, because request.jwt.claim.role can be set_config'd
-- without becoming service_role.

create schema if not exists private;

-- ---------------------------------------------------------------------------
-- S1. create_own_dealership is service_role only.
-- ---------------------------------------------------------------------------

do $$
declare
  fn regprocedure;
begin
  if to_regprocedure('public.create_own_dealership(text, text, text, text, text)') is not null then
    revoke all on function public.create_own_dealership(text, text, text, text, text)
      from public, anon, authenticated;
    grant execute on function public.create_own_dealership(text, text, text, text, text)
      to service_role;
  end if;

  for fn in
    select p.oid::regprocedure
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname = 'create_own_dealership'
  loop
    execute format('revoke all on function %s from public, anon, authenticated', fn);
    execute format('grant execute on function %s to service_role', fn);
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- S1. Owners cannot rewrite dealership identity / verification columns.
-- ---------------------------------------------------------------------------

create or replace function private.dealership_identity_row_unchanged(candidate public.dealerships)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  stored jsonb;
  proposed jsonb := to_jsonb(candidate);
  col text;
begin
  select to_jsonb(d)
    into stored
  from public.dealerships d
  where d.id = candidate.id;

  if stored is null then
    return false;
  end if;

  foreach col in array array[
    'marketcheck_website_url',
    'marketcheck_dealer_id',
    'onboarded_at',
    'onboard_source',
    'created_by'
  ]
  loop
    if (stored ? col) and (stored -> col is distinct from proposed -> col) then
      return false;
    end if;
  end loop;

  return true;
end;
$$;

revoke all on function private.dealership_identity_row_unchanged(public.dealerships)
  from public, anon, authenticated;
grant execute on function private.dealership_identity_row_unchanged(public.dealerships)
  to authenticated, service_role;

create or replace function private.prevent_dealership_identity_client_change()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  -- Migration owners and the real service_role session (PostgREST SET ROLE).
  if current_user in ('postgres', 'supabase_admin', 'service_role') then
    return new;
  end if;

  -- current_setting('role', true) is distinct from 'service_role'
  -- and auth.role() is distinct from 'service_role' on a client request.
  -- A forged claim still fails the current_user test above, so the column
  -- lock runs for every remaining role.
  if (
       current_setting('role', true) is distinct from 'service_role'
       and auth.role() is distinct from 'service_role'
     )
     or current_user not in ('postgres', 'supabase_admin', 'service_role')
  then
    if not private.dealership_identity_row_unchanged(new) then
      raise exception 'dealership identity columns cannot be changed from the client'
        using errcode = '42501';
    end if;
  end if;

  return new;
end;
$$;

revoke all on function private.prevent_dealership_identity_client_change()
  from public, anon, authenticated;

drop trigger if exists prevent_dealership_identity_client_change on public.dealerships;
create trigger prevent_dealership_identity_client_change
  before update on public.dealerships
  for each row
  execute function private.prevent_dealership_identity_client_change();

do $$
declare
  pol record;
begin
  for pol in
    select p.polname
    from pg_policy p
    where p.polrelid = 'public.dealerships'::regclass
      and p.polcmd = 'w'
  loop
    execute format('drop policy %I on public.dealerships', pol.polname);
  end loop;
end $$;

drop policy if exists "Users can update their dealerships" on public.dealerships;
create policy "Users can update their dealerships"
  on public.dealerships
  for update
  to authenticated
  using (
    exists (
      select 1
      from public.user_dealerships
      where user_dealerships.dealership_id = dealerships.id
        and user_dealerships.user_id = (select auth.uid())
        and user_dealerships.role = 'owner'
    )
  )
  with check (
    exists (
      select 1
      from public.user_dealerships
      where user_dealerships.dealership_id = dealerships.id
        and user_dealerships.user_id = (select auth.uid())
        and user_dealerships.role = 'owner'
    )
    and private.dealership_identity_row_unchanged(dealerships)
  );

-- ---------------------------------------------------------------------------
-- High. Direct PostgREST writes on leads, inventory, and delivery logs.
-- ---------------------------------------------------------------------------

do $$
declare
  pol record;
begin
  for pol in
    select p.polname
    from pg_policy p
    where p.polrelid = 'public.leads'::regclass
      and p.polcmd = 'w'
  loop
    execute format('drop policy %I on public.leads', pol.polname);
  end loop;

  for pol in
    select p.polname
    from pg_policy p
    where p.polrelid = 'public.uvs_vehicles'::regclass
      and p.polcmd = 'w'
  loop
    execute format('drop policy %I on public.uvs_vehicles', pol.polname);
  end loop;

  for pol in
    select p.polname
    from pg_policy p
    where p.polrelid = 'public.lead_delivery_logs'::regclass
      and p.polcmd = 'a'
  loop
    execute format('drop policy %I on public.lead_delivery_logs', pol.polname);
  end loop;
end $$;

drop policy if exists "Members can update dealership leads" on public.leads;
drop policy if exists "Users can update own leads" on public.leads;
drop policy if exists "Platform admins can update leads" on public.leads;

drop policy if exists "Members can update rooftop vehicles" on public.uvs_vehicles;

drop policy if exists "Members can insert dealership delivery logs" on public.lead_delivery_logs;
drop policy if exists "Users can insert own delivery logs" on public.lead_delivery_logs;

revoke update on table public.leads from public, anon, authenticated;
revoke update on table public.uvs_vehicles from public, anon, authenticated;
revoke insert on table public.lead_delivery_logs from public, anon, authenticated;

grant select, insert, update, delete on table public.leads to service_role;
grant select, insert, update, delete on table public.uvs_vehicles to service_role;
grant select, insert, update, delete on table public.lead_delivery_logs to service_role;

-- ---------------------------------------------------------------------------
-- High. Unused client INSERT/UPDATE/DELETE where no live route needs them.
-- profiles keeps authenticated UPDATE (own-profile policy; privileged columns
-- stay behind the existing BEFORE UPDATE guard). dealerships keeps
-- authenticated UPDATE so owners can edit non-identity columns.
-- dealer_close_fees is inserted by the service_role shopper API only.
-- demo_requests exists on databases that applied the archived signup form;
-- nothing in this repo reads or writes it.
-- ---------------------------------------------------------------------------

revoke insert, update, delete on table public.dealerships from public, anon;
revoke insert, delete on table public.dealerships from authenticated;
grant select, update on table public.dealerships to authenticated;
grant select, insert, update, delete on table public.dealerships to service_role;

do $$
declare
  pol record;
begin
  for pol in
    select p.polname
    from pg_policy p
    where p.polrelid = 'public.user_dealerships'::regclass
      and p.polcmd in ('a', 'w', 'd')
  loop
    execute format('drop policy %I on public.user_dealerships', pol.polname);
  end loop;
end $$;

drop policy if exists "Users can insert their memberships" on public.user_dealerships;
drop policy if exists "Service role can insert memberships" on public.user_dealerships;

revoke insert, update, delete on table public.user_dealerships from public, anon, authenticated;
grant select on table public.user_dealerships to authenticated;
grant select, insert, update, delete on table public.user_dealerships to service_role;

revoke insert, delete on table public.profiles from public, anon, authenticated;
revoke update on table public.profiles from public, anon;
grant select, update on table public.profiles to authenticated;
grant select, insert, update, delete on table public.profiles to service_role;

revoke all on table public.dealer_close_fees from public, anon, authenticated;
grant select, insert, update, delete on table public.dealer_close_fees to service_role;

do $$
declare
  pol record;
begin
  if to_regclass('public.demo_requests') is null then
    return;
  end if;

  execute 'revoke insert, update, delete on table public.demo_requests from public, anon, authenticated';

  for pol in
    select p.polname
    from pg_policy p
    where p.polrelid = 'public.demo_requests'::regclass
      and p.polcmd in ('a', 'w', 'd')
  loop
    execute format('drop policy %I on public.demo_requests', pol.polname);
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- Medium. Append-only security audit log. service_role may read and insert.
-- ---------------------------------------------------------------------------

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

create index if not exists security_events_created_at_idx
  on public.security_events (created_at desc);

create index if not exists security_events_event_type_created_at_idx
  on public.security_events (event_type, created_at desc);

create index if not exists security_events_dealership_created_at_idx
  on public.security_events (dealership_id, created_at desc);

alter table public.security_events enable row level security;

revoke all on table public.security_events from public, anon, authenticated, service_role;
grant select, insert on table public.security_events to service_role;

drop policy if exists "Service role reads security events" on public.security_events;
create policy "Service role reads security events"
  on public.security_events
  for select
  to service_role
  using (true);

drop policy if exists "Service role inserts security events" on public.security_events;
create policy "Service role inserts security events"
  on public.security_events
  for insert
  to service_role
  with check (true);

create or replace function private.security_events_immutable()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  raise exception 'security_events is append-only'
    using errcode = '42501';
end;
$$;

revoke all on function private.security_events_immutable() from public, anon, authenticated;

drop trigger if exists security_events_immutable on public.security_events;
create trigger security_events_immutable
  before update or delete on public.security_events
  for each row
  execute function private.security_events_immutable();

drop trigger if exists security_events_no_truncate on public.security_events;
create trigger security_events_no_truncate
  before truncate on public.security_events
  for each statement
  execute function private.security_events_immutable();

comment on table public.security_events is
  'Append-only security audit log. service_role may select and insert. Update, delete, and truncate raise.';

-- ---------------------------------------------------------------------------
-- Low. Advisor: fixed search_path, and the inventory touch trigger is not an RPC.
-- ---------------------------------------------------------------------------

do $$
begin
  if to_regprocedure('private.alias_domains_valid(text[])') is not null then
    execute 'alter function private.alias_domains_valid(text[]) set search_path = pg_catalog, private, pg_temp';
  end if;

  if to_regprocedure('public.update_uvs_vehicles_updated_at()') is not null then
    revoke execute on function public.update_uvs_vehicles_updated_at()
      from public, anon, authenticated;
  end if;
end $$;
