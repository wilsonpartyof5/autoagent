/**
 * Dealership website → registrable domain.
 * Matching is equality of the whole registrable host. Prefix and suffix
 * lookalikes (`evil-dealer.com`, `dealer.com.evil.com`) do not match.
 * This parser never fetches the URL.
 */

import { QA_EMAIL_DOMAIN } from './work-email';

const MULTI_PART_PUBLIC_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'ltd.uk', 'me.uk', 'net.uk', 'plc.uk', 'sch.uk',
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au', 'asn.au', 'id.au',
  'co.nz', 'net.nz', 'org.nz', 'govt.nz', 'ac.nz',
  'co.za', 'org.za', 'web.za', 'net.za',
  'com.br', 'net.br', 'org.br', 'gov.br',
  'com.mx', 'org.mx', 'gob.mx',
  'co.jp', 'or.jp', 'ne.jp', 'ac.jp', 'go.jp',
  'com.sg', 'net.sg', 'org.sg', 'edu.sg',
  'com.hk', 'org.hk', 'edu.hk',
  'co.in', 'net.in', 'org.in', 'gen.in', 'firm.in', 'ind.in',
  'com.tr', 'org.tr', 'net.tr', 'gen.tr',
  'co.kr', 'or.kr', 'ne.kr', 'go.kr',
  'com.tw', 'org.tw', 'net.tw',
  'com.cn', 'net.cn', 'org.cn', 'gov.cn',
  'com.ar', 'org.ar', 'net.ar',
  'co.il', 'org.il', 'net.il', 'ac.il',
  'com.my', 'net.my', 'org.my',
  'com.ph', 'net.ph', 'org.ph',
  'co.id', 'or.id', 'web.id', 'ac.id', 'go.id',
  'com.ng', 'org.ng', 'net.ng',
  'co.ke', 'or.ke', 'ne.ke', 'go.ke',
  'com.pe', 'org.pe', 'net.pe',
  'com.co', 'net.co', 'org.co',
  'com.ua', 'net.ua', 'org.ua',
  'co.th', 'or.th', 'ac.th', 'go.th',
  'com.vn', 'net.vn', 'org.vn',
  'com.pk', 'org.pk', 'net.pk',
  'com.eg', 'org.eg', 'net.eg',
  'com.sa', 'org.sa', 'net.sa',
  'co.ae', 'org.ae', 'net.ae',
]);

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
  const labels = host.split('.');
  if (labels.length < 2) return null;
  const lastTwo = labels.slice(-2).join('.');
  if (MULTI_PART_PUBLIC_SUFFIXES.has(lastTwo)) {
    if (labels.length < 3) return null;
    return labels.slice(-3).join('.');
  }
  return lastTwo;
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
