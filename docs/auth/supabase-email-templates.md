# Supabase auth emails (code first)

Production project: `vqoawedqmeybbndvqxta`.

`supabase/config.toml` documents the local Auth email settings. It does not update the hosted project. After Security review, paste the HTML into Authentication → Emails → Templates. Do not change SMTP credentials, API keys, or other secrets as part of this work.

The dealer desk no longer sends `emailRedirectTo`. The templates below contain `{{ .Token }}` and no confirmation link. `https://admin.drevvy.com/dealer/auth/callback` is not required on the redirect allow list. Leave the Site URL as it is. The callback route remains in the app only for a PKCE code that was already issued.

## Dashboard template fields

Paste the file body as the template source. Keep the Go template braces exactly as written.

| Dashboard template | Subject | File to paste |
| --- | --- | --- |
| Magic link | `Your Drevvy sign-in code` | `supabase/templates/magic_link.html` |
| Confirm signup | `Your Drevvy sign-in code` | `supabase/templates/confirmation.html` |
| Reset password | `Your Drevvy password reset code` | `supabase/templates/recovery.html` |
| Reauthentication | `Your Drevvy verification code` | `supabase/templates/reauthentication.html` |

Confirm signup is included because this project has already sent signup confirmation mail, and dealer onboarding refuses a session until the email is confirmed. Leave the Confirm email toggle as it is. If it is on, this body replaces the link. Invite user and Change email address are unused; leave those templates alone.

Magic link is the message for `signInWithOtp`. Reset password is the message for `resetPasswordForEmail`. Reauthentication is the fresh code sent before a signed-in dealer sets a password.

## OTP length and expiry

Authentication → Providers → Email:

- OTP length: `8`
- Email OTP expiration: `300` seconds (5 minutes)

Do not set the expiry above 86400 seconds. The templates say the 8-digit code expires in 5 minutes, which matches 300. Auth’s `/verify` limit is per IP, and a wrong guess does not burn the code, so the shorter life and longer code are the control for guessing.

## Rate limits

Authentication → Rate limits. These match `[auth.rate_limit]` and `[auth.email] max_frequency` in `supabase/config.toml`.

| Setting | Recommended value | Window |
| --- | --- | --- |
| Email sent | 30 | 1 hour, project-wide |
| Sign-in and sign-up | 30 | 5 minutes, per IP |
| Token verifications | 30 | 5 minutes, per IP |
| Minimum time between emails to the same address | 60 seconds | per address |

Do not raise sign-in or token-verification limits. The email-sent budget is project-wide, not per dealer. Custom SMTP has to be sized for real dealer volume before that budget is raised. Choosing a mail provider and storing its credentials is an environment and secret change for DW. This pull request does not set it and does not switch mailers.

The dealer app also throttles its own auth routes before it calls Auth. The per-email key is the mailbox in lowercase with a `+tag` removed. The address sent to Auth keeps the tag.

- Sign-in code and password reset: 5 per 15 minutes and 12 per day per normalized email.
- Password sign-in: 8 per 15 minutes and 30 per day per normalized email.
- Every auth route: 20 per 15 minutes and 60 per day per IP, shared across code, password, and reset.

Those app limits sit on top of the Auth limits. They do not replace them. A direct call to `/auth/v1/token` with the anon key skips the app limiter.

## Password sign-in flag

Password sign-in, forgot password, and set-password stay off until the server env var `DREVVY_DEALER_PASSWORD_SIGN_IN` is exactly `enabled`. Leave it unset until the dashboard password settings below are in place and the password hook is live. Do not prefix the name with `NEXT_PUBLIC_`. This pull request does not set the variable.

## Password policy and leaked passwords

Authentication → Providers → Email (or the password security section):

- Minimum password length: `10`
- Leaked password protection (HaveIBeenPwned): on

Leaked-password protection is included on Pro, Team, and Enterprise. It is not included on the Free plan. The app also rejects passwords shorter than 10 characters, longer than 72, or on a short local weak list, on `POST /api/dealer/v1/auth/password/update`, before `updateUser`. This repo has no HaveIBeenPwned client.

Secure password change, when turned on, requires a fresh code only when the session is older than 24 hours. A session created in the last 24 hours can call `updateUser` without that code. The settings screen still emails a code and sends it as `nonce`. Turn secure password change on anyway.

## Password verification hook

DW decided codes only for now. The project is not on the Team plan, so the password-attempt hook will not be applied. The SQL is `docs/auth/proposed/dealer_password_verification_attempt.sql`. It is not under `supabase/migrations`, so a database push or the Supabase integration cannot apply it or record it as migration drift. It counts failed password checks per `user_id` and returns `decision: reject` with `should_logout_user: false` after 10 failures in 15 minutes.

The Password Verification Attempt hook is listed under Auth Hooks as available on Team and Enterprise only. Free and Pro include Custom Access Token and Send Email / Send SMS hooks, not this one. Keep `DREVVY_DEALER_PASSWORD_SIGN_IN` unset so the desk does not offer password sign-in. Accounts that already have a password can still be guessed through `/auth/v1/token` until the project is on Team or Enterprise, DW approves, and someone copies that proposed file into a new migration.

Do not copy the proposed SQL into `supabase/migrations` from this pull request. On a future Team or Enterprise project, after a new DW approval:

1. Add a new migration from `docs/auth/proposed/dealer_password_verification_attempt.sql`.
2. Authentication → Auth Hooks → Password Verification Attempt → Postgres function `private.hook_password_verification_attempt`.

The local config snippet is commented in `supabase/config.toml`. Do not enable it in the dashboard from this pull request.

## Redirect URLs

Do not add `https://admin.drevvy.com/dealer/auth/callback`. Code sign-in, password reset, and set-password do not use a redirect. No new redirect URL is required.

The only later environment change is `DREVVY_DEALER_PASSWORD_SIGN_IN=enabled`, and only after the hook and password settings above are live. Custom SMTP credentials, if DW sizes a mailer for the project-wide email budget, are a separate secret change. This pull request sets neither.
