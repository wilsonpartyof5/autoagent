-- Transactional. No CREATE INDEX CONCURRENTLY.
-- Apply this file as one transaction (apply_migration).
-- Timestamp indexes are only in
-- supabase/migrations/20261213045001_market_lookup_timestamp_indexes.sql.
-- That file is non-transactional. Run each of its statements on its own,
-- outside BEGIN / COMMIT (execute_sql). Postgres rejects CONCURRENTLY
-- inside a transaction block.
--
-- Live prod shapes this file was written against (read-only inspection,
-- not applied by this pull request):
--   public.claim_market_save_lookup(uuid, text, text) is SECURITY INVOKER,
--   search_path '', and treats a market_save use as open only when no
--   refund row uses refund:market_save:<listing id>:<that use id>.
--   This replacement keeps that open-use rule.
--   shopper_market_refund_slots has reserved_at, not created_at.
--   shopper_market_upstream_attempts has recorded_at, not created_at.
--   Those two columns are the row creation times the old global DELETE used.
--   public.drevvy_shopper_deal_vehicles is a view of shopper_deals
--   left join drevvy_vin_decodes. It has no storage of its own.
--   shopper_credits.balance is CHECK (balance >= 0). Debt from a refund
--   after spend is shopper_credits.clawback_shortfall, not a negative balance.
--   public.drevvy_revenuecat_events already exists. This file does not
--   recreate it. The webhook handler writes one row per authenticated
--   delivery, idempotent on rc_event_id.
--
-- Re-running this file replaces the functions and leaves one cron job
-- when pg_cron is installed. Prod already has cron.job.

alter table public.shopper_credits
  add column if not exists clawback_shortfall integer not null default 0;

comment on column public.shopper_credits.clawback_shortfall is
  'Keys from a reversed pack that balance could not cover because they were already spent. The next starter grant or pack grant pays this down before balance increases. Spend still requires balance >= 1.';

do $clawback_shortfall_check$
begin
  if not exists (
    select 1
    from pg_catalog.pg_constraint
    where conname = 'shopper_credits_clawback_shortfall_check'
      and conrelid = 'public.shopper_credits'::regclass
  ) then
    alter table public.shopper_credits
      add constraint shopper_credits_clawback_shortfall_check
      check (clawback_shortfall >= 0);
  end if;
end
$clawback_shortfall_check$;

alter table public.shopper_credit_events
  add column if not exists clawback_shortfall integer not null default 0;

comment on column public.shopper_credit_events.clawback_shortfall is
  'On a purchase refund, the part of the pack that balance could not cover. Zero on other events.';

-- ---------------------------------------------------------------------------
-- Fair Price claim. An open slot for this shopper and listing is in_flight.
-- Tap B must not look like a user rate limit, because that path refunds a
-- held key. Caller-scoped deletes use the existing (user_id, created_at)
-- index and the slot/attempt primary key. The global prune is the cron job
-- below, after the timestamp indexes in the companion file.
-- ---------------------------------------------------------------------------

create or replace function public.claim_market_save_lookup(
  p_user_id uuid,
  p_ip_hash text,
  p_listing_id text
)
returns table(
  action text,
  scope text,
  hold boolean
)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user_hits integer;
  v_ip_hits integer;
  v_refunds integer;
  v_slots integer;
  v_hold boolean;
  v_own_slot boolean;
