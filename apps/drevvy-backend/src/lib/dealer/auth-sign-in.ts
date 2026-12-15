import { dealerHomePath } from './dealer-home';

export const DEALER_OTP_LENGTH = 8;
export const DEALER_CODE_RESEND_SECONDS = 60;

export const DEALER_CODE_BUTTON = 'Email me a code';
export const DEALER_CODE_FIELD_LABEL = '8-digit code';
export const DEALER_CODE_PROMPT = 'Enter the 8-digit code we emailed you.';
export const DEALER_HELP_EMAIL = 'dustin@drevvy.com';
export const DEALER_DEALERSHIP_NOT_FOUND = "We couldn't find your dealership.";
export const DEALER_ACCESS_HELP = 'Ask your GM or owner for an invite, or set up your dealer desk. Need help? Email dustin@drevvy.com.';
export const DEALER_PASSWORD_REJECTED = 'Email or password is incorrect.';
export const DEALER_AUTH_LIMITED = 'Too many attempts. Try again later.';
export const DEALER_CODE_UNAVAILABLE = 'Drevvy could not email a sign-in code. Try again shortly.';
export const DEALER_SIGN_IN_UNAVAILABLE = 'Drevvy could not sign you in. Try again shortly.';
export const DEALER_CODE_MISMATCH = 'That code did not match.';
export const DEALER_PASSWORD_SAVED_RETRY = 'That code did not match. Request a new one and try again.';
export const DEALER_PASSWORD_WEAK = 'Choose a password that is harder to guess.';
export const DEALER_ACCESS_UNAVAILABLE = 'Signed in, but Drevvy could not load rooftop access.';

/** Existing dealers. Signup confirmation uses `signup` only on the start desk. */
export const DEALER_SIGN_IN_OTP_TYPES = ['email'] as const;
export const DEALER_SIGNUP_OTP_TYPES = ['email', 'signup'] as const;

export function isDealerEmailCode(value: string): boolean {
  return new RegExp(`^\\d{${DEALER_OTP_LENGTH}}$`).test(value.trim());
}

export function resendWaitSeconds(sentAtMs: number, nowMs: number, cooldownSeconds = DEALER_CODE_RESEND_SECONDS): number {
  if (!Number.isFinite(sentAtMs) || !Number.isFinite(nowMs)) return cooldownSeconds;
  const elapsed = Math.floor((nowMs - sentAtMs) / 1000);
  if (elapsed < 0) return cooldownSeconds;
  return Math.max(0, cooldownSeconds - elapsed);
}

/**
 * Same gate after a code, a password, or a recovery code.
 * 403 is an authenticated user with no rooftop and no platform-admin role.
 * null means the membership lookup failed and the desk must not open.
 */
export function dealerSessionDestination(
  status: number,
  body: { platformAdmin?: unknown; rooftops?: unknown; verificationStatus?: unknown } | null,
): '/dealer/start' | '/dealer/inbox' | '/dealer/global' | '/dealer/welcome' | null {
  if (status === 403) return '/dealer/start';
  if (status < 200 || status >= 300) return null;
  const verificationStatus = body?.verificationStatus;
  return dealerHomePath({
    platformAdmin: body?.platformAdmin === true,
    rooftops: Array.isArray(body?.rooftops) ? body.rooftops : [],
    verificationStatus: verificationStatus === 'pending' || verificationStatus === 'verified' || verificationStatus === 'rejected'
      ? verificationStatus
      : null,
  });
}

/** Map an Auth error code only. Never surface the provider message. */
export function dealerPasswordSaveMessage(errorCode: string | null | undefined): string {
  if (errorCode === 'weak_password') return DEALER_PASSWORD_WEAK;
  return DEALER_PASSWORD_SAVED_RETRY;
}

export function dealerCodeRequestMessage(status: number, errorCode: unknown, workEmailMessage: string): string {
  if (errorCode === 'work_email') return workEmailMessage;
  if (errorCode === 'dealership_not_found') return `${DEALER_DEALERSHIP_NOT_FOUND} ${DEALER_ACCESS_HELP}`;
  if (errorCode === 'invalid_email') return 'Enter a work email.';
  if (status === 429) return DEALER_AUTH_LIMITED;
  return DEALER_CODE_UNAVAILABLE;
}

export function dealerPasswordRequestMessage(status: number): string {
  if (status === 429) return DEALER_AUTH_LIMITED;
  if (status === 401) return DEALER_PASSWORD_REJECTED;
  return DEALER_SIGN_IN_UNAVAILABLE;
}
