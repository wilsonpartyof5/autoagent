/**
 * Dealer password rules checked before a password is saved.
 * Length is enforced here. A short denylist catches obvious weak choices.
 * Leaked-password coverage is the Supabase HaveIBeenPwned toggle; this
 * repo does not call that service.
 */

export const MIN_DEALER_PASSWORD_LENGTH = 10;
export const MAX_DEALER_PASSWORD_LENGTH = 72;

const WEAK_PASSWORDS = new Set([
  'password123',
  'password1234',
  'password12345',
  'passw0rd123',
  'qwerty12345',
  'qwertyuiop',
  '1234567890',
  '12345678901',
  'iloveyou123',
  'letmein1234',
  'welcome1234',
  'changeme123',
  'admin123456',
  'trustno1abc',
  'abc1234567',
  '1111111111',
  '0000000000',
]);

export function dealerPasswordProblem(password: string, email?: string | null): string | null {
  if (password.length < MIN_DEALER_PASSWORD_LENGTH) return 'Use at least 10 characters.';
  if (password.length > MAX_DEALER_PASSWORD_LENGTH) return 'Use 72 characters or fewer.';
  const lower = password.toLowerCase();
  if (WEAK_PASSWORDS.has(lower) || /^(.)\1+$/.test(password)) {
    return 'Choose a password that is harder to guess.';
  }
  const mailbox = email?.trim().toLowerCase() ?? '';
  const local = mailbox.split('@')[0] ?? '';
  if (mailbox && (lower === mailbox || (local.length >= MIN_DEALER_PASSWORD_LENGTH && lower === local))) {
    return 'Choose a password that is harder to guess.';
  }
  return null;
}