begin
  if p_user_id is null
    or p_ip_hash is null
    or p_ip_hash !~ '^[0-9a-f]{64}$'
    or p_listing_id is null
    or p_listing_id !~ '^[A-Za-z0-9_-]{4,64}$'
  then
    return query select 'unavailable'::text, null::text, false;
    return;
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_user_id::text, 0::bigint));

  delete from public.shopper_market_lookup_hits as h
  where h.user_id = p_user_id
    and h.created_at < pg_catalog.now() - interval '10 minutes';
  delete from public.shopper_market_refund_slots as s
  where s.user_id = p_user_id
    and s.reserved_at < pg_catalog.now() - interval '10 minutes';
  delete from public.shopper_market_upstream_attempts as a
  where a.user_id = p_user_id
    and a.recorded_at < pg_catalog.now() - interval '2 minutes';

  select count(*)::integer
    into v_user_hits
  from public.shopper_market_lookup_hits as h
  where h.user_id = p_user_id
    and h.created_at > pg_catalog.now() - interval '10 minutes';
  if coalesce(v_user_hits, 0) >= 10 then
    return query select 'rate_limited'::text, 'user'::text, false;
    return;
  end if;

  select count(*)::integer
    into v_ip_hits
  from public.shopper_market_lookup_hits as h
  where h.ip_hash = p_ip_hash
    and h.created_at > pg_catalog.now() - interval '10 minutes';
  if coalesce(v_ip_hits, 0) >= 30 then
    return query select 'rate_limited'::text, 'ip'::text, false;
    return;
  end if;

  insert into public.shopper_market_lookup_hits (user_id, ip_hash)
  values (p_user_id, p_ip_hash);

  select exists (
    select 1
    from public.shopper_credit_events as e
    where e.user_id = p_user_id
      and e.listing_id = p_listing_id
      and e.event_type = 'use'
      and e.spend_kind = 'market_save'
      and not exists (
        select 1
        from public.shopper_credit_events as r
        where r.user_id = e.user_id
          and r.event_type = 'refund'
          and r.spend_kind = 'market_save'
          and r.idempotency_key = 'refund:market_save:' || e.listing_id || ':' || e.id::text
      )
  ) into v_hold;

  select exists (
    select 1
    from public.shopper_market_refund_slots as s
    where s.user_id = p_user_id
      and s.listing_id = p_listing_id
  ) into v_own_slot;

  if coalesce(v_own_slot, false) then
    return query select 'in_flight'::text, 'in_flight'::text, coalesce(v_hold, false);
    return;
  end if;

  if exists (
    select 1
    from public.market_intel_listing_misses as m
    where m.listing_id = p_listing_id
      and m.recorded_at > pg_catalog.now() - interval '24 hours'
  ) then
    return query select 'cached_miss'::text, null::text, coalesce(v_hold, false);
    return;
  end if;

  if exists (
    select 1
    from public.shopper_market_upstream_attempts as a
    where a.user_id = p_user_id
      and a.listing_id = p_listing_id
      and a.recorded_at > pg_catalog.now() - interval '2 minutes'
  ) then
    return query select 'rate_limited'::text, 'user'::text, coalesce(v_hold, false);
    return;
  end if;

  select count(*)::integer
    into v_refunds
  from public.shopper_credit_events as e
  where e.user_id = p_user_id
    and e.event_type = 'refund'
    and e.spend_kind = 'market_save'
    and e.created_at > pg_catalog.now() - interval '24 hours';

  select count(*)::integer
    into v_slots
  from public.shopper_market_refund_slots as s
  where s.user_id = p_user_id
    and s.listing_id <> p_listing_id;

  if coalesce(v_refunds, 0) + coalesce(v_slots, 0) >= 5 then
    return query select 'refund_cap'::text, null::text, coalesce(v_hold, false);
    return;
  end if;

  insert into public.shopper_market_refund_slots (user_id, listing_id, reserved_at)
  values (p_user_id, p_listing_id, pg_catalog.now());

  return query select 'proceed'::text, null::text, coalesce(v_hold, false);
end;
$$;

comment on function public.claim_market_save_lookup(uuid, text, text) is
  'Service-role market-save claim. Own open slot returns in_flight and does not refund. Deletes only this shopper''s expired rows. Global prune is prune-shopper-market-lookup-windows.';

revoke all on function public.claim_market_save_lookup(uuid, text, text) from public;
revoke all on function public.claim_market_save_lookup(uuid, text, text) from anon, authenticated;
grant execute on function public.claim_market_save_lookup(uuid, text, text) to service_role;

do $clickpipes_claim_market_save_lookup$
begin
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'drevvy_clickpipes') then
    revoke all on function public.claim_market_save_lookup(uuid, text, text) from drevvy_clickpipes;
  end if;
end
$clickpipes_claim_market_save_lookup$;

-- Hourly prune of expired lookup rows. 17 * * * * is minute 17 every hour.
-- Caller-scoped deletes above keep one shopper's cap correct between runs.
-- Re-running unschedules that name when cron.job exists, then schedules it
-- again. When pg_cron is absent the functions above still apply and this
-- block raises a notice instead of aborting.

