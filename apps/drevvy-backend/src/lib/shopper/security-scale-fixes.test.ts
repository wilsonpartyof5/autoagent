import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { PGlite } from '@electric-sql/pglite';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '../../../../../');
const FIXES = readFileSync(
  join(ROOT, 'supabase/migrations/20261213045000_fair_price_credit_deletion_fixes.sql'),
  'utf8',
);
const INDEXES = readFileSync(
  join(ROOT, 'supabase/migrations/20261213045001_market_lookup_timestamp_indexes.sql'),
  'utf8',
);
const GUARD = readFileSync(
  join(ROOT, 'supabase/migrations/20261120201000_market_save_lookup_guards.sql'),
  'utf8',
);

const USER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const IP = 'ab'.repeat(32);

async function boot(): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(`
    create schema if not exists auth;
    create schema if not exists private;
    create table auth.users (id uuid primary key);
    create or replace function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;

    create role anon nologin;
    create role authenticated nologin;
    create role service_role nologin;

    create or replace function private.scrub_deleted_shopper_text(body text, names text[], zips text[])
    returns text language sql immutable as $$ select body $$;
    create or replace function private.scrub_deleted_shopper_json(payload jsonb, names text[], user_text text, zips text[])
    returns jsonb language sql immutable as $$ select payload $$;

    create table public.shopper_credits (
      user_id uuid primary key references auth.users(id) on delete cascade,
      balance integer not null default 0 check (balance >= 0),
      lifetime_purchased integer not null default 0,
      lifetime_used integer not null default 0,
      lifetime_refunded integer not null default 0,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    );

    create table public.shopper_credit_events (
      id uuid primary key default gen_random_uuid(),
      user_id uuid,
      event_type text not null check (event_type in ('purchase', 'use', 'refund', 'starter_grant')),
      amount integer not null check (amount > 0),
      pack_size integer,
      pack_price_usd integer,
      pack_price_cents integer,
      idempotency_key text not null,
      listing_id text,
      spend_kind text,
      key_kind text,
      created_at timestamptz not null default now(),
      unique (user_id, idempotency_key)
    );

    create table public.store_transactions (
      transaction_id text primary key,
      user_id uuid references auth.users(id) on delete set null,
      product_id text,
      pack_size integer not null check (pack_size > 0),
      pack_price_cents integer,
      aliases text[] not null default '{}',
      granted_at timestamptz not null default now(),
      reversed_at timestamptz
    );

    create table public.store_transaction_aliases (
      alias text primary key,
      transaction_id text not null references public.store_transactions(transaction_id)
    );

    create table public.user_dealerships (user_id uuid);
    create table public.consumer_profiles (
      user_id uuid primary key,
      first_name text,
      zip text
    );
    create table public.shopper_deals (
      id uuid primary key default gen_random_uuid(),
      consumer_user_id uuid,
      listing_id text,
      vin text
    );
    create view public.drevvy_shopper_deal_vehicles as
      select id as deal_id, consumer_user_id, listing_id, vin
      from public.shopper_deals;
    create table public.shopper_dealer_conversations (
      deal_id uuid,
      consumer_user_id uuid,
      shopper_first_name text,
      opener text
    );
    create table public.conversation_identities (
      id uuid primary key default gen_random_uuid(),
      shopper_id text,
      shopper_first_name text
    );
    create table public.shopper_outreach_messages (consumer_user_id uuid, body text);
    create table public.shopper_offers (consumer_user_id uuid);
    create table public.shopper_deal_events (consumer_user_id uuid, detail text);
    create table public.shopper_deal_lifecycle (consumer_user_id uuid);
    create table public.shopper_dealer_messages (
      deal_id uuid,
      author text,
      kind text,
      body text
    );
    create table public.dealer_otd_warnings (
      deal_id uuid,
      body text,
      removal_notice text
    );
    create table public.brain_vendor_events (
      deal_id text,
      conversation_identity_id uuid,
      transcript text,
      summary text,
      body text,
      payload jsonb,
      structured jsonb
    );
    create table public.app_events (payload jsonb, flow_id uuid);
    create table public.app_sessions (id uuid primary key, search_location text);
    create table public.saved_cars (user_id uuid);
    create table public.device_tokens (user_id uuid);
    create table public.shopper_market_unlocks (user_id uuid);
    create table public.off_network_otd_requests (consumer_user_id uuid);
    create table public.consumer_profile_status_events (user_id uuid);
    create table public.drevvy_search_queries (
      id uuid primary key default gen_random_uuid(),
      consumer_user_id uuid,
      session_id text,
      mode text not null default 'search',
      raw_text text,
      parsed jsonb not null default '{}'::jsonb,
      result_count integer not null default 0,
      created_at timestamptz not null default now()
    );
  `);
  await db.exec(GUARD);
  await db.exec(FIXES);
  return db;
}

