-- HELD. Not a migration. Do not move this file into supabase/migrations.
-- Do not apply this file until Drevvy Security records a PASS on its exact SHA-256.
--
-- NON-TRANSACTIONAL. Every statement below uses CONCURRENTLY.
-- Postgres forbids CREATE INDEX CONCURRENTLY and DROP INDEX CONCURRENTLY
-- inside a transaction block, including a DO block and an explicit BEGIN.
-- Run this file with autocommit, after
-- supabase/held/20261213012000_bundled_scale.sql (the rooftop index needs
-- last_message_at). Do not pass psql --single-transaction. In the Supabase
-- SQL editor, run each statement by itself with the wrapping transaction off.
-- A failed CONCURRENTLY build can leave an INVALID index of the same name.
-- Drop that invalid index, then run the statement again. IF NOT EXISTS does
-- not replace an invalid index.
--
-- Before the DROP statement, confirm the unique index is present and unique.
-- idx_dealerships_marketcheck_dealer_id is the non-unique btree from
-- supabase/migrations_archive/20250223_create_dealerships.sql.
-- dealerships_marketcheck_dealer_id_unique is the UNIQUE (marketcheck_dealer_id)
-- constraint from supabase/migrations_archive/20250301_create_analytics_tables.sql
-- and the same guard in 20250302_add_leads_uvs_fks.sql. That constraint's index
-- covers the same column, so the non-unique index duplicates it.
-- Neither index is recreated by supabase/migrations (preexisting_schema only
-- creates the table). If the unique index is absent, skip the DROP.
--
--   select c.relname as index_name, i.indisunique, pg_get_indexdef(i.indexrelid) as index_def
--   from pg_class c
--   join pg_index i on i.indexrelid = c.oid
--   join pg_class t on t.oid = i.indrelid
--   join pg_namespace n on n.oid = t.relnamespace
--   where n.nspname = 'public'
--     and t.relname = 'dealerships'
--     and c.relname in (
--       'idx_dealerships_marketcheck_dealer_id',
--       'dealerships_marketcheck_dealer_id_unique'
--     );

-- NON-TRANSACTIONAL STATEMENT 1 of 4. Run outside a transaction.
CREATE INDEX CONCURRENTLY IF NOT EXISTS shopper_dealer_conversations_consumer_idx ON public.shopper_dealer_conversations (consumer_user_id);

-- NON-TRANSACTIONAL STATEMENT 2 of 4. Run outside a transaction.
CREATE INDEX CONCURRENTLY IF NOT EXISTS public_discover_rate_limits_updated_at_idx ON public.public_discover_rate_limits (updated_at);

-- NON-TRANSACTIONAL STATEMENT 3 of 4. Run outside a transaction.
-- Requires last_message_at from 20261213012000_bundled_scale.sql.
CREATE INDEX CONCURRENTLY IF NOT EXISTS shopper_dealer_conversations_rooftop_last_message_idx ON public.shopper_dealer_conversations (rooftop_id, last_message_at DESC NULLS LAST);

-- NON-TRANSACTIONAL STATEMENT 4 of 4. Run outside a transaction.
-- Skip this statement unless dealerships_marketcheck_dealer_id_unique is present and unique.
DROP INDEX CONCURRENTLY IF EXISTS public.idx_dealerships_marketcheck_dealer_id;
