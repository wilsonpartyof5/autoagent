-- HELD. NOT APPLIED. Do not move into supabase/migrations.
-- DO NOT APPLY until Security and DW approve.
-- CI does not run this file. Applying it is a manual step after that review.
--
-- Widens shopper_dealer_conversations_match_method_check so match_method
-- may be qa_allowlist, beside marketcheck_dealer_id, listing_url, and
-- dealer_domain. The original inline check is named
-- shopper_dealer_conversations_match_method_check by Postgres.
--
-- Read-only pre-check, then an idempotent drop and re-add inside one
-- transaction, then a verify. Rollback is commented at the bottom and is
-- not executed. The drop and the new check commit together, so a failure
-- cannot leave match_method unconstrained.

-- Pre-check (read-only).
do $$
declare
  constraint_def text;
  bad_count bigint;
begin
  if to_regclass('public.shopper_dealer_conversations') is null then
    raise exception 'pre-check failed: public.shopper_dealer_conversations is missing';
  end if;

  select pg_get_constraintdef(oid)
    into constraint_def
  from pg_constraint
  where conname = 'shopper_dealer_conversations_match_method_check'
    and conrelid = 'public.shopper_dealer_conversations'::regclass;

  if constraint_def is null then
    raise exception 'pre-check failed: shopper_dealer_conversations_match_method_check is missing';
  end if;

  select count(*)
    into bad_count
  from public.shopper_dealer_conversations
  where match_method not in (
    'marketcheck_dealer_id',
    'listing_url',
    'dealer_domain',
    'qa_allowlist'
  );

  if bad_count > 0 then
    raise exception 'pre-check failed: % row(s) use a match_method outside the known set', bad_count;
  end if;
end $$;

begin;

alter table public.shopper_dealer_conversations
  drop constraint if exists shopper_dealer_conversations_match_method_check;

alter table public.shopper_dealer_conversations
  add constraint shopper_dealer_conversations_match_method_check
  check (match_method in (
    'marketcheck_dealer_id',
    'listing_url',
    'dealer_domain',
    'qa_allowlist'
  ));

-- Verify inside the same transaction. A failure rolls back the drop.
do $$
declare
  constraint_def text;
begin
  select pg_get_constraintdef(oid)
    into constraint_def
  from pg_constraint
  where conname = 'shopper_dealer_conversations_match_method_check'
    and conrelid = 'public.shopper_dealer_conversations'::regclass;

  if constraint_def is null
     or position('qa_allowlist' in constraint_def) = 0
     or position('marketcheck_dealer_id' in constraint_def) = 0
     or position('listing_url' in constraint_def) = 0
     or position('dealer_domain' in constraint_def) = 0 then
    raise exception 'verify failed: match_method check is %', coalesce(constraint_def, 'missing');
  end if;
end $$;

commit;

-- Rollback (do not run as part of this migration).
-- Fails while any row still uses qa_allowlist.
-- alter table public.shopper_dealer_conversations
--   drop constraint if exists shopper_dealer_conversations_match_method_check;
-- alter table public.shopper_dealer_conversations
--   add constraint shopper_dealer_conversations_match_method_check
--   check (match_method in ('marketcheck_dealer_id', 'listing_url', 'dealer_domain'));
