-- HELD. NOT APPLIED.
-- Do not move this file into supabase/migrations. Files there can apply on
-- merge. This file does not. Do not run it until the owner replaces the
-- placeholders and approves the change.
--
-- No new schema. public.profiles.platform_role already allows
-- 'dealer_user' and 'platform_admin'. private.is_platform_admin() already
-- reads that column for auth.uid().
--
-- This file updates platform_role only. It does not insert a profile, does
-- not write email, and does not roll the role back. Rollback lives only in
-- supabase/held/demo_admin_account_rollback.sql.
--
-- Signup. The historical trigger on_auth_user_created runs
-- public.handle_new_user() after insert on auth.users. The applied function
-- in supabase/migrations/20261001172059_consumer_profiles.sql inserts
-- public.profiles (id, email) unless raw_app_meta_data.provider = 'apple'.
-- platform_role stays the column default, dealer_user. Dashboard Add user
-- and the Auth admin API create an email user, so that profile row should
-- already exist. supabase/migrations/20261017123700_google_shoppers.sql also
-- skips provider google; its header says NOT APPLIED. Confirm the live
-- function body before relying on a Google skip.
--
-- If the capture SELECT below returns any count other than 1, stop. Do not
-- add an insert to this file. The runbook describes the separate statement
-- for a missing profile. Never change email to make the WHERE match.
--
-- Placeholders only. Do not commit a real email, user id, or password.
-- A user_dealerships row is not required for Global messaging.

-- Step A. Run this SELECT by itself first. Expect exactly one row.
-- Copy prior_role into <PRIOR_ROLE> in the rollback file before step B.

select p.id, p.platform_role as prior_role
from public.profiles p
where p.id = '<ADMIN_USER_ID>'::uuid
  and lower(p.email) = lower('<ADMIN_EMAIL>')
  and exists (
    select 1
    from auth.users u
    where u.id = p.id
      and lower(u.email) = lower('<ADMIN_EMAIL>')
  );

-- Step B. Run only after step A returned exactly one row.
-- Expect UPDATE 1. This statement does not set email.

update public.profiles p
set
  platform_role = 'platform_admin',
  updated_at = timezone('utc', now())
where p.id = '<ADMIN_USER_ID>'::uuid
  and lower(p.email) = lower('<ADMIN_EMAIL>')
  and exists (
    select 1
    from auth.users u
    where u.id = p.id
      and lower(u.email) = lower('<ADMIN_EMAIL>')
  );

-- Optional, and not required for Global messaging.
-- Uncomment only if this admin should also use one rooftop inbox.
-- insert into public.user_dealerships (user_id, dealership_id, role)
-- values ('<ADMIN_USER_ID>'::uuid, '<DEALERSHIP_ID>'::uuid, 'owner');

-- Read-only checks. Expect exactly one profile row with platform_admin,
-- and rooftop_memberships = 0 unless the optional insert above was run.

select p.id, p.platform_role
from public.profiles p
where p.id = '<ADMIN_USER_ID>'::uuid
  and lower(p.email) = lower('<ADMIN_EMAIL>')
  and exists (
    select 1
    from auth.users u
    where u.id = p.id
      and lower(u.email) = lower('<ADMIN_EMAIL>')
  );

select count(*) as rooftop_memberships
from public.user_dealerships
where user_id = '<ADMIN_USER_ID>'::uuid;
