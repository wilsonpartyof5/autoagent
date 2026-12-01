-- HELD. NOT APPLIED.
-- Do not move this file into supabase/migrations. Files there can apply on
-- merge. This file does not. Do not run it until the owner replaces the
-- placeholders and approves the change.
--
-- No new schema. public.profiles.platform_role already allows
-- 'dealer_user' and 'platform_admin'. private.is_platform_admin() already
-- reads that column for auth.uid(). This file only grants the existing role
-- to a new demo admin auth user.
--
-- A user_dealerships row is not required. The dealer desk lets a platform
-- admin sign in and open Global messaging with zero rooftop memberships.
-- Per-dealer inbox, analytics, and billing stay closed until a membership exists.
--
-- Placeholders only. Do not commit a real email, user id, or password.

-- 1. Create the auth user first (see docs/runbooks/demo-admin-account.md).
--    Email confirmed. Password generated on the operator machine and never
--    committed. Copy the new auth user id into <ADMIN_USER_ID>.

-- 2. Grant platform_admin. Run in the SQL editor as the database owner
--    (postgres or supabase_admin). The client trigger
--    prevent_platform_role_client_change blocks this change from a user JWT.
--    Service role and the SQL editor are allowed.

insert into public.profiles (id, email, platform_role)
values ('<ADMIN_USER_ID>'::uuid, '<ADMIN_EMAIL>', 'platform_admin')
on conflict (id) do update
set
  platform_role = 'platform_admin',
  email = excluded.email,
  updated_at = timezone('utc'::text, now());

-- 3. Optional, and not required for Global messaging.
--    Uncomment only if this admin should also use one rooftop inbox.
-- insert into public.user_dealerships (user_id, dealership_id, role)
-- values ('<ADMIN_USER_ID>'::uuid, '<DEALERSHIP_ID>'::uuid, 'owner');

-- Read-only checks. Expect one profile row and zero memberships
-- unless the optional insert above was run.

select id, platform_role
from public.profiles
where id = '<ADMIN_USER_ID>'::uuid
  and lower(email) = lower('<ADMIN_EMAIL>');

select count(*) as rooftop_memberships
from public.user_dealerships
where user_id = '<ADMIN_USER_ID>'::uuid;

-- Rollback. Does not delete the auth user. Remove that user from the
-- Supabase Auth dashboard if the account itself should go away.

update public.profiles
set
  platform_role = 'dealer_user',
  updated_at = timezone('utc'::text, now())
where id = '<ADMIN_USER_ID>'::uuid
  and platform_role = 'platform_admin';

-- delete from public.user_dealerships
-- where user_id = '<ADMIN_USER_ID>'::uuid
--   and dealership_id = '<DEALERSHIP_ID>'::uuid;
