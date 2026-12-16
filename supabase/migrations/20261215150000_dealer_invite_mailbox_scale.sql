-- Invite identity at scale. Idempotent. Do not apply this from app code.
--
-- auth.users.email is the mailbox. profiles.email is not.
-- The lookup is one indexed read of the plus-stripped address. It does not
-- page the auth admin user list and it does not count every auth user.
-- Accept claims the invite, inserts the membership, and re-checks the
-- revoke under one row lock, so a revoke cannot land between those writes.
-- A rejection stores that mailbox key and keeps it if the auth email changes.

create or replace function public.dealer_mailbox_key(p_email text)
returns text
language sql
immutable
strict
set search_path = ''
as $$
  select case
    when char_length(btrim(p_email)) > 320 then null
    when btrim(p_email) ~ '[[:space:]]' then null
    when position('@' in btrim(p_email)) <= 1 then null
    when position('@' in btrim(p_email))
      <> char_length(btrim(p_email)) - position('@' in reverse(btrim(p_email))) + 1
      then null
    when char_length(split_part(lower(btrim(p_email)), '@', 1)) > 64 then null
    when split_part(lower(btrim(p_email)), '@', 1) ~ '^\.|\.$|\.\.' then null
    when split_part(lower(btrim(p_email)), '@', 1) !~ '^[a-z0-9.!#$%&''*+/=?^_`{|}~-]+$' then null
    when split_part(split_part(lower(btrim(p_email)), '@', 1), '+', 1) = '' then null
    when split_part(lower(btrim(p_email)), '@', 2) = '' then null
    else split_part(split_part(lower(btrim(p_email)), '@', 1), '+', 1)
      || '@'
      || split_part(lower(btrim(p_email)), '@', 2)
  end
$$;

-- The lookup reads auth.users through this expression index. Creating it
-- is part of the migration transaction. If this role cannot create it, the
-- migration fails and the lookup is not left scanning auth.users.
-- A mirror table was not added: a trigger on auth.users needs the same
-- ownership as the index, and an unsynced copy would miss a sibling mailbox.
create index if not exists users_dealer_mailbox_key_idx
  on auth.users (public.dealer_mailbox_key(email));

do $idx$
begin
  if to_regclass('auth.users_dealer_mailbox_key_idx') is null then
    raise exception 'users_dealer_mailbox_key_idx is required'
      using errcode = 'P0001';
  end if;
end
$idx$;

create or replace function public.dealer_auth_users_for_mailbox(p_email text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $fn$
declare
  v_key text;
  v_users jsonb;
begin
  if to_regclass('auth.users_dealer_mailbox_key_idx') is null then
    raise exception 'users_dealer_mailbox_key_idx is required'
      using errcode = 'P0001';
  end if;
  v_key := public.dealer_mailbox_key(p_email);
  if v_key is null then
    return jsonb_build_object('users', '[]'::jsonb, 'truncated', false);
  end if;
  select coalesce(jsonb_agg(jsonb_build_object('id', matched.id, 'email', matched.email)), '[]'::jsonb)
    into v_users
  from (
    select u.id, u.email
    from auth.users as u
    where public.dealer_mailbox_key(u.email) = v_key
    limit 51
  ) as matched;
  if jsonb_array_length(v_users) > 50 then
    return jsonb_build_object('users', '[]'::jsonb, 'truncated', true);
  end if;
  return jsonb_build_object('users', v_users, 'truncated', false);
end;
$fn$;

create or replace function public.dealer_auth_emails_for_ids(p_ids uuid[])
returns jsonb
language plpgsql
security definer
set search_path = ''
as $fn$
declare
  v_count integer;
begin
  v_count := coalesce(array_length(p_ids, 1), 0);
  if v_count > 100 then
    raise exception 'dealer_auth_emails_capped' using errcode = 'P0001';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object('id', u.id, 'email', u.email))
    from auth.users as u
    where u.id = any (p_ids)
  ), '[]'::jsonb);