do $schedule_market_lookup_prune$
begin
  if to_regclass('cron.job') is null then
    raise notice 'pg_cron is not available (cron.job is missing); prune-shopper-market-lookup-windows was not scheduled';
    return;
  end if;
  if exists (
    select 1
    from cron.job
    where jobname = 'prune-shopper-market-lookup-windows'
  ) then
    perform cron.unschedule('prune-shopper-market-lookup-windows');
  end if;
  perform cron.schedule(
    'prune-shopper-market-lookup-windows',
    '17 * * * *',
    $cmd$
      delete from public.shopper_market_lookup_hits
      where created_at < now() - interval '10 minutes';
      delete from public.shopper_market_refund_slots
      where reserved_at < now() - interval '10 minutes';
      delete from public.shopper_market_upstream_attempts
      where recorded_at < now() - interval '2 minutes';
    $cmd$
  );
end
$schedule_market_lookup_prune$;

-- ---------------------------------------------------------------------------
-- Account deletion. Same body as the live function, plus:
--   shopper_deals.consumer_user_id = null, which is the only shopper link
--   in the drevvy_shopper_deal_vehicles view
--   raw search text scrubbed and unlinked in drevvy_search_queries
-- shopper_credit_events is still not updated or deleted here.
-- ---------------------------------------------------------------------------

