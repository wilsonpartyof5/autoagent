-- Same-domain coworkers ask to join a rooftop that is already claimed.
-- Idempotent. Do not apply this from app code.
-- The desk reads and writes this table with the service role only.
-- Invites themselves stay on public.dealer_invites. This index serves
-- the in-app list after the invitee signs in with a code.

create table if not exists public.dealer_join_requests (
  id uuid primary key default gen_random_uuid(),
  dealership_id uuid not null,
  user_id uuid not null,
  email_domain text not null,
  status text not null default 'pending',
  decided_by uuid,
  decided_at timestamptz,
  created_at timestamptz not null default now(),
  constraint dealer_join_requests_status_check
    check (status in ('pending', 'approved', 'denied')),
  constraint dealer_join_requests_domain_len
    check (char_length(email_domain) between 3 and 253)
);

create unique index if not exists dealer_join_requests_one_pending_idx
  on public.dealer_join_requests (dealership_id, user_id)
  where status = 'pending';

create index if not exists dealer_join_requests_pending_keyset_idx
  on public.dealer_join_requests (dealership_id, created_at, id)
  where status = 'pending';

create index if not exists dealer_invites_open_email_idx
  on public.dealer_invites (lower(email))
  where accepted_at is null and revoked_at is null;

alter table public.dealer_join_requests enable row level security;
alter table public.dealer_join_requests force row level security;

revoke all on table public.dealer_join_requests from public, anon, authenticated;
grant select, insert, update on table public.dealer_join_requests to service_role;
