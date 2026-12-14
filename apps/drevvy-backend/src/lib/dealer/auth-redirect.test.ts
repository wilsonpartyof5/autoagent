import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  DEALER_DESK_ORIGIN,
  DEALER_MAGIC_LINK_SUBJECT,
  DEALER_REAUTHENTICATION_SUBJECT,
  DEALER_RECOVERY_SUBJECT,
  DEALER_SIGN_IN_CODE_SENTENCE,
  dealerAuthRedirectTo,
  dealerOtpType,
  marketingAuthCodeForwardUrl,
  marketingAuthCodeScript,
} from './auth-redirect';
import { demoDealerSession } from './demo-session';
import { loadDeskAnalytics, loadDeskInbox } from './desk-data';

const HERE = dirname(fileURLToPath(import.meta.url));

test('dealer OTP redirect stays on the desk host', () => {
  assert.equal(
    dealerAuthRedirectTo('https://admin.drevvy.com'),
    'https://admin.drevvy.com/dealer/auth/callback',
  );
  assert.equal(
    dealerAuthRedirectTo('https://admin.drevvy.com/dealer/login?next=/dealer/inbox'),
    'https://admin.drevvy.com/dealer/auth/callback',
  );
  assert.equal(
    dealerAuthRedirectTo('http://localhost:3000'),
    'http://localhost:3000/dealer/auth/callback',
  );
  assert.equal(dealerAuthRedirectTo('https://www.drevvy.com'), null);
  assert.equal(dealerAuthRedirectTo('https://drevvy.com'), null);
  assert.equal(dealerAuthRedirectTo('http://admin.drevvy.com'), null);
  assert.equal(dealerAuthRedirectTo('javascript:alert(1)'), null);
  assert.equal(dealerAuthRedirectTo('https://admin.drevvy.com.evil.com'), null);
  assert.equal(dealerAuthRedirectTo('https://autoagent-git-feature.vercel.app'), null);
  assert.equal(dealerAuthRedirectTo('https://evil.vercel.app', { NODE_ENV: 'development' }), null);
  assert.equal(
    dealerAuthRedirectTo('http://127.0.0.1:3000', { NODE_ENV: 'development' }),
    'http://127.0.0.1:3000/dealer/auth/callback',
  );
  assert.equal(dealerAuthRedirectTo('https://localhost:3000', { NODE_ENV: 'development' }), null);
  assert.equal(dealerAuthRedirectTo('http://user:pass@localhost:3000', { NODE_ENV: 'development' }), null);
  assert.equal(
    dealerAuthRedirectTo('http://localhost:3000', { NODE_ENV: 'production', VERCEL_ENV: 'production' }),
    null,
  );
  assert.equal(
    dealerAuthRedirectTo('http://localhost:3000', { NODE_ENV: 'production', VERCEL_ENV: 'preview' }),
    'http://localhost:3000/dealer/auth/callback',
  );
  assert.equal(
    dealerAuthRedirectTo('https://admin.drevvy.com', { NODE_ENV: 'production', VERCEL_ENV: 'production' }),
    'https://admin.drevvy.com/dealer/auth/callback',
  );

  const source = readFileSync(join(HERE, 'auth-redirect.ts'), 'utf8');
  assert.equal(source.includes('vercel.app'), false);
});

test('a marketing homepage PKCE code is forwarded to the dealer callback', () => {
  const code = '11111111-2222-4333-8444-555555555555';
  assert.equal(
    marketingAuthCodeForwardUrl('www.drevvy.com', '/', code),
    `${DEALER_DESK_ORIGIN}/dealer/auth/callback?code=${code}`,
  );
  assert.equal(
    marketingAuthCodeForwardUrl('drevvy.com:443', '/', code),
    `${DEALER_DESK_ORIGIN}/dealer/auth/callback?code=${encodeURIComponent(code)}`,
  );
  assert.equal(marketingAuthCodeForwardUrl('admin.drevvy.com', '/', code), null);
  assert.equal(marketingAuthCodeForwardUrl('www.drevvy.com', '/dealers', code), null);
  assert.equal(marketingAuthCodeForwardUrl('www.drevvy.com', '/', 'short'), null);
  assert.equal(marketingAuthCodeForwardUrl('www.drevvy.com', '/', 'code with spaces'), null);
  const script = marketingAuthCodeScript();
  assert.match(script, /admin\.drevvy\.com\/dealer\/auth\/callback/);
  assert.equal(script.includes('www.drevvy.com/?code'), false);
});

