-- HELD. NOT APPLIED. Do not move into supabase/migrations.
-- DO NOT APPLY until Security and DW approve.
-- CI does not run this file. Applying it is a manual step after that review.
--
-- Adds shopper_deals.shopper_hidden_at. A timestamp means the shopper hid
-- the deal from GET /api/consumer/deals. Null means visible. The dealer desk
-- does not read this column. Deal status and stage stay as they are.
--
-- Read-only pre-check, idempotent add, then a verify.
-- Rollback is commented at the bottom and is not executed.

-- Pre-check (read-only).
do $$
declare
  col_type text;
begin
  if to_regclass('public.shopper_deals') is null then
    raise exception 'pre-check failed: public.shopper_deals is missing';
  end if;

  select data_type
    into col_type
  from information_schema.columns
  where table_schema = 'public'
    and table_name = 'shopper_deals'
    and column_name = 'shopper_hidden_at';

  if col_type is not null and col_type <> 'timestamp with time zone' then
    raise exception 'pre-check failed: shopper_hidden_at is %', col_type;
  end if;
end $$;

alter table public.shopper_deals
  add column if not exists shopper_hidden_at timestamptz;

comment on column public.shopper_deals.shopper_hidden_at is
  'Shopper hid this deal from their own list. Null means visible. The dealer desk ignores this column. Hiding does not change status.';

-- Verify.
do $$
declare
  col_type text;
begin
  select data_type
    into col_type
  from information_schema.columns
  where table_schema = 'public'
    and table_name = 'shopper_deals'
    and column_name = 'shopper_hidden_at';

  if col_type is distinct from 'timestamp with time zone' then
    raise exception 'verify failed: shopper_deals.shopper_hidden_at is %', coalesce(col_type, 'missing');
  end if;
end $$;

-- Rollback (do not run as part of this migration).
-- alter table public.shopper_deals drop column if exists shopper_hidden_at;
