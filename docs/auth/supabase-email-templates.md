# Supabase auth emails (code first)

Production project: `vqoawedqmeybbndvqxta`.

`supabase/config.toml` documents the local Auth email settings. It does not update the hosted project. After Security review, paste the HTML into Authentication → Emails → Templates. Do not change SMTP credentials, API keys, or other secrets as part of this work.

The dealer desk no longer sends `emailRedirectTo`. The templates below contain `{{ .Token }}` and no confirmation link. `https://admin.drevvy.com/dealer/auth/callback` is not required on the redirect allow list. Leave the Site URL as it is. The callback route remains in the app only for a PKCE code that was already issued; those messages expire with the one-hour code and were already failing because that URL is not allowlisted.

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

- OTP length: `6`
- Email OTP expiration: `3600` seconds (1 hour)

Do not set the expiry above 86400 seconds. The templates tell the reader the code expires in 1 hour, which matches 3600.

## Rate limits

Authentication → Rate limits. These match `[auth.rate_limit]` and `[auth.email] max_frequency` in `supabase/config.toml`.

| Setting | Recommended value | Window |
| --- | --- | --- |
| Email sent | 30 | 1 hour |
| Sign-in and sign-up | 30 | 5 minutes, per IP |
| Token verifications | 30 | 5 minutes, per IP |
| Minimum time between emails to the same address | 60 seconds | per address |

Do not raise sign-in or token-verification limits. Email sent applies on hosted projects when custom SMTP is already in use. Do not switch mail providers or raise the built-in mailer cap to get a higher number.

The dealer app also throttles its own auth routes, per IP and per email, before it calls Auth:

- Sign-in code and password reset: 5 per 15 minutes and 12 per day per email.
- Password sign-in: 8 per 15 minutes and 30 per day per email.
- Every auth route: 20 per 15 minutes and 60 per day per IP, shared across code, password, and reset.

Those app limits sit on top of the Auth limits. They do not replace them.

## Leaked password protection

Turn on leaked-password protection (HaveIBeenPwned) in Authentication. The app enforces a minimum length of 10 and rejects a short local list of weak passwords. This repo has no HaveIBeenPwned client, so the dashboard control is what checks leaked passwords.

If the dashboard shows a minimum password length, set it to 10.

Turn on secure password change so Auth rejects a password update that skips the fresh code. The settings screen always sends that code and passes it as `nonce` to `updateUser`.

## Redirect URLs

Do not add `https://admin.drevvy.com/dealer/auth/callback`. Code sign-in, password reset, and set-password do not use a redirect. No new redirect URL is required. No environment variable or secret change is required.