test('hosted auth templates show the 8-digit code and no link', () => {
  const root = join(HERE, '../../../../../');
  const config = readFileSync(join(root, 'supabase/config.toml'), 'utf8');
  const templates = {
    'supabase/templates/magic_link.html': DEALER_MAGIC_LINK_SUBJECT,
    'supabase/templates/confirmation.html': DEALER_MAGIC_LINK_SUBJECT,
    'supabase/templates/recovery.html': DEALER_RECOVERY_SUBJECT,
    'supabase/templates/reauthentication.html': DEALER_REAUTHENTICATION_SUBJECT,
  };
  assert.equal(DEALER_MAGIC_LINK_SUBJECT, 'Your Drevvy sign-in code');
  assert.match(config, /otp_length = 8/);
  assert.match(config, /otp_expiry = 300/);
  for (const [file, subject] of Object.entries(templates)) {
    const html = readFileSync(join(root, file), 'utf8');
    const escapedFile = file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.match(config, new RegExp(`subject = "${subject.replace(/[.]/g, '\\.')}"`));
    assert.match(config, new RegExp(`content_path = "\\./${escapedFile}"`));
    assert.match(html, /\{\{ \.Token \}\}/);
    assert.match(html, /8-digit/);
    assert.match(html, /It expires in 5 minutes\. If you did not request this, ignore this email\./);
    assert.equal(html.includes('ConfirmationURL'), false);
    assert.equal(html.includes('TokenHash'), false);
    assert.equal(html.includes('href='), false);
    assert.equal(html.includes('www.drevvy.com'), false);
  }
  const magic = readFileSync(join(root, 'supabase/templates/magic_link.html'), 'utf8');
  const confirmation = readFileSync(join(root, 'supabase/templates/confirmation.html'), 'utf8');
  assert.equal(magic.includes(DEALER_SIGN_IN_CODE_SENTENCE), true);
  assert.equal(confirmation.includes(DEALER_SIGN_IN_CODE_SENTENCE), true);
  assert.equal(dealerOtpType('email'), 'email');
  assert.equal(dealerOtpType('magiclink'), 'magiclink');
  assert.equal(dealerOtpType('recovery'), null);
});