create or replace function public.delete_consumer_account(p_user_id uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_names text[];
  v_zips text[];
  v_deal_ids uuid[];
  v_identity_ids uuid[];
begin
  if p_user_id is null then
    raise exception 'deletion_schema_pending' using errcode = 'P0001';
  end if;

  if exists (
    select 1
    from public.user_dealerships as membership
    where membership.user_id = p_user_id
  ) then
    raise exception 'dealer_account' using errcode = 'P0001';
  end if;

  select coalesce(pg_catalog.array_agg(distinct pg_catalog.btrim(source.name)), '{}'::text[])
    into v_names
  from (
    select profile.first_name as name
    from public.consumer_profiles as profile
    where profile.user_id = p_user_id
    union all
    select conversation.shopper_first_name
    from public.shopper_dealer_conversations as conversation
    where conversation.consumer_user_id = p_user_id
    union all
    select identity.shopper_first_name
    from public.conversation_identities as identity
    where identity.shopper_id = p_user_id::text
  ) as source
  where source.name is not null
    and pg_catalog.char_length(pg_catalog.btrim(source.name)) >= 2;

  select coalesce(pg_catalog.array_agg(distinct profile.zip), '{}'::text[])
    into v_zips
  from public.consumer_profiles as profile
  where profile.user_id = p_user_id
    and profile.zip ~ '^[0-9]{5}$';

  select coalesce(pg_catalog.array_agg(distinct source.id), '{}'::uuid[])
    into v_deal_ids
  from (
    select deal.id
    from public.shopper_deals as deal
    where deal.consumer_user_id = p_user_id
    union
    select conversation.deal_id
    from public.shopper_dealer_conversations as conversation
    where conversation.consumer_user_id = p_user_id
  ) as source;

  select coalesce(pg_catalog.array_agg(identity.id), '{}'::uuid[])
    into v_identity_ids
  from public.conversation_identities as identity
  where identity.shopper_id = p_user_id::text;

  -- email_alias is a residual identifier: its local part is the first-name slug.
  update public.conversation_identities as identity
  set shopper_id = 'deleted',
      shopper_first_name = 'Deleted'
  where identity.shopper_id = p_user_id::text;

  update public.shopper_deals as deal
  set consumer_user_id = null
  where deal.consumer_user_id = p_user_id;

  -- drevvy_shopper_deal_vehicles is a view of shopper_deals left join
  -- drevvy_vin_decodes. The update above nulls the only shopper link that
  -- view exposes. The deal row stays for dealer history.

  update public.drevvy_search_queries as search_query
  set raw_text = null,
      session_id = null,
      consumer_user_id = null,
      parsed = coalesce(search_query.parsed, '{}'::jsonb)
        - 'raw_text' - 'raw' - 'query' - 'text' - 'q'
  where search_query.consumer_user_id = p_user_id;

  update public.shopper_dealer_conversations as conversation
  set consumer_user_id = null,
      shopper_first_name = null,
      opener = 'A shopper wants your best itemized out-the-door'
  where conversation.consumer_user_id = p_user_id;

  update public.shopper_outreach_messages as message
  set consumer_user_id = null,
      body = private.scrub_deleted_shopper_text(message.body, v_names, v_zips)
  where message.consumer_user_id = p_user_id;

  update public.shopper_offers as offer
  set consumer_user_id = null
  where offer.consumer_user_id = p_user_id;

  update public.shopper_deal_events as event
  set consumer_user_id = null,
      detail = private.scrub_deleted_shopper_text(event.detail, v_names, v_zips)
  where event.consumer_user_id = p_user_id;

  update public.shopper_deal_lifecycle as lifecycle
  set consumer_user_id = null
  where lifecycle.consumer_user_id = p_user_id;

  update public.shopper_dealer_messages as message
  set body = case
    when message.author = 'shopper' then 'Removed when this shopper deleted their account.'
    when message.kind = 'opener' then 'A shopper wants your best itemized out-the-door'
    else coalesce(
      nullif(pg_catalog.btrim(private.scrub_deleted_shopper_text(message.body, v_names, v_zips)), ''),
      'Removed when this shopper deleted their account.'
    )
  end
  where message.deal_id = any (v_deal_ids);

  update public.dealer_otd_warnings as warning
  set body = private.scrub_deleted_shopper_text(warning.body, v_names, v_zips),
      removal_notice = private.scrub_deleted_shopper_text(warning.removal_notice, v_names, v_zips)
  where warning.deal_id = any (v_deal_ids);

  update public.brain_vendor_events as event
  set transcript = private.scrub_deleted_shopper_text(event.transcript, v_names, v_zips),
      summary = private.scrub_deleted_shopper_text(event.summary, v_names, v_zips),
      body = private.scrub_deleted_shopper_text(event.body, v_names, v_zips),
      payload = private.scrub_deleted_shopper_json(event.payload, v_names, p_user_id::text, v_zips),
      structured = private.scrub_deleted_shopper_json(event.structured, v_names, p_user_id::text, v_zips)
  where event.deal_id = any (
    select pg_catalog.unnest(v_deal_ids)::text
  )
     or event.conversation_identity_id = any (v_identity_ids);

  with touched as (
    update public.app_events as event
    set payload = private.scrub_deleted_shopper_json(event.payload, v_names, p_user_id::text, v_zips)
    where event.payload @> pg_catalog.jsonb_build_object('consumer_user_id', p_user_id::text)
    returning event.flow_id
  )
  update public.app_sessions as session
  set search_location = null
  where session.id in (select touched.flow_id from touched);

  delete from public.saved_cars where user_id = p_user_id;
  delete from public.device_tokens where user_id = p_user_id;
  delete from public.shopper_market_unlocks where user_id = p_user_id;
  delete from public.shopper_market_lookup_hits where user_id = p_user_id;
  delete from public.shopper_market_refund_slots where user_id = p_user_id;
  delete from public.shopper_market_upstream_attempts where user_id = p_user_id;
  delete from public.off_network_otd_requests where consumer_user_id = p_user_id;
  delete from public.shopper_credits where user_id = p_user_id;
  delete from public.consumer_profile_status_events where user_id = p_user_id;
  delete from public.consumer_profiles where user_id = p_user_id;

  -- Do not UPDATE or DELETE public.shopper_credit_events.
  -- starter_grant and purchase:<transaction id> stay on this user_id so a
  -- failed auth.admin.deleteUser cannot grant starter keys or replay a pack.
end;
$$;

comment on function public.delete_consumer_account(uuid) is
  'Service-role shopper deletion. Nulls shopper_deals.consumer_user_id (the drevvy_shopper_deal_vehicles view link) and scrubs drevvy_search_queries.raw_text. Does not update shopper_credit_events.';

revoke all on function public.delete_consumer_account(uuid) from public;
revoke all on function public.delete_consumer_account(uuid) from anon, authenticated;
grant execute on function public.delete_consumer_account(uuid) to service_role;

do $clickpipes_delete_consumer_account$
begin
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'drevvy_clickpipes') then
    revoke all on function public.delete_consumer_account(uuid) from drevvy_clickpipes;
  end if;
