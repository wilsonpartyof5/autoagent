/** Shopper-facing onboarding copy. Safe to import from client components. */

export const ONBOARDING_REDIRECT = '/dealer/inbox' as const;

export const ONBOARDING_MESSAGES = {
  signIn: 'Sign in with the 8-digit code we emailed you before opening a dealer desk.',
  verify: 'Verify your work email with the 8-digit code before opening a dealer desk.',
  workEmail: 'Use a dealership work email. Personal and free inboxes cannot open a dealer desk.',
  website: 'Enter the dealership website as a public http(s) address.',
  domain: 'The work email has to be on the dealership website domain.',
  claimed: 'This dealership already has an owner. Ask your GM or owner for an invite.',
  limited: 'Too many onboarding attempts. Try again later.',
  unavailable: 'Dealer onboarding is temporarily unavailable.',
  invalid: 'Check the dealership name and website.',
} as const;