test('login, callback, and terms wire the session handoff', () => {
  const login = readFileSync(join(HERE, '../../components/dealer/login-form.tsx'), 'utf8');
  const callback = readFileSync(join(HERE, '../../app/dealer/auth/callback/route.ts'), 'utf8');
  const terms = readFileSync(join(HERE, '../../app/dealer/onboarding/terms/page.tsx'), 'utf8');
  const termsForm = readFileSync(join(HERE, '../../app/dealer/onboarding/terms/terms-form.tsx'), 'utf8');
  const actions = readFileSync(join(HERE, '../../app/dealer/actions.ts'), 'utf8');
  const layout = readFileSync(join(HERE, '../../app/layout.tsx'), 'utf8');

  assert.match(login, /\/api\/dealer\/v1\/auth\/code/);
  assert.match(login, /purpose: 'sign-in'/);
  assert.match(login, /\/api\/dealer\/v1\/auth\/password/);
  assert.match(login, /\/api\/dealer\/v1\/auth\/recovery/);
  assert.match(login, /type: 'recovery'/);
  assert.match(login, /verifyOtp/);
  assert.match(login, /\/api\/dealer\/v1\/auth\/password\/update/);
  assert.match(login, /passwordSignInEnabled/);
  assert.match(login, /dealerSessionDestination/);
  assert.match(login, /\/api\/dealer\/v1\/session/);
  assert.match(login, /Resend code/);
  assert.match(login, /Forgot password/);
  assert.match(login, /DEALER_CODE_BUTTON/);
  assert.match(login, /DEALER_CODE_PROMPT/);
  assert.match(login, /DEALER_SIGN_IN_OTP_TYPES/);
  const copy = readFileSync(join(HERE, 'auth-sign-in.ts'), 'utf8');
  assert.match(copy, /Email me a code/);
  assert.match(copy, /Enter the 8-digit code we emailed you\./);
  assert.equal(login.includes('updateUser'), false);
  assert.equal(login.includes('emailRedirectTo'), false);
  const start = readFileSync(join(HERE, '../../components/dealer/start-form.tsx'), 'utf8');
  assert.match(start, /purpose: 'signup'/);
  assert.match(start, /DEALER_SIGNUP_OTP_TYPES/);
  assert.equal(start.includes('emailRedirectTo'), false);
  assert.equal(start.includes('sign-in link'), false);
  assert.equal(login.includes('www.drevvy.com'), false);
  for (const route of ['code', 'password', 'recovery']) {
    const source = readFileSync(join(HERE, `../../app/api/dealer/v1/auth/${route}/route.ts`), 'utf8');
    assert.match(source, /rejectDealerInspectBypass/);
  }
  const sender = readFileSync(join(HERE, 'dealer-auth-send.ts'), 'utf8');
  assert.match(sender, /shouldCreateUser: createUser/);
  assert.match(sender, /signInWithOtp/);
  assert.match(sender, /signInWithPassword/);
  assert.match(sender, /updateUser/);
  assert.match(sender, /resetPasswordForEmail/);
  assert.equal(sender.includes('emailRedirectTo'), false);
  assert.equal(sender.includes('redirectTo'), false);
  const settings = readFileSync(join(HERE, '../../components/dealer/settings-panel.tsx'), 'utf8');
  const setPassword = readFileSync(join(HERE, '../../components/dealer/set-password-card.tsx'), 'utf8');
  assert.match(settings, /SetPasswordCard/);
  assert.match(setPassword, /reauthenticate/);
  assert.match(setPassword, /nonce: code\.trim\(\)/);
  assert.match(setPassword, /\/api\/dealer\/v1\/auth\/password\/update/);
  assert.match(settings, /passwordSignInEnabled/);
  const updateRoute = readFileSync(join(HERE, '../../app/api/dealer/v1/auth/password/update/route.ts'), 'utf8');
  assert.match(updateRoute, /rejectDealerInspectBypass/);
  assert.match(updateRoute, /handleDealerPasswordUpdate/);
  const migrationsDir = join(HERE, '../../../../../supabase/migrations');
  assert.equal(readdirSync(migrationsDir).includes('20261214230000_dealer_password_verification_attempt.sql'), false);
  assert.equal(existsSync(join(migrationsDir, 'dealer_password_verification_attempt.sql')), false);
  const migration = readFileSync(join(HERE, '../../../../../docs/auth/proposed/dealer_password_verification_attempt.sql'), 'utf8');
  assert.match(migration, /PROPOSED, NOT APPLIED\. Requires Supabase Team plan \+ DW approval\./);
  assert.match(migration, /security definer/i);
  assert.match(migration, /set search_path = pg_catalog/);
  assert.match(migration, /grant execute on function private\.hook_password_verification_attempt\(jsonb\) to supabase_auth_admin/);
  assert.match(migration, /revoke all on function private\.hook_password_verification_attempt\(jsonb\) from public, anon, authenticated/);
  assert.match(migration, /enable row level security/);
  assert.match(migration, /should_logout_user', false/);
  assert.match(migration, /'decision', 'reject'/);
  assert.match(migration, /recent_failures >= 10/);
  assert.match(migration, /interval '15 minutes'/);

  assert.match(callback, /exchangeCodeForSession/);
  assert.match(callback, /verifyOtp/);
  assert.match(callback, /\/dealer\/inbox/);
  assert.equal(callback.includes('www.drevvy.com'), false);

  assert.match(terms, /TermsForm/);
  assert.match(termsForm, /acceptDemoOnboarding/);
  assert.match(termsForm, /message-only|commitment/);
  assert.match(actions, /isLiveDealerSession/);
  assert.match(layout, /marketingAuthCodeScript/);
});

test('demo onboarding session opens inbox and analytics on the mock book', async () => {
  const session = demoDealerSession();
  const inbox = await loadDeskInbox(session);
  assert.equal(inbox.source, 'mock');
  assert.ok(inbox.items.some((item) => item.id === 'conv_tucson'));
  const analytics = await loadDeskAnalytics(session);
  assert.equal(analytics.length, 3);
  assert.ok(analytics.every((summary) => summary.source === 'mock'));
});