end
$clickpipes_delete_consumer_account$;

-- ---------------------------------------------------------------------------
-- Pack grants pay clawback_shortfall before balance increases.
-- Spend functions are not replaced. consume_credit_atomic still requires
-- balance >= 1, and shopper_credits_balance_check still requires balance >= 0.
-- ---------------------------------------------------------------------------

create or replace function public.purchase_credits_atomic(
  p_user_id uuid,
  p_pack_size integer,
  p_pack_price_usd integer,
  p_idempotency_key text,
  p_reversal_key text,
  p_product_id text default null,
  p_aliases text[] default null
)
returns table(
  granted boolean,
  already_granted boolean,
  balance integer,
  lifetime_purchased integer,
  lifetime_used integer,
  lifetime_refunded integer,
  already_granted_elsewhere boolean
)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_balance integer;
  v_purchased integer;
  v_used integer;
  v_refunded integer;
  v_tx text;
  v_alias text;
  v_aliases text[];
  v_hit_tx text;
  v_hit_user uuid;
  v_hit_reversed timestamptz;
  v_shortfall integer;
  v_applied integer;
  v_net integer;
begin
  if p_pack_size is null or p_pack_size <= 0 then
    raise exception 'pack size must be positive';
  end if;
  if p_pack_price_usd is null or p_pack_price_usd <= 0 then
    raise exception 'pack price must be positive';
  end if;

  v_tx := pg_catalog.substr(p_idempotency_key, pg_catalog.length('purchase:') + 1);
  if p_idempotency_key not like 'purchase:%' or pg_catalog.length(v_tx) = 0 then
    raise exception 'purchase idempotency key is required';
  end if;

  v_aliases := array[v_tx];
  if p_aliases is not null then
    foreach v_alias in array p_aliases loop
      if v_alias is not null
         and pg_catalog.btrim(v_alias) <> ''
         and not (pg_catalog.btrim(v_alias) = any (v_aliases)) then
        v_aliases := pg_catalog.array_append(v_aliases, pg_catalog.btrim(v_alias));
      end if;
    end loop;
  end if;

  insert into public.shopper_credits (user_id)
  values (p_user_id)
  on conflict (user_id) do nothing;

  select c.balance, c.lifetime_purchased, c.lifetime_used, c.lifetime_refunded, c.clawback_shortfall
    into v_balance, v_purchased, v_used, v_refunded, v_shortfall
  from public.shopper_credits c
  where c.user_id = p_user_id
  for update;

  if exists (
    select 1 from public.shopper_credit_events e
    where e.user_id = p_user_id and e.idempotency_key = p_idempotency_key
  ) then
    return query select false, true, v_balance, v_purchased, v_used, v_refunded, false;
    return;
  end if;

  if exists (
    select 1 from public.shopper_credit_events e
    where e.user_id = p_user_id and e.idempotency_key = p_reversal_key
  ) then
    return query select false, false, v_balance, v_purchased, v_used, v_refunded, false;
    return;
  end if;

  select s.transaction_id, s.user_id, s.reversed_at
    into v_hit_tx, v_hit_user, v_hit_reversed
  from public.store_transaction_aliases a
  join public.store_transactions s on s.transaction_id = a.transaction_id
  where a.alias = any (v_aliases)
  order by s.reversed_at nulls last
  limit 1
  for update of s;

  if found then
    if v_hit_reversed is not null then
      return query select false, false, v_balance, v_purchased, v_used, v_refunded, false;
      return;
    end if;
    if v_hit_user is null or v_hit_user <> p_user_id then
      return query select false, false, v_balance, v_purchased, v_used, v_refunded, true;
      return;
    end if;
    return query select false, true, v_balance, v_purchased, v_used, v_refunded, false;
    return;
  end if;

  begin
    insert into public.store_transactions (
      transaction_id, user_id, product_id, pack_size, pack_price_cents, aliases
    )
    values (
      v_tx,
      p_user_id,
      nullif(pg_catalog.btrim(p_product_id), ''),
      p_pack_size,
      p_pack_price_usd,
      v_aliases
    );

    insert into public.store_transaction_aliases (alias, transaction_id)
    select alias_id, v_tx
    from pg_catalog.unnest(v_aliases) as alias_id;

    insert into public.shopper_credit_events (
      user_id, event_type, amount, pack_size, pack_price_usd, pack_price_cents, idempotency_key
    )
    values (
      p_user_id, 'purchase', p_pack_size, p_pack_size, null, p_pack_price_usd, p_idempotency_key
    );
  exception when unique_violation then
    select s.transaction_id, s.user_id, s.reversed_at
      into v_hit_tx, v_hit_user, v_hit_reversed
    from public.store_transaction_aliases a
    join public.store_transactions s on s.transaction_id = a.transaction_id
    where a.alias = any (v_aliases)
    order by s.reversed_at nulls last
    limit 1;
    if found and v_hit_reversed is null and v_hit_user is null then
      return query select false, false, v_balance, v_purchased, v_used, v_refunded, true;
      return;
    end if;
    if v_hit_user is not null and v_hit_reversed is null and v_hit_user = p_user_id then
      return query select false, true, v_balance, v_purchased, v_used, v_refunded, false;
      return;
    end if;
    if v_hit_user is not null and v_hit_reversed is null and v_hit_user <> p_user_id then
      return query select false, false, v_balance, v_purchased, v_used, v_refunded, true;
      return;
    end if;
    if exists (
      select 1 from public.shopper_credit_events e
      where e.user_id = p_user_id and e.idempotency_key = p_idempotency_key
    ) then
      return query select false, true, v_balance, v_purchased, v_used, v_refunded, false;
      return;
    end if;
    return query select false, false, v_balance, v_purchased, v_used, v_refunded, false;
    return;
  end;

  v_applied := least(coalesce(v_shortfall, 0), p_pack_size);
  v_net := p_pack_size - v_applied;

  update public.shopper_credits
  set balance = shopper_credits.balance + v_net,
      clawback_shortfall = shopper_credits.clawback_shortfall - v_applied,
      lifetime_purchased = shopper_credits.lifetime_purchased + p_pack_size,
      updated_at = pg_catalog.now()
  where user_id = p_user_id
  returning shopper_credits.balance, shopper_credits.lifetime_purchased,
            shopper_credits.lifetime_used, shopper_credits.lifetime_refunded
  into v_balance, v_purchased, v_used, v_refunded;

  return query select true, false, v_balance, v_purchased, v_used, v_refunded, false;