async function user(db: PGlite, id: string): Promise<void> {
  await db.query('insert into auth.users (id) values ($1) on conflict (id) do nothing', [id]);
}

test('the fair-price migration files keep concurrent indexes out of the transactional file', () => {
  assert.equal(FIXES.includes('create index concurrently'), false);
  assert.match(INDEXES, /-- non-transactional: run each statement outside a transaction/);
  assert.match(INDEXES, /create index concurrently if not exists shopper_market_lookup_hits_created_at/);
  assert.match(INDEXES, /shopper_market_refund_slots \(reserved_at\)/);
  assert.match(INDEXES, /shopper_market_upstream_attempts \(recorded_at\)/);
  assert.match(FIXES, /security definer/);
  assert.match(FIXES, /set search_path = public, pg_temp/);
  assert.match(FIXES, /revoke all on function public\.claim_market_save_lookup\(uuid, text, text\) from public/);
  assert.match(FIXES, /grant execute on function public\.claim_market_save_lookup\(uuid, text, text\) to service_role/);
  assert.match(FIXES, /prune-shopper-market-lookup-windows/);
  assert.equal(/update\s+public\.shopper_credit_events/i.test(
    FIXES.slice(FIXES.indexOf('function public.delete_consumer_account')),
  ), false);
});

test('an open slot is in_flight and does not delete another shopper\'s rows', async () => {
  const db = await boot();
  try {
    await user(db, USER);
    await user(db, OTHER);
    await db.query(
      `insert into public.shopper_market_refund_slots (user_id, listing_id, reserved_at)
       values ($1, 'mc-live-1', now())`,
      [USER],
    );
    await db.query(
      `insert into public.shopper_market_lookup_hits (user_id, ip_hash, created_at)
       values ($1, $2, now() - interval '1 hour'), ($3, $2, now() - interval '1 hour')`,
      [USER, IP, OTHER],
    );
    await db.query(
      `insert into public.shopper_credit_events
         (user_id, event_type, amount, listing_id, spend_kind, key_kind, idempotency_key)
       values ($1, 'use', 1, 'mc-live-1', 'market_save', 'market_intel', 'use:market_save:mc-live-1')`,
      [USER],
    );

    const claim = await db.query<{ action: string; scope: string | null; hold: boolean }>(
      'select * from public.claim_market_save_lookup($1, $2, $3)',
      [USER, IP, 'mc-live-1'],
    );
    assert.equal(claim.rows[0]?.action, 'in_flight');
    assert.equal(claim.rows[0]?.scope, 'in_flight');
    assert.equal(claim.rows[0]?.hold, true);

    const hits = await db.query<{ user_id: string; stale: boolean }>(
      `select user_id::text as user_id,
              created_at < now() - interval '10 minutes' as stale
         from public.shopper_market_lookup_hits
        order by user_id`,
    );
    assert.deepEqual(hits.rows, [
      { user_id: USER, stale: false },
      { user_id: OTHER, stale: true },
    ]);
    const slots = await db.query<{ count: string }>(
      `select count(*)::text as count from public.shopper_market_refund_slots
       where user_id = $1 and listing_id = 'mc-live-1'`,
      [USER],
    );
    assert.equal(slots.rows[0]?.count, '1');

    const privileges = await db.query<{ anon_claim: boolean; service_claim: boolean; prosecdef: boolean; proconfig: string[] | null }>(`
      select
        has_function_privilege('anon', 'public.claim_market_save_lookup(uuid, text, text)', 'execute') as anon_claim,
        has_function_privilege('service_role', 'public.claim_market_save_lookup(uuid, text, text)', 'execute') as service_claim,
        p.prosecdef,
        p.proconfig
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname = 'claim_market_save_lookup'
    `);
    assert.equal(privileges.rows[0]?.anon_claim, false);
    assert.equal(privileges.rows[0]?.service_claim, true);
    assert.equal(privileges.rows[0]?.prosecdef, true);
    assert.ok((privileges.rows[0]?.proconfig ?? []).some((item) => item.replace(/[\s"']/g, '') === 'search_path=public,pg_temp'));
  } finally {
    await db.close();
  }
});

test('a never-granted reversal writes no refund row and a spent pack becomes clawback', async () => {
  const db = await boot();
  try {
    await user(db, USER);

    const missing = await db.query<{ reversed: boolean; already_reversed: boolean; balance: number }>(
      'select * from public.reverse_purchase_atomic($1, $2, $3, $4)',
      [USER, 5, 'purchase:never_tx', 'purchase_reversal:never_tx'],
    );
    assert.equal(missing.rows[0]?.reversed, false);
    assert.equal(missing.rows[0]?.already_reversed, false);
    assert.equal(missing.rows[0]?.balance, 0);
    const again = await db.query<{ reversed: boolean; already_reversed: boolean }>(
      'select * from public.reverse_purchase_atomic($1, $2, $3, $4)',
      [USER, 5, 'purchase:never_tx', 'purchase_reversal:never_tx'],
    );
    assert.equal(again.rows[0]?.reversed, false);
    assert.equal(again.rows[0]?.already_reversed, false);
    const bogus = await db.query<{ count: string }>(
      `select count(*)::text as count from public.shopper_credit_events where event_type = 'refund'`,
    );
    assert.equal(bogus.rows[0]?.count, '0');
    const tombstone = await db.query<{ reversed_at: string | null }>(
      `select reversed_at::text as reversed_at from public.store_transactions where transaction_id = 'never_tx'`,
    );
    assert.equal(tombstone.rows.length, 1);
    assert.ok(tombstone.rows[0]?.reversed_at);

    const blocked = await db.query<{ granted: boolean; already_granted: boolean; balance: number }>(
      'select * from public.purchase_credits_atomic($1, $2, $3, $4, $5, $6, $7)',
      [USER, 5, 1999, 'purchase:never_tx', 'purchase_reversal:never_tx', 'drevvy_keys_5', ['never_tx']],
    );
    assert.equal(blocked.rows[0]?.granted, false);
    assert.equal(blocked.rows[0]?.already_granted, false);
    assert.equal(blocked.rows[0]?.balance, 0);

    const granted = await db.query<{ granted: boolean; balance: number }>(
      'select * from public.purchase_credits_atomic($1, $2, $3, $4, $5, $6, $7)',
      [USER, 5, 1999, 'purchase:spent_tx', 'purchase_reversal:spent_tx', 'drevvy_keys_5', ['spent_tx']],
    );
    assert.equal(granted.rows[0]?.granted, true);
    assert.equal(granted.rows[0]?.balance, 5);
    await db.query(
      `update public.shopper_credits
         set balance = 0, lifetime_used = 5
       where user_id = $1`,
      [USER],
    );

    const reversed = await db.query<{ reversed: boolean; already_reversed: boolean; balance: number; lifetime_refunded: number }>(
      'select * from public.reverse_purchase_atomic($1, $2, $3, $4)',
      [USER, 5, 'purchase:spent_tx', 'purchase_reversal:spent_tx'],
    );
    assert.equal(reversed.rows[0]?.reversed, true);
    assert.equal(reversed.rows[0]?.already_reversed, false);
    assert.equal(reversed.rows[0]?.balance, 0);
    assert.equal(reversed.rows[0]?.lifetime_refunded, 5);
    const debt = await db.query<{ clawback_shortfall: number; event_shortfall: number }>(`
      select c.clawback_shortfall,
             e.clawback_shortfall as event_shortfall
      from public.shopper_credits c
      join public.shopper_credit_events e
        on e.user_id = c.user_id and e.event_type = 'refund'
      where c.user_id = $1
    `, [USER]);
    assert.equal(debt.rows[0]?.clawback_shortfall, 5);
    assert.equal(debt.rows[0]?.event_shortfall, 5);

    const replay = await db.query<{ reversed: boolean; already_reversed: boolean }>(
      'select * from public.reverse_purchase_atomic($1, $2, $3, $4)',
      [USER, 5, 'purchase:spent_tx', 'purchase_reversal:spent_tx'],
    );
    assert.equal(replay.rows[0]?.already_reversed, true);
    assert.equal(replay.rows[0]?.reversed, false);
    const refunds = await db.query<{ count: string }>(
      `select count(*)::text as count from public.shopper_credit_events where event_type = 'refund'`,
    );
    assert.equal(refunds.rows[0]?.count, '1');
    const stillDebt = await db.query<{ clawback_shortfall: number }>(
      'select clawback_shortfall from public.shopper_credits where user_id = $1',
      [USER],
    );
    assert.equal(stillDebt.rows[0]?.clawback_shortfall, 5);

    const spent = await db.query<{ count: string }>(
      `update public.shopper_credits
         set balance = balance - 1
       where user_id = $1 and balance >= 1
       returning 1`,
      [USER],
    );
    assert.equal(spent.rows.length, 0);

    const starter = await db.query<{ granted: boolean; balance: number }>(
      'select * from public.grant_starter_keys_atomic($1)',
      [USER],
    );
    assert.equal(starter.rows[0]?.granted, true);
    assert.equal(starter.rows[0]?.balance, 0);
    const afterStarter = await db.query<{ clawback_shortfall: number }>(
      'select clawback_shortfall from public.shopper_credits where user_id = $1',
      [USER],
    );
    assert.equal(afterStarter.rows[0]?.clawback_shortfall, 2);

    const repaid = await db.query<{ granted: boolean; balance: number }>(
      'select * from public.purchase_credits_atomic($1, $2, $3, $4, $5, $6, $7)',
      [USER, 5, 1999, 'purchase:repay_tx', 'purchase_reversal:repay_tx', 'drevvy_keys_5', ['repay_tx']],
    );
    assert.equal(repaid.rows[0]?.granted, true);
    assert.equal(repaid.rows[0]?.balance, 3);
    const cleared = await db.query<{ clawback_shortfall: number; balance: number }>(
      'select clawback_shortfall, balance from public.shopper_credits where user_id = $1',
      [USER],
    );
    assert.equal(cleared.rows[0]?.clawback_shortfall, 0);
    assert.equal(cleared.rows[0]?.balance, 3);
  } finally {
    await db.close();
  }
});

test('delete_consumer_account scrubs search text and drops the deal-vehicle shopper link', async () => {
  const db = await boot();
  try {
    await user(db, USER);
    await db.query(
      `insert into public.consumer_profiles (user_id, first_name, zip) values ($1, 'Maya', '28202')`,
      [USER],
    );
    await db.query(
      `insert into public.shopper_credits (user_id, balance) values ($1, 1)`,
      [USER],
    );
    await db.query(
      `insert into public.shopper_credit_events (user_id, event_type, amount, idempotency_key)
       values ($1, 'purchase', 1, 'purchase:keep_me')`,
      [USER],
    );
    const deal = await db.query<{ id: string }>(
      `insert into public.shopper_deals (consumer_user_id, listing_id, vin)
       values ($1, 'mc-deal-1', '1GNSKCKD5RR123456')
       returning id::text as id`,
      [USER],
    );
    await db.query(
      `insert into public.drevvy_search_queries
         (consumer_user_id, session_id, raw_text, parsed)
       values ($1, 'sess-1', 'white tahoe near my house', '{"raw_text":"white tahoe near my house","make":"Chevrolet"}'::jsonb)`,
      [USER],
    );

    await db.query('select public.delete_consumer_account($1)', [USER]);

    const view = await db.query<{ consumer_user_id: string | null; vin: string | null }>(
      'select consumer_user_id::text as consumer_user_id, vin from public.drevvy_shopper_deal_vehicles where deal_id = $1',
      [deal.rows[0]?.id],
    );
    assert.equal(view.rows.length, 1);
    assert.equal(view.rows[0]?.consumer_user_id, null);
    assert.equal(view.rows[0]?.vin, '1GNSKCKD5RR123456');

    const search = await db.query<{ raw_text: string | null; consumer_user_id: string | null; session_id: string | null; parsed: { make?: string; raw_text?: string } }>(
      'select raw_text, consumer_user_id::text as consumer_user_id, session_id, parsed from public.drevvy_search_queries',
    );
    assert.equal(search.rows.length, 1);
    assert.equal(search.rows[0]?.raw_text, null);
    assert.equal(search.rows[0]?.consumer_user_id, null);
    assert.equal(search.rows[0]?.session_id, null);
    assert.equal(search.rows[0]?.parsed.raw_text, undefined);
    assert.equal(search.rows[0]?.parsed.make, 'Chevrolet');

    const kept = await db.query<{ count: string }>(
      `select count(*)::text as count from public.shopper_credit_events
       where user_id = $1 and idempotency_key = 'purchase:keep_me'`,
      [USER],
    );
    assert.equal(kept.rows[0]?.count, '1');
  } finally {
    await db.close();
  }
});
