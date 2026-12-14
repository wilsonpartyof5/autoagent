import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEALER_CODE_BUTTON,
  DEALER_CODE_PROMPT,
  DEALER_PASSWORD_REJECTED,
  DEALER_PASSWORD_WEAK,
  dealerCodeRequestMessage,
  dealerPasswordRequestMessage,
  dealerPasswordSaveMessage,
  dealerSessionDestination,
  isSixDigitCode,
  resendWaitSeconds,
} from './auth-sign-in';
import { dealerPasswordProblem } from './password-policy';
import { ONBOARDING_MESSAGES } from './onboarding-copy';

test('a dealer password must be 10 to 72 characters and not a known weak choice', () => {
  assert.equal(dealerPasswordProblem('short'), 'Use at least 10 characters.');
  assert.equal(dealerPasswordProblem('x'.repeat(73)), 'Use 72 characters or fewer.');
  assert.equal(dealerPasswordProblem('password1234'), 'Choose a password that is harder to guess.');
  assert.equal(dealerPasswordProblem('1111111111'), 'Choose a password that is harder to guess.');
  assert.equal(dealerPasswordProblem('gm-at-the-store', 'gm-at-the-store@rockhill.example'), 'Choose a password that is harder to guess.');
  assert.equal(dealerPasswordProblem('cabin-quartz-river'), null);
});

test('resend waits a minute and the code is six digits', () => {
  const sentAt = 1_700_000_000_000;
  assert.equal(resendWaitSeconds(sentAt, sentAt + 5_000), 55);
  assert.equal(resendWaitSeconds(sentAt, sentAt + 60_000), 0);
  assert.equal(resendWaitSeconds(sentAt, sentAt + 90_000), 0);
  assert.equal(isSixDigitCode('12345'), false);
  assert.equal(isSixDigitCode('1234567'), false);
  assert.equal(isSixDigitCode('12ab56'), false);
  assert.equal(isSixDigitCode(' 123456 '), true);
});

test('code and password failures stay generic', () => {
  assert.equal(DEALER_CODE_BUTTON, 'Email me a code');
  assert.equal(DEALER_CODE_PROMPT, 'Enter the 6-digit code we emailed you.');
  assert.equal(
    dealerCodeRequestMessage(429, 'rate_limited', ONBOARDING_MESSAGES.workEmail),
    'Too many attempts. Try again later.',
  );
  assert.equal(
    dealerCodeRequestMessage(400, 'work_email', ONBOARDING_MESSAGES.workEmail),
    ONBOARDING_MESSAGES.workEmail,
  );
  assert.equal(dealerCodeRequestMessage(503, 'user_not_found', ONBOARDING_MESSAGES.workEmail).includes('not found'), false);
  assert.equal(dealerPasswordRequestMessage(401), DEALER_PASSWORD_REJECTED);
  assert.equal(dealerPasswordRequestMessage(500), 'Drevvy could not sign you in. Try again shortly.');
  assert.equal(dealerPasswordSaveMessage('weak_password'), DEALER_PASSWORD_WEAK);
  assert.equal(dealerPasswordSaveMessage('otp_expired').includes('@'), false);
});

test('code, password, and recovery sign-in use the same membership gate', () => {
  assert.equal(dealerSessionDestination(403, { rooftops: [] }), '/dealer/start');
  assert.equal(dealerSessionDestination(200, { platformAdmin: false, rooftops: [{ id: 'roof' }] }), '/dealer/inbox');
  assert.equal(dealerSessionDestination(200, { platformAdmin: true, rooftops: [] }), '/dealer/global');
  assert.equal(dealerSessionDestination(200, { platformAdmin: true, rooftops: [{ id: 'roof' }] }), '/dealer/inbox');
  assert.equal(dealerSessionDestination(401, null), null);
  assert.equal(dealerSessionDestination(500, { platformAdmin: true, rooftops: [] }), null);
});
