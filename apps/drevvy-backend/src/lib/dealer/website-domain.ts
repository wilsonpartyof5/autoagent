/**
 * Dealership website → registrable domain, using the Public Suffix List.
 * Private suffixes (github.io, vercel.app, myshopify.com, …) and other
 * shared-platform hosts are rejected, so a mailbox on the platform apex
 * cannot claim a tenant host. Prefix and suffix lookalikes
 * (`evil-dealer.com`, `dealer.com.evil.com`) do not match.
 * This parser never fetches the URL.
 */

import { parse } from 'tldts';

import { QA_EMAIL_DOMAIN } from './work-email';

/**
 * Hosts that are a shared platform even when the PSL marks the parent as a
 * public suffix (`blogspot.co.uk`, `squarespace.com`).
 */
const SHARED_PLATFORM_SUFFIXES = [
  'github.io',
  'gitlab.io',
  'vercel.app',
  'wixsite.com',
  'myshopify.com',
  'blogspot.com',
  'blogspot.co.uk',
  'netlify.app',
  'pages.dev',
  'herokuapp.com',
  'squarespace.com',
  'square.site',
  'web.app',
  'firebaseapp.com',
  'azurewebsites.net',
  'cloudfront.net',
  'amazonaws.com',
  'onrender.com',
  'fly.dev',
  'workers.dev',
  'webflow.io',
  'notion.site',
  'framer.app',
  'godaddysites.com',
  'weebly.com',
  'carrd.co',
] as const;

const BLOCKED_EXACT_HOSTS = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal',
  'metadata.google',
  'instance-data',
]);

const BLOCKED_HOST_SUFFIXES = [
  '.local',
  '.internal',
  '.localhost',
  '.localdomain',
  '.intranet',
  '.lan',
  '.home',
  '.corp',
];

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export type DealershipWebsite = {
  host: string;
  registrableDomain: string;
  canonicalUrl: string;
};

export function normalizeDealershipWebsite(raw: string | null | undefined): DealershipWebsite | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 300) return null;
  if (/[\s\\@]|[^\x21-\x7e]/.test(trimmed)) return null;
  if (trimmed.startsWith('//')) return null;

  let candidate = trimmed;
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(trimmed);
  if (scheme) {
    const protocol = scheme[1].toLowerCase();
    if (protocol !== 'http' && protocol !== 'https') return null;
  } else if (trimmed.includes(':')) {
    return null;
  } else {
    candidate = `https://${trimmed}`;
  }

  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  if (url.port && !/^\d+$/.test(url.port)) return null;

  const host = publicHostname(url.hostname);
  if (!host) return null;
  const registrableDomain = registrableHost(host);
  if (!registrableDomain) return null;
  return {
    host,
    registrableDomain,
    canonicalUrl: `https://${registrableDomain}`,
  };
}

export function registrableDomainOfWebsite(raw: string | null | undefined): string | null {
  return normalizeDealershipWebsite(raw)?.registrableDomain ?? null;
}

/** True only when both hosts are the same registrable domain. */
export function sameRegistrableDomain(left: string | null | undefined, right: string | null | undefined): boolean {
  if (!left || !right) return false;
  return left.toLowerCase() === right.toLowerCase();
}

/**
 * `qa.drevvy.com` is a host, not a separate public suffix. Its registrable
 * domain is `drevvy.com`, so the reserved QA site is matched on the full host.
 */
export function isQaDrevvyWebsite(raw: string | null | undefined): boolean {
  const website = normalizeDealershipWebsite(raw);
  if (!website) return false;
  return website.host === QA_EMAIL_DOMAIN || website.host.endsWith(`.${QA_EMAIL_DOMAIN}`);
}

function publicHostname(raw: string): string | null {
  let host = raw.trim().toLowerCase();
  if (!host || host.length > 253) return null;
  if (host.startsWith('[') || host.endsWith(']')) return null;
  if (host.includes(':')) return null;
  if (host.endsWith('.')) host = host.slice(0, -1);
  if (host.startsWith('www.')) host = host.slice(4);
  if (!host || host.startsWith('.') || host.endsWith('.')) return null;
  if (BLOCKED_EXACT_HOSTS.has(host)) return null;
  if (BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) return null;
  if (isIpLiteral(host)) return null;

  const labels = host.split('.');
  if (labels.length < 2 || labels.length > 10) return null;
  if (labels.some((label) => !LABEL.test(label))) return null;
  if (labels.every((label) => /^\d+$/.test(label))) return null;
  const tld = labels[labels.length - 1] ?? '';
  if (!/^[a-z]{2,24}$/.test(tld)) return null;
  return host;
}

function registrableHost(host: string): string | null {
  const parsed = parse(host, { allowPrivateDomains: true, detectIp: true });
  if (parsed.isIp || parsed.isPrivate) return null;
  const domain = parsed.domain?.toLowerCase() ?? null;
  const suffix = parsed.publicSuffix?.toLowerCase() ?? null;
  if (!domain || !domain.includes('.')) return null;
  if (isSharedPlatform(host, domain, suffix)) return null;
  return domain;
}

function isSharedPlatform(host: string, domain: string, suffix: string | null): boolean {
  return SHARED_PLATFORM_SUFFIXES.some((platform) => (
    hostIsUnder(host, platform)
    || hostIsUnder(domain, platform)
    || (suffix !== null && hostIsUnder(suffix, platform))
  ));
}

function hostIsUnder(host: string, suffix: string): boolean {
  return host === suffix || host.endsWith(`.${suffix}`);
}

function isIpLiteral(host: string): boolean {
  if (/^\d+$/.test(host)) return true;
  if (/^0x[0-9a-f]+$/i.test(host)) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!v4) return false;
  return v4.slice(1).every((part) => {
    const value = Number(part);
    return Number.isInteger(value) && value >= 0 && value <= 255;
  });
}