end;
$$;

revoke all on function public.purchase_credits_atomic(uuid, integer, integer, text, text, text, text[]) from public;
revoke all on function public.purchase_credits_atomic(uuid, integer, integer, text, text, text, text[]) from anon, authenticated;
grant execute on function public.purchase_credits_atomic(uuid, integer, integer, text, text, text, text[]) to service_role;

do $clickpipes_purchase_credits_atomic$
begin
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'drevvy_clickpipes') then
    revoke all on function public.purchase_credits_atomic(uuid, integer, integer, text, text, text, text[]) from drevvy_clickpipes;
  end if;
end
$clickpipes_purchase_credits_atomic$;

create or replace function public.grant_starter_keys_atomic(p_user_id uuid)
returns table(
  granted boolean,
  already_granted boolean,
  balance integer,
  lifetime_purchased integer,
  lifetime_used integer,
  lifetime_refunded integer
)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_amount integer := 3;
  v_key text := 'starter_grant';
  v_balance integer;
  v_purchased integer;
  v_used integer;
  v_refunded integer;
  v_shortfall integer;
  v_applied integer;
  v_net integer;
begin
  if p_user_id is null then
    raise exception 'user id is required';
  end if;

  insert into public.shopper_credits (user_id)
  values (p_user_id)
  on conflict (user_id) do nothing;

  select c.balance, c.lifetime_purchased, c.lifetime_used, c.lifetime_refunded, c.clawback_shortfall
    into v_balance, v_purchased, v_used, v_refunded, v_shortfall
  from public.shopper_credits c
  where c.user_id = p_user_id
  for update;

  if exists (
    select 1 from public.shopper_credit_events e
    where e.user_id = p_user_id and e.idempotency_key = v_key
  ) then
    return query select false, true, v_balance, v_purchased, v_used, v_refunded;
    return;
  end if;

  begin
    insert into public.shopper_credit_events (
      user_id, event_type, amount, idempotency_key
    )
    values (p_user_id, 'starter_grant', v_amount, v_key);
  exception when unique_violation then
    return query select false, true, v_balance, v_purchased, v_used, v_refunded;
    return;
  end;

  v_applied := least(coalesce(v_shortfall, 0), v_amount);
  v_net := v_amount - v_applied;

  update public.shopper_credits
  set balance = shopper_credits.balance + v_net,
      clawback_shortfall = shopper_credits.clawback_shortfall - v_applied,
      updated_at = pg_catalog.now()
  where user_id = p_user_id
  returning shopper_credits.balance, shopper_credits.lifetime_purchased,
            shopper_credits.lifetime_used, shopper_credits.lifetime_refunded
  into v_balance, v_purchased, v_used, v_refunded;

  return query select true, false, v_balance, v_purchased, v_used, v_refunded;
