/**
 * Work-email gate for dealer self-serve.
 * The domain is the host after @, compared in full. A suffix such as
 * `gmail.com.evil.com` is not gmail, and `notmail.com` is not mail.com.
 */

export const QA_EMAIL_DOMAIN = 'qa.drevvy.com';
export const QA_DEALER_EMAIL = 'qa-dealer@qa.drevvy.com';
export const QA_DEALERSHIP_KEY = 'qa-drevvy';
export const QA_DEALERSHIP_NAME = 'Drevvy QA Dealership';
export const QA_CANONICAL_WEBSITE = 'https://qa.drevvy.com';

/** Phase 2A principal for the first verified rooftop claimant. */
export const SELF_SERVE_CLAIMANT_ROLE = 'owner' as const;

const PERSONAL_EMAIL_DOMAINS = [
  'gmail.com',
  'googlemail.com',
  'yahoo.com',
  'yahoo.co.uk',
  'yahoo.co.jp',
  'yahoo.co.in',
  'yahoo.co.nz',
  'yahoo.com.au',
  'yahoo.com.br',
  'yahoo.com.ar',
  'yahoo.com.mx',
  'yahoo.com.sg',
  'yahoo.com.hk',
  'yahoo.com.tw',
  'yahoo.ca',
  'yahoo.de',
  'yahoo.fr',
  'yahoo.it',
  'yahoo.es',
  'yahoo.ie',
  'yahoo.gr',
  'ymail.com',
  'rocketmail.com',
  'outlook.com',
  'outlook.co.uk',
  'hotmail.com',
  'hotmail.co.uk',
  'hotmail.fr',
  'hotmail.de',
  'live.com',
  'live.co.uk',
  'live.fr',
  'live.ca',
  'msn.com',
  'icloud.com',
  'me.com',
  'mac.com',
  'proton.me',
  'protonmail.com',
  'protonmail.ch',
  'pm.me',
  'tuta.com',
  'tuta.io',
  'tutanota.com',
  'tutanota.de',
  'keemail.me',
  'duck.com',
  'aol.com',
  'aim.com',
  'gmx.com',
  'gmx.net',
  'gmx.de',
  'gmx.at',
  'gmx.ch',
  'mail.com',
  'zoho.com',
  'fastmail.com',
  'fastmail.fm',
  'hey.com',
  'mailfence.com',
  'posteo.de',
  'mailbox.org',
  'disroot.org',
  'riseup.net',
  'startmail.com',
  'hushmail.com',
  'hush.com',
  'comcast.net',
  'xfinity.com',
  'att.net',
  'sbcglobal.net',
  'bellsouth.net',
  'pacbell.net',
  'swbell.net',
  'ameritech.net',
  'prodigy.net',
  'flash.net',
  'verizon.net',
  'cox.net',
  'charter.net',
  'earthlink.net',
  'mindspring.com',
  'roadrunner.com',
  'rr.com',
  'twc.com',
  'optonline.net',
  'frontier.com',
  'frontiernet.net',
  'centurylink.net',
  'centurytel.net',
  'q.com',
  'embarqmail.com',
  'windstream.net',
  'suddenlink.net',
  'mediacomcc.net',
  'cableone.net',
  'juno.com',
  'netzero.com',
  'netzero.net',
  'peoplepc.com',
  'cs.com',
  'compuserve.com',
  'rcn.com',
  'wowway.com',
  'btinternet.com',
  'btopenworld.com',
  'virginmedia.com',
  'blueyonder.co.uk',
  'talktalk.net',
  'sky.com',
  'ntlworld.com',
  'bigpond.com',
  'bigpond.net.au',
  'optusnet.com.au',
  'iinet.net.au',
  'rogers.com',
  'shaw.ca',
  'sympatico.ca',
  'bell.net',
  'telus.net',
  'web.de',
  't-online.de',
  'freenet.de',
  'arcor.de',
  'orange.fr',
  'wanadoo.fr',
  'free.fr',
  'sfr.fr',
  'laposte.net',
  'libero.it',
  'virgilio.it',
  'tin.it',
  'alice.it',
  'qq.com',
  '163.com',
  '126.com',
  'sina.com',
  'yeah.net',
  'foxmail.com',
  'naver.com',
  'daum.net',
  'hanmail.net',
  'yandex.com',
  'yandex.ru',
  'ya.ru',
  'mail.ru',
  'bk.ru',
  'inbox.ru',
  'list.ru',
  'rambler.ru',
  'rediffmail.com',
  'seznam.cz',
  'wp.pl',
  'o2.pl',
  'interia.pl',
  'uol.com.br',
  'bol.com.br',
] as const;

