import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

import {
  DEALER_ACCESS_HELP,
  DEALER_CODE_BUTTON,
  DEALER_CODE_PROMPT,
  DEALER_DEALERSHIP_NOT_FOUND,
  DEALER_HELP_EMAIL,
  DEALER_PASSWORD_REJECTED,
  DEALER_PASSWORD_WEAK,
  dealerCodeRequestMessage,
  dealerPasswordRequestMessage,
  dealerPasswordSaveMessage,
  dealerSessionDestination,
  isDealerEmailCode,
  resendWaitSeconds,
} from './auth-sign-in';
import { dealerPasswordProblem } from './password-policy';
import { dealerPasswordSignInEnabled, DEALER_PASSWORD_SIGN_IN_ENV } from './password-sign-in-flag';
import { withSecureAuthCookie } from '@/lib/supabase/cookie-options';
import { ONBOARDING_MESSAGES } from './onboarding-copy';

test('a dealer password must be 10 to 72 characters and not a known weak choice', () => {
  assert.equal(dealerPasswordProblem('short'), 'Use at least 10 characters.');
  assert.equal(dealerPasswordProblem('x'.repeat(73)), 'Use 72 characters or fewer.');
  assert.equal(dealerPasswordProblem('password1234'), 'Choose a password that is harder to guess.');
  assert.equal(dealerPasswordProblem('1111111111'), 'Choose a password that is harder to guess.');
  assert.equal(dealerPasswordProblem('gm-at-the-store', 'gm-at-the-store@rockhill.example'), 'Choose a password that is harder to guess.');
  assert.equal(dealerPasswordProblem('cabin-quartz-river'), null);
});

test('resend waits a minute and the code is eight digits', () => {
  const sentAt = 1_700_000_000_000;
  assert.equal(resendWaitSeconds(sentAt, sentAt + 5_000), 55);
  assert.equal(resendWaitSeconds(sentAt, sentAt + 60_000), 0);
  assert.equal(resendWaitSeconds(sentAt, sentAt + 90_000), 0);
  assert.equal(isDealerEmailCode('1234567'), false);
  assert.equal(isDealerEmailCode('123456789'), false);
  assert.equal(isDealerEmailCode('12ab5678'), false);
  assert.equal(isDealerEmailCode(' 12345678 '), true);
});

test('code and password failures stay generic', () => {
  assert.equal(DEALER_CODE_BUTTON, 'Email me a code');
  assert.equal(DEALER_CODE_PROMPT, 'Enter the 8-digit code we emailed you.');
  assert.equal(
    dealerCodeRequestMessage(429, 'rate_limited', ONBOARDING_MESSAGES.workEmail),
    'Too many attempts. Try again later.',
  );
  assert.equal(
    dealerCodeRequestMessage(400, 'work_email', ONBOARDING_MESSAGES.workEmail),
    ONBOARDING_MESSAGES.workEmail,
  );
  assert.equal(dealerCodeRequestMessage(503, 'user_not_found', ONBOARDING_MESSAGES.workEmail).includes('not found'), false);
  assert.equal(
    dealerCodeRequestMessage(404, 'dealership_not_found', ONBOARDING_MESSAGES.workEmail),
    `${DEALER_DEALERSHIP_NOT_FOUND} ${DEALER_ACCESS_HELP}`,
  );
  assert.equal(DEALER_HELP_EMAIL, 'dustin@drevvy.com');
  assert.equal(DEALER_ACCESS_HELP.includes(DEALER_HELP_EMAIL), true);
  assert.equal(dealerPasswordRequestMessage(401), DEALER_PASSWORD_REJECTED);
  assert.equal(dealerPasswordRequestMessage(500), 'Drevvy could not sign you in. Try again shortly.');
  assert.equal(dealerPasswordSaveMessage('weak_password'), DEALER_PASSWORD_WEAK);
  assert.equal(dealerPasswordSaveMessage('otp_expired').includes('@'), false);
});

test('password sign-in defaults off and production auth cookies are secure', () => {
  assert.equal(DEALER_PASSWORD_SIGN_IN_ENV, 'DREVVY_DEALER_PASSWORD_SIGN_IN');
  const off: NodeJS.ProcessEnv = { NODE_ENV: 'test' };
  const wrong: NodeJS.ProcessEnv = { NODE_ENV: 'test', [DEALER_PASSWORD_SIGN_IN_ENV]: 'true' };
  const on: NodeJS.ProcessEnv = { NODE_ENV: 'test', [DEALER_PASSWORD_SIGN_IN_ENV]: 'enabled' };
  assert.equal(dealerPasswordSignInEnabled(off), false);
  assert.equal(dealerPasswordSignInEnabled(wrong), false);
  assert.equal(dealerPasswordSignInEnabled(on), true);
  assert.equal(withSecureAuthCookie({ sameSite: 'lax' as const, secure: false }, 'development').secure, false);
  assert.equal(withSecureAuthCookie({ sameSite: 'lax' as const }, 'production').secure, true);
});

test('code, password, and recovery sign-in use the same membership gate', () => {
  assert.equal(dealerSessionDestination(403, { rooftops: [] }), '/dealer/start');
  assert.equal(dealerSessionDestination(200, { platformAdmin: false, rooftops: [{ id: 'roof' }] }), '/dealer/inbox');
  assert.equal(dealerSessionDestination(200, { platformAdmin: true, rooftops: [] }), '/dealer/global');
  assert.equal(dealerSessionDestination(200, { platformAdmin: true, rooftops: [{ id: 'roof' }] }), '/dealer/inbox');
  assert.equal(dealerSessionDestination(200, {
    platformAdmin: false,
    rooftops: [],
    verificationStatus: 'pending',
  }), '/dealer/welcome');
  assert.equal(dealerSessionDestination(401, null), null);
  assert.equal(dealerSessionDestination(500, { platformAdmin: true, rooftops: [] }), null);
});

test('the dealer login help line addresses support@drevvy.com', () => {
  const login = readFileSync(join(HERE, '../../components/dealer/login-form.tsx'), 'utf8');
  const helpLine = login.slice(login.indexOf('Need help?'));
  assert.match(helpLine, /Need help\?/);
  assert.match(helpLine, /href="mailto:support@drevvy\.com"/);
  assert.match(helpLine, />\s*support@drevvy\.com\s*</);
  assert.equal(helpLine.includes('dustin@drevvy.com'), false);
  assert.equal(helpLine.includes('DEALER_HELP_EMAIL'), false);
});
