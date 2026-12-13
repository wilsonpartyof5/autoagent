-- non-transactional: run each statement outside a transaction
-- supabase: disable-transaction
--
-- Postgres rejects CREATE INDEX CONCURRENTLY inside a transaction block.
-- Apply each statement on its own. Do not wrap the file.
-- A failed concurrent build can leave an INVALID index. Drop that index
-- before retrying. IF NOT EXISTS does not replace an invalid index.
--
-- Dealer thread indexes use rooftop_id and deal_id. They do not repeat
-- shopper_dealer_conversations_rooftop_idx or shopper_dealer_messages_deal_sent_idx.

create index concurrently if not exists shopper_dealer_conversations_rep_created_idx
  on public.shopper_dealer_conversations (rooftop_id, assigned_rep_id, created_at desc);

create index concurrently if not exists shopper_dealer_conversations_unanswered_idx
  on public.shopper_dealer_conversations (rooftop_id, created_at asc)
  where first_reply_at is null;

create index concurrently if not exists dealer_invites_pending_idx
  on public.dealer_invites (dealership_id, expires_at)
  where accepted_at is null and revoked_at is null;

create index concurrently if not exists dealer_alias_domains_lower_domain_idx
  on public.dealer_alias_domains (lower(domain));

create index concurrently if not exists shopper_dealer_conversations_created_at_idx
  on public.shopper_dealer_conversations (created_at);

create index concurrently if not exists shopper_deals_created_at_idx
  on public.shopper_deals (created_at);

create index concurrently if not exists shopper_credit_events_created_at_idx
  on public.shopper_credit_events (created_at);

create index concurrently if not exists dealer_close_fees_created_at_idx
  on public.dealer_close_fees (created_at);

create index concurrently if not exists shopper_market_unlocks_unlocked_at_idx
  on public.shopper_market_unlocks (unlocked_at);

create index concurrently if not exists store_transactions_granted_at_idx
  on public.store_transactions (granted_at);

create index concurrently if not exists store_transactions_reversed_at_idx
  on public.store_transactions (reversed_at)
  where reversed_at is not null;

create index concurrently if not exists drevvy_search_queries_created_at_idx
  on public.drevvy_search_queries (created_at);

create index concurrently if not exists drevvy_fair_use_daily_day_idx
  on public.drevvy_fair_use_daily (day);

create index concurrently if not exists app_events_occurred_at_idx
  on public.app_events (occurred_at);

create index concurrently if not exists brain_runs_started_at_idx
  on public.brain_runs (started_at);

create index concurrently if not exists shopper_dealer_messages_shopper_sent_idx
  on public.shopper_dealer_messages (sent_at)
  where author = 'shopper';

create index concurrently if not exists consumer_profiles_created_at_idx
  on public.consumer_profiles (created_at);
