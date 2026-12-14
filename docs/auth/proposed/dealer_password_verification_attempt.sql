-- PROPOSED, NOT APPLIED. Requires Supabase Team plan + DW approval.
--
-- Dealer password lockout for the Auth password_verification_attempt hook.
--
-- Do not apply this until DW approves it. Creating the function does not
-- turn the hook on. After approval, point the dashboard hook at
-- pg-functions://postgres/private/hook_password_verification_attempt.
-- That hook is available on Team and Enterprise only. Leave
-- DREVVY_DEALER_PASSWORD_SIGN_IN unset until the hook is live.

create schema if not exists private;

create table if not exists private.dealer_password_failures (
  user_id uuid not null,
  failed_at timestamptz not null default pg_catalog.now()
);

create index if not exists dealer_password_failures_user_failed_at
  on private.dealer_password_failures (user_id, failed_at desc);

alter table private.dealer_password_failures enable row level security;

revoke all on table private.dealer_password_failures from public, anon, authenticated;

create or replace function private.hook_password_verification_attempt(event jsonb)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  attempt_user uuid;
  password_valid boolean;
  recent_failures integer;
begin
  begin
    attempt_user := (event->>'user_id')::uuid;
    password_valid := coalesce((event->>'valid')::boolean, false);
  exception
    when others then
      return jsonb_build_object(
        'decision', 'reject',
        'message', 'Too many attempts. Try again later.',
        'should_logout_user', false
      );
  end;

  if attempt_user is null then
    return jsonb_build_object(
      'decision', 'reject',
      'message', 'Too many attempts. Try again later.',
      'should_logout_user', false
    );
  end if;

  perform pg_advisory_xact_lock(hashtext(attempt_user::text));

  delete from private.dealer_password_failures
  where user_id = attempt_user
    and failed_at <= now() - interval '15 minutes';

  select count(*)
    into recent_failures
  from private.dealer_password_failures
  where user_id = attempt_user;

  if recent_failures >= 10 then
    return jsonb_build_object(
      'decision', 'reject',
      'message', 'Too many attempts. Try again later.',
      'should_logout_user', false
    );
  end if;

  if password_valid then
    delete from private.dealer_password_failures
    where user_id = attempt_user;
    return jsonb_build_object('decision', 'continue');
  end if;

  insert into private.dealer_password_failures (user_id, failed_at)
  values (attempt_user, now());

  if recent_failures + 1 >= 10 then
    return jsonb_build_object(
      'decision', 'reject',
      'message', 'Too many attempts. Try again later.',
      'should_logout_user', false
    );
  end if;

  return jsonb_build_object('decision', 'continue');
end;
$$;

revoke all on function private.hook_password_verification_attempt(jsonb) from public, anon, authenticated;

-- Hosted Auth creates supabase_auth_admin. A local replay without that role
-- still installs the function and the revokes; the grant runs when the role exists.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'supabase_auth_admin') then
    grant usage on schema private to supabase_auth_admin;
    grant execute on function private.hook_password_verification_attempt(jsonb) to supabase_auth_admin;
  end if;
end $$;
