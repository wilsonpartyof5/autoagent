# Demo admin account

**HELD. NOT APPLIED.** Nothing in this runbook has been run against a hosted database. Do not apply `supabase/held/demo_admin_account.sql` until the owner replaces the placeholders and approves the change. Do not move that file into `supabase/migrations`.

This account is a new sign-in, separate from the shopper account. It holds `profiles.platform_role = 'platform_admin'` and is the login for the dealer dashboard Global messaging tab. It does not need a `user_dealerships` row.

No schema migration is included. `public.profiles.platform_role` and `private.is_platform_admin()` already exist. This runbook only creates an auth user and sets that existing role.

Placeholders only: `<ADMIN_EMAIL>`, `<ADMIN_USER_ID>`, `<DEALERSHIP_ID>`. Do not commit a real email, user id, or password.

## 1. Generate a password locally

On the operator machine, generate a password and store it in a password manager. Do not paste it into the repo, the pull request, CI logs, or this file.

```bash
openssl rand -base64 24
```

## 2. Create the auth user

Email: `<ADMIN_EMAIL>`

Email confirmed: yes. The dealer desk signs in with a one-time code sent to that inbox, so the address must be a mailbox the operator can open. `shouldCreateUser` is false on the dealer login form, so the user has to exist before the first sign-in.

Dashboard path:

1. Supabase Dashboard → Authentication → Users → Add user.
2. Email `<ADMIN_EMAIL>`.
3. Password: the value generated in step 1.
4. Turn on Auto Confirm / email confirmed.
5. Create the user. Copy the new user id into `<ADMIN_USER_ID>`.

Auth admin API equivalent, from a machine that already has the service role key. Do not write the key into the repo.

```http
POST /auth/v1/admin/users
apikey: <service-role-key>
Authorization: Bearer <service-role-key>
Content-Type: application/json

{
  "email": "<ADMIN_EMAIL>",
  "password": "<password-from-step-1>",
  "email_confirm": true
}
```

The response `id` is `<ADMIN_USER_ID>`. Creating the auth user usually inserts `public.profiles` through `handle_new_user` with `platform_role` left at the default `dealer_user`. Step 3 updates that row. The SQL is an upsert so it also covers a user with no profile row.

## 3. Grant platform_admin

Run `supabase/held/demo_admin_account.sql` in the Supabase SQL editor after replacing placeholders. The SQL editor runs as the database owner, which is allowed to change `platform_role`. A signed-in user JWT cannot; `prevent_platform_role_client_change` rejects that.

The grant statement is:

```sql
insert into public.profiles (id, email, platform_role)
values ('<ADMIN_USER_ID>'::uuid, '<ADMIN_EMAIL>', 'platform_admin')
on conflict (id) do update
set
  platform_role = 'platform_admin',
  email = excluded.email,
  updated_at = timezone('utc'::text, now());
```

Do not insert `user_dealerships` for the first test. Global messaging and dealer sign-in work without it. Inbox, analytics, billing, and team pages for this account show a closed state instead of another rooftop's data.

## 4. Optional rooftop link

Skip this unless the same admin should also open one dealership inbox. Global messaging does not use this row. Per-dealer routes still only return rooftops linked to the signed-in user.

```sql
insert into public.user_dealerships (user_id, dealership_id, role)
values ('<ADMIN_USER_ID>'::uuid, '<DEALERSHIP_ID>'::uuid, 'owner');
```

After this, sign-in lands on `/dealer/inbox` for that rooftop, and the Global messaging tab stays visible.

## 5. Read-only checks

Expect one row from the profile check, and `rooftop_memberships = 0` unless step 4 was run.

```sql
select id, platform_role
from public.profiles
where id = '<ADMIN_USER_ID>'::uuid
  and lower(email) = lower('<ADMIN_EMAIL>');

select count(*) as rooftop_memberships
from public.user_dealerships
where user_id = '<ADMIN_USER_ID>'::uuid;
```

Then sign in at `/dealer/login` with `<ADMIN_EMAIL>`. With zero memberships the desk opens `/dealer/global`. The thread list shows dealership name, shopper first name, last message preview, timestamp, and stage. Needs reply is the state flag. There is no per-message unread cursor on `shopper_dealer_messages`.

A dealer who is not a platform admin gets HTTP 403 from `GET /api/dealer/v1/global/threads` and no thread rows. A signed-out caller gets 401.

## 6. Rollback

```sql
update public.profiles
set
  platform_role = 'dealer_user',
  updated_at = timezone('utc'::text, now())
where id = '<ADMIN_USER_ID>'::uuid
  and platform_role = 'platform_admin';
```

If step 4 was run:

```sql
delete from public.user_dealerships
where user_id = '<ADMIN_USER_ID>'::uuid
  and dealership_id = '<DEALERSHIP_ID>'::uuid;
```

To remove the auth user, delete that user in Authentication → Users. Do not delete from `auth.users` by hand.

## What this does not change

The shopper Ask route still rejects any user who has a `user_dealerships` row. This runbook does not attach the shopper account to a dealership, and it does not change Ask.
