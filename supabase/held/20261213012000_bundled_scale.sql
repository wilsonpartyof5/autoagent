-- HELD. Not a migration. Do not move this file into supabase/migrations.
-- The Supabase GitHub integration applies files in supabase/migrations on merge.
-- Do not apply this file until Drevvy Security records a PASS on its exact SHA-256.
-- This file does not connect to a database by itself.
--
-- Apply this file first, as one transaction. It contains no CREATE INDEX
-- CONCURRENTLY and no DROP INDEX CONCURRENTLY. Postgres rejects CONCURRENTLY
-- inside a transaction block. Those statements are only in
-- supabase/held/20261213012001_bundled_scale_concurrent_indexes.sql, which
-- must run after this file so the last_message_at index has its column.
--
-- touch_public_discover_rate_limit(text, timestamptz, integer) is unchanged.
-- The batched function is additive.

-- ---------------------------------------------------------------------------
-- Dealer inbox: denormalized latest message on the conversation row.
-- Source columns: shopper_dealer_messages.sent_at, shopper_dealer_messages.author
-- (check: drevvy, shopper, salesperson) from
-- supabase/migrations/20261028140000_shopper_dealer_messages.sql.
-- ---------------------------------------------------------------------------

alter table public.shopper_dealer_conversations
  add column if not exists last_message_at timestamptz,
  add column if not exists last_author text;

comment on column public.shopper_dealer_conversations.last_message_at is
  'sent_at of the latest shopper_dealer_messages row for this deal. Null when the thread has no message yet.';

comment on column public.shopper_dealer_conversations.last_author is
  'author of that latest message: drevvy, shopper, or salesperson. Null when last_message_at is null.';

update public.shopper_dealer_conversations as conversation
set
  last_message_at = latest.sent_at,
  last_author = latest.author
from (
  select distinct on (message.deal_id)
    message.deal_id,
    message.sent_at,
    message.author
  from public.shopper_dealer_messages as message
  order by message.deal_id, message.sent_at desc, message.id desc
) as latest
where conversation.deal_id = latest.deal_id
  and (
    conversation.last_message_at is distinct from latest.sent_at
    or conversation.last_author is distinct from latest.author
  );

alter table public.shopper_dealer_conversations
  drop constraint if exists shopper_dealer_conversations_last_author_check;

alter table public.shopper_dealer_conversations
  add constraint shopper_dealer_conversations_last_author_check
  check (last_author is null or last_author in ('drevvy', 'shopper', 'salesperson'));

create or replace function public.touch_shopper_dealer_conversation_last_message()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  update public.shopper_dealer_conversations as conversation
  set
    last_message_at = new.sent_at,
    last_author = new.author
  where conversation.deal_id = new.deal_id
    and (
      conversation.last_message_at is null
      or conversation.last_message_at <= new.sent_at
    );
  return new;
end;
$$;

comment on function public.touch_shopper_dealer_conversation_last_message() is
  'AFTER INSERT trigger on shopper_dealer_messages. Moves last_message_at forward only. Does not run as security definer.';

revoke all on function public.touch_shopper_dealer_conversation_last_message() from public;
revoke all on function public.touch_shopper_dealer_conversation_last_message() from anon, authenticated;
grant execute on function public.touch_shopper_dealer_conversation_last_message() to service_role;

drop trigger if exists shopper_dealer_messages_set_last_message on public.shopper_dealer_messages;
create trigger shopper_dealer_messages_set_last_message
  after insert on public.shopper_dealer_messages
  for each row
  execute function public.touch_shopper_dealer_conversation_last_message();

-- ---------------------------------------------------------------------------
-- Batched Discover / photo / shopper counter.
-- Same upsert as touch_public_discover_rate_limit, one round trip.
-- Arrays are parallel and ordered. On the first bucket whose new count is
-- over its limit, later buckets are not incremented. That matches
-- consumeUntilBlocked: a rejected IP window must not consume the global cap.
-- When every bucket is allowed, every count is returned.
-- blocked_bucket is null when nothing was denied, otherwise the first denied
-- bucket name (repeated on every returned row).
-- window_seconds is the window length. The stored window_start is the UTC
-- epoch aligned to that many seconds, the same boundary as
-- nowMs - (nowMs % windowMs) for whole-second windows.
-- ---------------------------------------------------------------------------