end;
$$;

revoke all on function public.grant_starter_keys_atomic(uuid) from public;
revoke all on function public.grant_starter_keys_atomic(uuid) from anon, authenticated;
grant execute on function public.grant_starter_keys_atomic(uuid) to service_role;

do $clickpipes_grant_starter_keys_atomic$
begin
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'drevvy_clickpipes') then
    revoke all on function public.grant_starter_keys_atomic(uuid) from drevvy_clickpipes;
  end if;
end
$clickpipes_grant_starter_keys_atomic$;

-- A store refund with no purchase event does not insert a refund ledger row.
-- reversed = false and already_reversed = false is the not_found no-op.
-- A later call is the same no-op. The store row is still marked reversed so
-- purchase_credits_atomic will not grant that transaction afterward.
-- When a grant exists and the pack was already spent, balance stays >= 0 and
-- the uncovered keys are added to clawback_shortfall and to the refund row.

create or replace function public.reverse_purchase_atomic(
  p_user_id uuid,
  p_amount integer,
  p_purchase_key text,
  p_reversal_key text
)
returns table(
  reversed boolean,
  already_reversed boolean,
  balance integer,
  lifetime_purchased integer,
  lifetime_used integer,
  lifetime_refunded integer
)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_balance integer;
  v_purchased integer;
  v_used integer;
  v_refunded integer;
  v_purchased_before boolean;
  v_event_tx text;
  v_tx text;
  v_target uuid;
  v_amount integer;
  v_purchase_key text;
  v_reversal_key text;
  v_debit integer;
  v_shortfall integer;