end;
$fn$;

create or replace function public.accept_dealer_invite(
  p_invite_id uuid,
  p_user_id uuid,
  p_email text,
  p_now timestamptz
) returns text
language plpgsql
security definer
set search_path = ''
as $fn$
declare
  v_row public.dealer_invites%rowtype;
  v_inserted uuid;
begin
  select *
    into v_row
    from public.dealer_invites
   where id = p_invite_id
   for update;

  if not found
     or v_row.revoked_at is not null
     or v_row.accepted_at is not null
     or v_row.expires_at <= p_now
     or v_row.dealership_id is null
     or lower(v_row.email) is distinct from lower(btrim(coalesce(p_email, '')))
  then
    return 'missing';
  end if;

  insert into public.user_dealerships (user_id, dealership_id, role)
  values (p_user_id, v_row.dealership_id, v_row.role)
  on conflict (user_id, dealership_id) do nothing
  returning user_id into v_inserted;

  update public.dealer_invites
     set accepted_at = p_now
   where id = p_invite_id
     and revoked_at is null
     and accepted_at is null;

  if found then
    return 'accepted';
  end if;

  if v_inserted is not null then
    delete from public.user_dealerships
     where user_id = p_user_id
       and dealership_id = v_row.dealership_id;
  end if;
  return 'missing';
end;
$fn$;

alter table public.dealer_verifications
  add column if not exists mailbox_key text;

create or replace function public.dealer_verifications_stamp_mailbox_key()
returns trigger
language plpgsql
security definer
set search_path = ''
as $fn$
declare
  v_email text;
begin
  if new.status = 'rejected' and new.mailbox_key is null then
    select u.email
      into v_email
      from auth.users as u
     where u.id = new.user_id;
    new.mailbox_key := public.dealer_mailbox_key(v_email);
  end if;
  return new;
end;
$fn$;

drop trigger if exists dealer_verifications_stamp_mailbox_key on public.dealer_verifications;
create trigger dealer_verifications_stamp_mailbox_key
  before insert or update on public.dealer_verifications
  for each row
  execute function public.dealer_verifications_stamp_mailbox_key();

update public.dealer_verifications as verification
   set mailbox_key = public.dealer_mailbox_key(account.email)
  from auth.users as account
 where verification.user_id = account.id
   and verification.status = 'rejected'
   and verification.mailbox_key is null
   and public.dealer_mailbox_key(account.email) is not null;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'dealer_verifications_mailbox_key_shape'
      and conrelid = 'public.dealer_verifications'::regclass
  ) then
    alter table public.dealer_verifications
      add constraint dealer_verifications_mailbox_key_shape
      check (
        mailbox_key is null
        or (
          char_length(mailbox_key) between 3 and 320
          and position('+' in split_part(mailbox_key, '@', 1)) = 0
          and mailbox_key = public.dealer_mailbox_key(mailbox_key)
        )
      );
  end if;
end $$;

create index if not exists dealer_verifications_rejected_mailbox_idx
  on public.dealer_verifications (mailbox_key)
  where status = 'rejected';

revoke all on function public.dealer_mailbox_key(text) from public, anon, authenticated;
revoke all on function public.dealer_auth_users_for_mailbox(text) from public, anon, authenticated;
revoke all on function public.dealer_auth_emails_for_ids(uuid[]) from public, anon, authenticated;
revoke all on function public.accept_dealer_invite(uuid, uuid, text, timestamptz) from public, anon, authenticated;
revoke all on function public.dealer_verifications_stamp_mailbox_key() from public, anon, authenticated;

grant execute on function public.dealer_mailbox_key(text) to service_role;
grant execute on function public.dealer_auth_users_for_mailbox(text) to service_role;
grant execute on function public.dealer_auth_emails_for_ids(uuid[]) to service_role;
grant execute on function public.accept_dealer_invite(uuid, uuid, text, timestamptz) to service_role;
grant execute on function public.dealer_verifications_stamp_mailbox_key() to service_role;