const DISPOSABLE_EMAIL_DOMAINS = [
  'mailinator.com',
  'mailinator.net',
  'mailinator.org',
  'guerrillamail.com',
  'guerrillamail.net',
  'guerrillamail.org',
  'guerrillamail.biz',
  'guerrillamail.de',
  'guerrillamail.info',
  'guerrillamailblock.com',
  'sharklasers.com',
  'grr.la',
  '10minutemail.com',
  '10minutemail.net',
  'tempmail.com',
  'tempmail.net',
  'temp-mail.org',
  'tempmailo.com',
  'throwawaymail.com',
  'throwaway.email',
  'yopmail.com',
  'yopmail.fr',
  'yopmail.net',
  'trashmail.com',
  'trashmail.de',
  'trashmail.net',
  'trashmail.me',
  'trashmail.io',
  'getnada.com',
  'nada.email',
  'dispostable.com',
  'maildrop.cc',
  'fakeinbox.com',
  'mailnesia.com',
  'mintemail.com',
  'mytemp.email',
  'tempail.com',
  'mohmal.com',
  'emailondeck.com',
  'mailcatch.com',
  'getairmail.com',
  'inboxkitten.com',
  'tmpmail.org',
  'tmpmail.net',
  'discard.email',
  'discardmail.com',
  'spamgourmet.com',
  'mailnull.com',
  'burnermail.io',
  'spam4.me',
  'moakt.com',
  'emailfake.com',
  'fakemail.net',
  'tempinbox.com',
  '33mail.com',
  'cool.fr.nf',
  'jetable.fr.nf',
] as const;

const BLOCKED_EMAIL_DOMAINS = new Set<string>([
  ...PERSONAL_EMAIL_DOMAINS,
  ...DISPOSABLE_EMAIL_DOMAINS,
]);

export function personalEmailDomains(): readonly string[] {
  return PERSONAL_EMAIL_DOMAINS;
}

export function disposableEmailDomains(): readonly string[] {
  return DISPOSABLE_EMAIL_DOMAINS;
}

/** Plain mailbox. Display-name wrappers are rejected so a body cannot smuggle one. */
export function plainMailbox(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  if (!email || email.length > 320 || /\s/.test(email)) return null;
  const at = email.indexOf('@');
  if (at <= 0 || at !== email.lastIndexOf('@')) return null;
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  if (!local || local.length > 64 || !domain) return null;
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return null;
  if (!/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/.test(local)) return null;
  return `${local}@${domain}`;
}

/**
 * Identity comparison only. Drops a +tag the way the auth rate-limit key does.
 * The address stored and sent to Auth keeps the tag.
 */
export function mailboxKey(value: string | null | undefined): string | null {
  const email = plainMailbox(value);
  if (!email) return null;
  const at = email.lastIndexOf('@');
  const local = email.slice(0, at);
  const plus = local.indexOf('+');
  const bare = plus >= 0 ? local.slice(0, plus) : local;
  if (!bare) return null;
  return `${bare}@${email.slice(at + 1)}`;
}

export function emailDomain(value: string | null | undefined): string | null {
  const email = plainMailbox(value);
  if (!email) return null;
  return email.slice(email.lastIndexOf('@') + 1);
}

/**
 * Domain of a Telnyx-style mailbox, including `Name <user@host>`.
 * Comparison is the full host, never a suffix.
 */
export function mailboxDomain(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  if (!trimmed || trimmed.length > 400) return null;
  const wrapped = trimmed.match(/<([^<>\s]+)>/);
  const candidate = wrapped?.[1] ?? trimmed;
  return emailDomain(candidate);
}

export function isQaDrevvyDomain(domain: string | null | undefined): boolean {
  return (domain ?? '').trim().toLowerCase() === QA_EMAIL_DOMAIN;
}

export function isQaDrevvyEmail(value: string | null | undefined): boolean {
  return isQaDrevvyDomain(emailDomain(value));
}

export function isBlockedEmailDomain(domain: string | null | undefined): boolean {
  const host = (domain ?? '').trim().toLowerCase().replace(/\.$/, '');
  if (!host || host.includes('@') || host.includes(' ')) return false;
  if (BLOCKED_EMAIL_DOMAINS.has(host)) return true;
  for (const blocked of BLOCKED_EMAIL_DOMAINS) {
    if (host.endsWith(`.${blocked}`)) return true;
  }
  return false;
}

const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** DNS hostname. Underscores and single-label hosts are rejected. */
export function isMailHost(domain: string | null | undefined): boolean {
  const host = (domain ?? '').trim().toLowerCase().replace(/\.$/, '');
  const labels = host.split('.');
  if (labels.length < 2 || labels.length > 10) return false;
  return labels.every((label) => HOST_LABEL.test(label));
}

export function isBlockedPersonalEmail(value: string | null | undefined): boolean {
  return isBlockedEmailDomain(emailDomain(value));
}