begin
  if p_amount is null or p_amount <= 0 then
    raise exception 'reversal amount must be positive';
  end if;

  v_event_tx := pg_catalog.substr(p_purchase_key, pg_catalog.length('purchase:') + 1);
  v_target := p_user_id;
  v_amount := p_amount;
  v_tx := v_event_tx;
  v_purchase_key := p_purchase_key;
  v_reversal_key := p_reversal_key;

  if p_purchase_key like 'purchase:%' and pg_catalog.length(v_event_tx) > 0 then
    select s.transaction_id, s.user_id, s.pack_size
      into v_tx, v_target, v_amount
    from public.store_transaction_aliases a
    join public.store_transactions s on s.transaction_id = a.transaction_id
    where a.alias = v_event_tx
    for update of s;
    if not found then
      select s.transaction_id, s.user_id, s.pack_size
        into v_tx, v_target, v_amount
      from public.store_transactions s
      where s.transaction_id = v_event_tx
      for update;
    end if;
    if found then
      v_purchase_key := 'purchase:' || v_tx;
      v_reversal_key := 'purchase_reversal:' || v_tx;
    else
      v_target := p_user_id;
      v_amount := p_amount;
      v_tx := v_event_tx;
      v_purchase_key := p_purchase_key;
      v_reversal_key := p_reversal_key;
    end if;
  end if;

  if v_target is null then
    return query select false, false, 0, 0, 0, 0;
    return;
  end if;

  insert into public.shopper_credits (user_id)
  values (v_target)
  on conflict (user_id) do nothing;

  select c.balance, c.lifetime_purchased, c.lifetime_used, c.lifetime_refunded
    into v_balance, v_purchased, v_used, v_refunded
  from public.shopper_credits c
  where c.user_id = v_target
  for update;

  if exists (
    select 1 from public.shopper_credit_events e
    where e.user_id = v_target and e.idempotency_key = v_reversal_key
  ) then
    return query select false, true, v_balance, v_purchased, v_used, v_refunded;
    return;
  end if;

  v_purchased_before := exists (
    select 1 from public.shopper_credit_events e
    where e.user_id = v_target
      and e.idempotency_key = v_purchase_key
      and e.event_type = 'purchase'
  );

  if not v_purchased_before then
    if v_purchase_key like 'purchase:%' and pg_catalog.length(v_tx) > 0 then
      insert into public.store_transactions (
        transaction_id, user_id, product_id, pack_size, aliases, reversed_at
      )
      values (v_tx, v_target, null, v_amount, array[v_tx], pg_catalog.now())
      on conflict (transaction_id) do update
        set reversed_at = coalesce(public.store_transactions.reversed_at, excluded.reversed_at);

      insert into public.store_transaction_aliases (alias, transaction_id)
      values (v_tx, v_tx)
      on conflict (alias) do nothing;

      if v_event_tx <> v_tx then
        insert into public.store_transaction_aliases (alias, transaction_id)
        values (v_event_tx, v_tx)
        on conflict (alias) do nothing;
      end if;
    end if;
    return query select false, false, v_balance, v_purchased, v_used, v_refunded;
    return;
  end if;

  v_debit := least(coalesce(v_balance, 0), v_amount);
  v_shortfall := v_amount - v_debit;

  begin
    insert into public.shopper_credit_events (
      user_id, event_type, amount, pack_size, idempotency_key, clawback_shortfall
    )
    values (v_target, 'refund', v_amount, v_amount, v_reversal_key, v_shortfall);
  exception when unique_violation then
    return query select false, true, v_balance, v_purchased, v_used, v_refunded;
    return;
  end;

  if v_purchase_key like 'purchase:%' and pg_catalog.length(v_tx) > 0 then
    insert into public.store_transactions (
      transaction_id, user_id, product_id, pack_size, aliases, reversed_at
    )
    values (v_tx, v_target, null, v_amount, array[v_tx], pg_catalog.now())
    on conflict (transaction_id) do update
      set reversed_at = coalesce(public.store_transactions.reversed_at, excluded.reversed_at);

    insert into public.store_transaction_aliases (alias, transaction_id)
    values (v_tx, v_tx)
    on conflict (alias) do nothing;

    if v_event_tx <> v_tx then
      insert into public.store_transaction_aliases (alias, transaction_id)
      values (v_event_tx, v_tx)
      on conflict (alias) do nothing;
    end if;
  end if;

  update public.shopper_credits
  set balance = shopper_credits.balance - v_debit,
      clawback_shortfall = shopper_credits.clawback_shortfall + v_shortfall,
      lifetime_refunded = shopper_credits.lifetime_refunded + v_amount,
      updated_at = pg_catalog.now()
  where user_id = v_target
  returning shopper_credits.balance, shopper_credits.lifetime_purchased,
            shopper_credits.lifetime_used, shopper_credits.lifetime_refunded
  into v_balance, v_purchased, v_used, v_refunded;

  return query select true, false, v_balance, v_purchased, v_used, v_refunded;
end;
$$;

comment on function public.reverse_purchase_atomic(uuid, integer, text, text) is
  'Service-role pack reversal. No purchase event: reversed false, already_reversed false, and no refund ledger row. Spent keys that balance cannot cover increase clawback_shortfall.';

revoke all on function public.reverse_purchase_atomic(uuid, integer, text, text) from public;
revoke all on function public.reverse_purchase_atomic(uuid, integer, text, text) from anon, authenticated;
grant execute on function public.reverse_purchase_atomic(uuid, integer, text, text) to service_role;

do $clickpipes_reverse_purchase_atomic$
begin
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'drevvy_clickpipes') then
    revoke all on function public.reverse_purchase_atomic(uuid, integer, text, text) from drevvy_clickpipes;
  end if;
end
$clickpipes_reverse_purchase_atomic$;
