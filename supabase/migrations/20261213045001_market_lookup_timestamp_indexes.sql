-- non-transactional: run each statement outside a transaction
--
-- Postgres rejects CREATE INDEX CONCURRENTLY inside a transaction block.
-- apply_migration wraps a file in one transaction. Do not apply this file
-- that way. Run each statement below by itself with execute_sql, outside
-- BEGIN / COMMIT, after 20261213045000_fair_price_credit_deletion_fixes.sql.
--
-- A failed concurrent build can leave an INVALID index. Drop that index
-- before retrying. IF NOT EXISTS does not replace an invalid index.
--
-- shopper_market_lookup_hits.created_at is the row creation time.
-- shopper_market_refund_slots has no created_at column. reserved_at is the
-- creation time the claim and the prune job filter on.
-- shopper_market_upstream_attempts has no created_at column. recorded_at is
-- that creation time. These indexes serve the hourly global prune. The
-- per-tap function only deletes the caller's own expired rows.

create index concurrently if not exists shopper_market_lookup_hits_created_at
  on public.shopper_market_lookup_hits (created_at);

create index concurrently if not exists shopper_market_refund_slots_reserved_at
  on public.shopper_market_refund_slots (reserved_at);

create index concurrently if not exists shopper_market_upstream_attempts_recorded_at
  on public.shopper_market_upstream_attempts (recorded_at);
