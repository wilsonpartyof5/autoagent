-- Dealer verification for shopper messaging.
-- Idempotent. Do not apply this from app code.
--
-- Existing user_dealerships members are grandfathered as verified.
-- A signup whose email domain matches a dealership website, a live alias,
-- or the QA rooftop is verified by the app. Everyone else is pending.
-- Approve requires video_call_done, unless the admin writes an override note.
-- The desk reads and writes these tables with the service role only.

create table if not exists public.dealer_verifications (
  user_id uuid primary key references auth.users(id) on delete cascade,
  status text not null,
  method text not null,
  email_domain text,
  matched_dealership_id uuid,
  video_call_done boolean not null default false,
  video_call_done_at timestamptz,
  video_call_marked_by uuid,
  approved_by uuid,
  approved_at timestamptz,
  approval_note text,
  rejected_by uuid,
  rejected_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint dealer_verifications_status_check
    check (status in ('pending', 'verified', 'rejected')),
  constraint dealer_verifications_method_check
    check (method in ('domain_match', 'alias_match', 'qa', 'grandfathered', 'unmatched')),
  constraint dealer_verifications_domain_len
    check (email_domain is null or char_length(email_domain) <= 253),
  constraint dealer_verifications_note_len
    check (approval_note is null or char_length(approval_note) <= 500),
  constraint dealer_verifications_verified_gate
    check (
      status <> 'verified'
      or method in ('domain_match', 'alias_match', 'qa', 'grandfathered')
      or video_call_done
      or (approval_note is not null and char_length(btrim(approval_note)) >= 3)
    )
);

do $$
begin
  if to_regclass('public.dealerships') is not null
    and not exists (
      select 1
      from pg_constraint
      where conname = 'dealer_verifications_matched_dealership_id_fkey'
        and conrelid = 'public.dealer_verifications'::regclass
    )
  then
    alter table public.dealer_verifications
      add constraint dealer_verifications_matched_dealership_id_fkey
      foreign key (matched_dealership_id) references public.dealerships(id);
  end if;
end $$;

create index if not exists dealer_verifications_pending_keyset_idx
  on public.dealer_verifications (created_at, user_id)
  where status = 'pending';

create table if not exists public.dealer_verification_events (
  id uuid primary key default gen_random_uuid(),
  subject_user_id uuid not null,
  action text not null,
  actor_user_id uuid,
  note text,
  created_at timestamptz not null default now(),
  constraint dealer_verification_events_action_check
    check (action in ('video_call_done', 'approved', 'approved_override', 'rejected')),
  constraint dealer_verification_events_note_len
    check (note is null or char_length(note) <= 500)
);

create index if not exists dealer_verification_events_subject_idx
  on public.dealer_verification_events (subject_user_id, created_at desc);

alter table public.dealer_verifications enable row level security;
alter table public.dealer_verifications force row level security;
alter table public.dealer_verification_events enable row level security;
alter table public.dealer_verification_events force row level security;

revoke all on table public.dealer_verifications from public, anon, authenticated;
revoke all on table public.dealer_verification_events from public, anon, authenticated;
grant select, insert, update, delete on table public.dealer_verifications to service_role;
grant select, insert on table public.dealer_verification_events to service_role;

do $$
begin
  if to_regclass('public.user_dealerships') is null then
    return;
  end if;
  insert into public.dealer_verifications (user_id, status, method)
  select distinct membership.user_id, 'verified', 'grandfathered'
  from public.user_dealerships as membership
  where exists (
    select 1
    from auth.users as account
    where account.id = membership.user_id
  )
  on conflict (user_id) do nothing;
end $$;
