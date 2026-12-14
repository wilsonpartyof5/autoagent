/**
 * Password sign-in stays off until DW sets this server env var.
 * The Password Verification Attempt hook is Team and Enterprise only, so
 * the desk must not offer passwords before that hook and the Auth password
 * settings are live. Unset, empty, or any other value keeps the UI and the
 * password routes closed. Do not prefix this name with NEXT_PUBLIC_.
 */
export const DEALER_PASSWORD_SIGN_IN_ENV = 'DREVVY_DEALER_PASSWORD_SIGN_IN';

export function dealerPasswordSignInEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[DEALER_PASSWORD_SIGN_IN_ENV] === 'enabled';
}
