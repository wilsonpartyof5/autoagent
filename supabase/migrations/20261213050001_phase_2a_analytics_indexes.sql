-- non-transactional
-- supabase: disable-transaction
-- Phase 2A analytics indexes. One CREATE INDEX CONCURRENTLY per statement.
-- Do not wrap this file in a transaction. Do not mix these statements into
-- 20261213050000_phase_2a_multi_tenant_alpha_admin.sql.

create index concurrently if not exists shopper_dealer_conversations_dealership_created_idx
  on public.shopper_dealer_conversations (dealership_id, created_at desc);

create index concurrently if not exists shopper_dealer_conversations_dealership_rep_created_idx
  on public.shopper_dealer_conversations (dealership_id, assigned_rep_id, created_at desc);

create index concurrently if not exists shopper_dealer_conversations_unanswered_idx
  on public.shopper_dealer_conversations (dealership_id, created_at asc)
  where first_reply_at is null;

create index concurrently if not exists shopper_dealer_messages_conversation_sent_idx
  on public.shopper_dealer_messages (conversation_id, sent_at desc);

create index concurrently if not exists dealer_invites_pending_idx
  on public.dealer_invites (dealership_id, expires_at)
  where accepted_at is null and revoked_at is null;

create index concurrently if not exists dealer_alias_domains_lower_domain_idx
  on public.dealer_alias_domains (lower(domain));
