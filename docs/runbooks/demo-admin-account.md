# Demo admin account

**HELD. NOT APPLIED.** Nothing in this runbook has been run against a hosted database. Do not apply `supabase/held/demo_admin_account.sql` until the owner replaces the placeholders and approves the change. Do not move either held file into `supabase/migrations`.

This account is a new sign-in, separate from the shopper account. It holds `profiles.platform_role = 'platform_admin'` and is the login for the dealer dashboard Global messaging tab. It does not need a `user_dealerships` row.

No schema migration is included. `public.profiles.platform_role` and `private.is_platform_admin()` already exist. This runbook only creates an auth user and sets that existing role.

This login is a write-capable platform admin through the existing `private.is_platform_admin()` policies, not a read-only Global messaging role. Those policies include select on profiles, dealerships, memberships, preferences, and inventory, and an update policy on `public.leads` (`Platform admins can update leads`). The password and the mailbox stay with the owner only. Do not share them with a dealer, and do not put them in the repo, the pull request, or CI logs.

Placeholders only: `<ADMIN_EMAIL>`, `<ADMIN_USER_ID>`, `<PRIOR_ROLE>`, `<DEALERSHIP_ID>`. Do not commit a real email, user id, or password.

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

The response `id` is `<ADMIN_USER_ID>`.

Creating the auth user should also insert `public.profiles`. The historical trigger `on_auth_user_created` runs `public.handle_new_user()` after insert on `auth.users`. The applied function in `supabase/migrations/20261001172059_consumer_profiles.sql` inserts `public.profiles (id, email)` unless `raw_app_meta_data.provider = 'apple'`, and leaves `platform_role` at the column default `dealer_user`. Dashboard Add user and the Auth admin API create an email user, so that insert should already exist before the grant. `supabase/migrations/20261017123700_google_shoppers.sql` also skips provider `google`; its header says NOT APPLIED. Confirm the live function body before relying on a Google skip.

## 3. Grant platform_admin

The grant file is `supabase/held/demo_admin_account.sql`. It updates `platform_role` only. It does not insert a profile, does not write `email`, and contains no rollback. Rollback is only in `supabase/held/demo_admin_account_rollback.sql`.

Run the statements in the SQL editor, which runs as the database owner and is allowed to change `platform_role`. A signed-in user JWT cannot; `prevent_platform_role_client_change` rejects that.

**Step A.** Run the capture SELECT by itself. Expect exactly one row. Copy `prior_role` into `<PRIOR_ROLE>` in the rollback file before continuing. If the count is not 1, stop. Do not run the UPDATE.

```sql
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
```

If that SELECT returns zero rows, the profile was not created. Do not widen the WHERE and do not change `email` so a different row matches. Confirm `auth.users` has exactly one row for that id and email. Then, as a separate owner-approved statement that is not part of the held grant file, insert the profile without setting a role:

```sql
insert into public.profiles (id, email)
select u.id, u.email
from auth.users u
where u.id = '<ADMIN_USER_ID>'::uuid
  and lower(u.email) = lower('<ADMIN_EMAIL>')
  and not exists (
    select 1 from public.profiles p where p.id = u.id
  );
```

`platform_role` stays the default `dealer_user`. Re-run the capture SELECT. Continue only when it returns exactly one row.

**Step B.** Run the UPDATE only after step A returned exactly one row. Expect `UPDATE 1`. If it reports `UPDATE 0`, stop. Do not retry with a broader WHERE, and do not write `email`.

```sql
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
```

Do not insert `user_dealerships` for the first test. Global messaging and dealer sign-in work without it. Inbox, analytics, billing, and team pages for this account show a closed state instead of another rooftop's data.

## 4. Optional rooftop link

Skip this unless the same admin should also open one dealership inbox. Global messaging does not use this row. Per-dealer routes still only return rooftops linked to the signed-in user. The commented insert in the grant file is the same statement.

```sql
insert into public.user_dealerships (user_id, dealership_id, role)
values ('<ADMIN_USER_ID>'::uuid, '<DEALERSHIP_ID>'::uuid, 'owner');
```

After this, sign-in lands on `/dealer/inbox` for that rooftop, and the Global messaging tab stays visible.

## 5. Read-only checks

Expect one profile row with `platform_admin`, and `rooftop_memberships = 0` unless step 4 was run.

```sql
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
```

Then sign in at `/dealer/login` with `<ADMIN_EMAIL>`. With zero memberships the desk opens `/dealer/global`. The thread list shows dealership name, shopper first name, last message preview, timestamp, and stage. Needs reply is the state flag. There is no per-message unread cursor on `shopper_dealer_messages`.

A dealer who is not a platform admin gets HTTP 403 from `GET /api/dealer/v1/global/threads` and no thread rows. A signed-out caller gets 401. Both JSON responses send `Cache-Control: private, no-store`.

## 6. Rollback

Rollback is not in the grant file. It is `supabase/held/demo_admin_account_rollback.sql`, and every statement there is commented so running that file top to bottom does nothing.

Uncomment the profile UPDATE only when the owner approves a rollback. Replace `<PRIOR_ROLE>` with the `prior_role` captured in step A. The only legal values are `dealer_user` and `platform_admin`. The statement restores that captured value. It does not hardcode `dealer_user`, and it does not write `email`. It also requires the same auth user and email match as the grant, and it only touches a row that is currently `platform_admin`.

If step 4 was run, uncomment the membership delete in that same rollback file. To remove the auth user, delete that user in Authentication → Users. Do not delete from `auth.users` by hand.

## What this does not change

The shopper Ask route still rejects any user who has a `user_dealerships` row. This runbook does not attach the shopper account to a dealership, and it does not change Ask.