create or replace function public.touch_public_discover_rate_limits(
  p_buckets text[],
  p_window_seconds integer[],
  p_limits integer[]
)
returns table (
  bucket text,
  allowed boolean,
  hit_count integer,
  window_start timestamptz,
  blocked_bucket text
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_n integer;
  v_i integer;
  v_bucket text;
  v_window_seconds integer;
  v_limit integer;
  v_epoch bigint;
  v_window_start timestamptz;
  v_hit integer;
  v_allowed boolean;
  v_blocked text;
  v_out_buckets text[] := array[]::text[];
  v_out_allowed boolean[] := array[]::boolean[];
  v_out_hits integer[] := array[]::integer[];
  v_out_windows timestamptz[] := array[]::timestamptz[];
begin
  if p_buckets is null or p_window_seconds is null or p_limits is null then
    raise exception 'invalid rate limit batch';
  end if;

  v_n := pg_catalog.cardinality(p_buckets);
  if v_n is null
     or v_n < 1
     or v_n > 16
     or v_n <> pg_catalog.cardinality(p_window_seconds)
     or v_n <> pg_catalog.cardinality(p_limits) then
    raise exception 'invalid rate limit batch';
  end if;

  v_epoch := floor(pg_catalog.date_part('epoch', pg_catalog.now()))::bigint;
  v_blocked := null;

  for v_i in 1..v_n loop
    v_bucket := p_buckets[v_i];
    v_window_seconds := p_window_seconds[v_i];
    v_limit := p_limits[v_i];

    if v_bucket is null
       or pg_catalog.char_length(v_bucket) < 8
       or pg_catalog.char_length(v_bucket) > 180 then
      raise exception 'invalid rate limit bucket';
    end if;
    if v_limit is null or v_limit < 1 or v_limit > 100000 then
      raise exception 'invalid rate limit';
    end if;
    if v_window_seconds is null or v_window_seconds < 1 or v_window_seconds > 2678400 then
      raise exception 'invalid rate limit window';
    end if;

    v_window_start := pg_catalog.to_timestamp(
      (v_epoch - (v_epoch % v_window_seconds))::double precision
    );

    -- ON CONSTRAINT, not ON CONFLICT (bucket): the return column is also
    -- named bucket, and plpgsql treats that as a variable.
    insert into public.public_discover_rate_limits as rl (bucket, window_start, hit_count)
    values (v_bucket, v_window_start, 1)
    on conflict on constraint public_discover_rate_limits_pkey do update
    set
      hit_count = case
        when rl.window_start = excluded.window_start then rl.hit_count + 1
        else 1
      end,
      window_start = excluded.window_start,
      updated_at = pg_catalog.timezone('utc'::text, pg_catalog.now())
    returning rl.hit_count
    into v_hit;

    v_allowed := v_hit <= v_limit;
    if not v_allowed and v_blocked is null then
      v_blocked := v_bucket;
    end if;

    v_out_buckets := v_out_buckets || v_bucket;
    v_out_allowed := v_out_allowed || v_allowed;
    v_out_hits := v_out_hits || v_hit;
    v_out_windows := v_out_windows || v_window_start;

    exit when not v_allowed;
  end loop;

  for v_i in 1..pg_catalog.cardinality(v_out_buckets) loop
    bucket := v_out_buckets[v_i];
    allowed := v_out_allowed[v_i];
    hit_count := v_out_hits[v_i];
    window_start := v_out_windows[v_i];
    blocked_bucket := v_blocked;
    return next;
  end loop;

  return;
end;
$$;

comment on function public.touch_public_discover_rate_limits(text[], integer[], integer[]) is
  'Service-role batch counter for public_discover_rate_limits. Stops after the first denied bucket. Does not replace touch_public_discover_rate_limit(text, timestamptz, integer).';

revoke all on function public.touch_public_discover_rate_limits(text[], integer[], integer[]) from public;
revoke all on function public.touch_public_discover_rate_limits(text[], integer[], integer[]) from anon, authenticated;
grant execute on function public.touch_public_discover_rate_limits(text[], integer[], integer[]) to service_role;

-- ---------------------------------------------------------------------------
-- Daily prune. Archive cron shape is select cron.schedule(name, schedule, command)
-- in supabase/migrations_archive/20250301_create_analytics_refresh_worker.sql.
-- supabase/migrations has no cron.schedule call. Re-running unschedule-if-present
-- then schedule leaves one job. Current Supabase pg_cron also upserts on the
-- same job name. 17 8 * * * is 08:17 UTC every day.
-- ---------------------------------------------------------------------------

create extension if not exists pg_cron;

do $$
begin
  if to_regclass('cron.job') is null then
    raise exception 'pg_cron is not available (cron.job is missing)';
  end if;
  if exists (
    select 1
    from cron.job
    where jobname = 'prune-public-discover-rate-limits'
  ) then
    perform cron.unschedule('prune-public-discover-rate-limits');
  end if;
end
$$;

select cron.schedule(
  'prune-public-discover-rate-limits',
  '17 8 * * *',
  $$delete from public.public_discover_rate_limits where updated_at < now() - interval '2 days';$$
);

-- Read-only notice for the duplicate MarketCheck index. Does not drop it.
-- The drop is a CONCURRENTLY statement in the companion file.
do $$
begin
  if to_regclass('public.idx_dealerships_marketcheck_dealer_id') is not null
     and to_regclass('public.dealerships_marketcheck_dealer_id_unique') is null then
    raise warning 'idx_dealerships_marketcheck_dealer_id exists but dealerships_marketcheck_dealer_id_unique does not; do not run the concurrent drop';
  elsif to_regclass('public.idx_dealerships_marketcheck_dealer_id') is not null
     and to_regclass('public.dealerships_marketcheck_dealer_id_unique') is not null then
    raise notice 'dealerships_marketcheck_dealer_id_unique is present; idx_dealerships_marketcheck_dealer_id duplicates it';
  elsif to_regclass('public.dealerships_marketcheck_dealer_id_unique') is not null then
    raise notice 'dealerships_marketcheck_dealer_id_unique is present and the non-unique index is already absent; the concurrent drop is a no-op';
  else
    raise notice 'neither marketcheck dealer index is present; the concurrent drop is a no-op';
  end if;
end
$$;

-- ---------------------------------------------------------------------------
-- auth_rls_initplan. Policies created in supabase/migrations already call
-- (select auth.uid()) or (select private.<helper>()). This file does not
-- drop those. It replaces archived policies that are still the live
-- definition because no later migration dropped them, and it does not
-- recreate policies later migrations dropped (client insert on dealerships,
-- user_dealerships, profiles, and the old lead/delivery-log policies).
--
-- No TO clause is added. Predicates are unchanged apart from wrapping the
-- auth helper so the planner runs it once per statement. Wrapping does not
-- change which rows match.
--
-- Also wrapped, same lint, not auth.uid():
--   user_dealerships "Service role can insert memberships" uses auth.jwt()
--   uvs_vehicles "Service role can manage vehicles" uses auth.role()
--
-- Not rewritten: analytics_sessions, analytics_events, and
-- analytics_vehicle_snapshots policies in supabase/migrations_archive.
-- Those tables are not created by supabase/migrations. Creating the policies
-- here would fail on a database that only replayed supabase/migrations.
-- ---------------------------------------------------------------------------

drop policy if exists "Users can view their dealerships" on public.dealerships;
create policy "Users can view their dealerships"
  on public.dealerships
  for select
  using (
    exists (
      select 1
      from public.user_dealerships
      where user_dealerships.dealership_id = dealerships.id
        and user_dealerships.user_id = (select auth.uid())
    )
  );

drop policy if exists "Users can update their dealerships" on public.dealerships;
create policy "Users can update their dealerships"
  on public.dealerships
  for update
  using (
    exists (
      select 1
      from public.user_dealerships
      where user_dealerships.dealership_id = dealerships.id
        and user_dealerships.user_id = (select auth.uid())
        and user_dealerships.role = 'owner'
    )
  );

drop policy if exists "Users can view their memberships" on public.user_dealerships;
create policy "Users can view their memberships"
  on public.user_dealerships
  for select
  using ((select auth.uid()) = user_id);

drop policy if exists "Service role can insert memberships" on public.user_dealerships;
create policy "Service role can insert memberships"
  on public.user_dealerships
  for insert
  with check (((select auth.jwt()) ->> 'role') = 'service_role');

drop policy if exists "Users can view their preferences" on public.user_preferences;
create policy "Users can view their preferences"
  on public.user_preferences
  for select
  using ((select auth.uid()) = user_id);

drop policy if exists "Users can update their preferences" on public.user_preferences;
create policy "Users can update their preferences"
  on public.user_preferences
  for update
  using ((select auth.uid()) = user_id);

drop policy if exists "Users can insert their preferences" on public.user_preferences;
create policy "Users can insert their preferences"
  on public.user_preferences
  for insert
  with check ((select auth.uid()) = user_id);

drop policy if exists "Users can view own profile" on public.profiles;
create policy "Users can view own profile"
  on public.profiles
  for select
  using ((select auth.uid()) = id);

drop policy if exists "Users can view dealership inventory" on public.inventory_vehicles;
create policy "Users can view dealership inventory"
  on public.inventory_vehicles
  for select
  using (
    exists (
      select 1
      from public.user_dealerships
      where user_dealerships.dealership_id = inventory_vehicles.dealership_id
        and user_dealerships.user_id = (select auth.uid())
    )
  );

drop policy if exists "Users can insert dealership inventory" on public.inventory_vehicles;
create policy "Users can insert dealership inventory"
  on public.inventory_vehicles
  for insert
  with check (
    exists (
      select 1
      from public.user_dealerships
      where user_dealerships.dealership_id = inventory_vehicles.dealership_id
        and user_dealerships.user_id = (select auth.uid())
    )
  );

drop policy if exists "Users can update dealership inventory" on public.inventory_vehicles;
create policy "Users can update dealership inventory"
  on public.inventory_vehicles
  for update
  using (
    exists (
      select 1
      from public.user_dealerships
      where user_dealerships.dealership_id = inventory_vehicles.dealership_id
        and user_dealerships.user_id = (select auth.uid())
    )
  );

drop policy if exists "Users can delete dealership inventory" on public.inventory_vehicles;
create policy "Users can delete dealership inventory"
  on public.inventory_vehicles
  for delete
  using (
    exists (
      select 1
      from public.user_dealerships
      where user_dealerships.dealership_id = inventory_vehicles.dealership_id
        and user_dealerships.user_id = (select auth.uid())
    )
  );

drop policy if exists "Service role can manage vehicles" on public.uvs_vehicles;
create policy "Service role can manage vehicles"
  on public.uvs_vehicles
  for all
  using ((select auth.role()) = 'service_role');
