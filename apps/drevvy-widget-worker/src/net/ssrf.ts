import { lookup } from 'node:dns/promises';

/**
 * Outbound URL guard for dealer-site fetches.
 * Dealer pages are http or https on a public host. Every hop is checked again
 * after DNS, redirects are not followed blindly, and the body is capped.
 */

export const MAX_RESPONSE_BYTES = 1_500_000;
export const MAX_REDIRECTS = 5;
const DNS_TIMEOUT_MS = 5_000;

const BLOCKED_HOSTS = new Set([
  'localhost',
  'metadata.google.internal',
  'metadata.goog',
]);

export class SsrfError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SsrfError';
  }
}

export type HostLookup = (hostname: string) => Promise<string[]>;

export function normalizeHostname(hostname: string): string {
  let value = hostname.trim().toLowerCase();
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1);
  if (value.endsWith('.')) value = value.slice(0, -1);
  return value;
}

export function isBlockedAddress(address: string): boolean {
  const name = normalizeHostname(address);
  const v4 = classifyIPv4(name);
  if (v4 === 'blocked') return true;
  if (v4 === 'public') return false;
  if (!name.includes(':')) return false;
  const groups = parseIPv6(name);
  if (!groups) return true;
  return isBlockedIPv6(groups);
}

export function isBlockedHostname(hostname: string): boolean {
  const name = normalizeHostname(hostname);
  if (!name || BLOCKED_HOSTS.has(name) || name.endsWith('.localhost') || name.endsWith('.google.internal')) {
    return true;
  }
  return isBlockedAddress(name);
}

/** http(s) and ws(s) only. Credentials and non-public hosts are rejected. */
export function assertNetworkTarget(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SsrfError('URL is not allowed.');
  }
  const protocol = url.protocol;
  if (protocol !== 'https:' && protocol !== 'http:' && protocol !== 'wss:' && protocol !== 'ws:') {
    throw new SsrfError('URL scheme is not allowed.');
  }
  if (url.username || url.password) throw new SsrfError('URL credentials are not allowed.');
  if (!url.hostname) throw new SsrfError('URL host is not allowed.');
  url.hash = '';
  if (isBlockedHostname(url.hostname)) throw new SsrfError('Host is not public.');
  return url;
}

/** Dealer page fetches: https, or http when the dealer site still serves it. */
export function assertPageFetchUrl(raw: string): URL {
  const url = assertNetworkTarget(raw);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new SsrfError('URL scheme is not allowed.');
  }
  return url;
}

export function assertPublicHostname(hostname: string): void {
  if (isBlockedHostname(hostname)) throw new SsrfError('Host is not public.');
}

export async function defaultLookup(hostname: string): Promise<string[]> {
  const records = await lookup(hostname, { all: true, verbatim: true });
  return records.map((record) => record.address);
}

export async function assertPublicResolution(
  hostname: string,
  lookupFn: HostLookup = defaultLookup,
): Promise<void> {
  const name = normalizeHostname(hostname);
  if (isBlockedHostname(name)) throw new SsrfError('Host is not public.');
  if (classifyIPv4(name) === 'public' || (name.includes(':') && !isBlockedAddress(name))) {
    return;
  }
  let addresses: string[];
  try {
    addresses = await withTimeout(lookupFn(name), DNS_TIMEOUT_MS);
  } catch (error) {
    if (error instanceof SsrfError) throw error;
    throw new SsrfError('Host did not resolve to a public address.');
  }
  if (addresses.length === 0 || addresses.some((address) => isBlockedAddress(address))) {
    throw new SsrfError('Host is not public.');
  }
}

const PASSTHROUGH_PROTOCOLS = new Set(['data:', 'blob:', 'about:']);

/** Browser subresources: allow data/blob/about, and public http(s)/ws(s) only. */
export async function outboundUrlAllowed(
  raw: string,
  lookupFn: HostLookup = defaultLookup,
): Promise<boolean> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (PASSTHROUGH_PROTOCOLS.has(url.protocol)) return true;
  try {
    const target = assertNetworkTarget(raw);
    await assertPublicResolution(target.hostname, lookupFn);
    return true;
  } catch {
    return false;
  }
}

export type PublicFetchResult = {
  finalUrl: string;
  status: number;
  text: string;
};

export async function fetchPublicText(
  rawUrl: string,
  options: {
    timeoutMs: number;
    headers?: Record<string, string>;
    lookup?: HostLookup;
    fetchImpl?: typeof fetch;
    maxBytes?: number;
    maxRedirects?: number;
  },
): Promise<PublicFetchResult> {
  const lookupFn = options.lookup ?? defaultLookup;
  const fetchImpl = options.fetchImpl ?? fetch;
  const maxBytes = options.maxBytes ?? MAX_RESPONSE_BYTES;
  const maxRedirects = options.maxRedirects ?? MAX_REDIRECTS;
  let current = assertPageFetchUrl(rawUrl);

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    await assertPublicResolution(current.hostname, lookupFn);
    const timer = timeoutSignal(options.timeoutMs);
    let response: Response;
    try {
      response = await fetchImpl(current.toString(), {
        method: 'GET',
        redirect: 'manual',
        credentials: 'omit',
        signal: timer.signal,
        headers: options.headers,
      });
    } finally {
      timer.cancel();
    }
    if (!isRedirect(response.status)) {
      const text = await readCapped(response, maxBytes);
      return { finalUrl: current.toString(), status: response.status, text };
    }
    await cancelBody(response);
    if (hop === maxRedirects) break;
    const location = response.headers.get('location');
    if (!location) throw new SsrfError('Redirect is missing a location.');
    current = assertPageFetchUrl(new URL(location, current).toString());
  }
  throw new SsrfError('Too many redirects.');
}

function isRedirect(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

async function cancelBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

async function readCapped(response: Response, maxBytes: number): Promise<string> {
  const advertised = response.headers.get('content-length');
  if (advertised !== null) {
    if (!/^\d+$/.test(advertised) || Number(advertised) > maxBytes) {
      await cancelBody(response);
      throw new SsrfError('Response exceeds the size cap.');
    }
  }
  const body = response.body;
  if (!body) return '';
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const room = maxBytes - total;
      if (value.byteLength > room) {
        chunks.push(value.subarray(0, room));
        total += room;
        await reader.cancel().catch(() => undefined);
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(merged);
}

function timeoutSignal(ms: number): { signal: AbortSignal; cancel: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  if (typeof timer.unref === 'function') timer.unref();
  return {
    signal: controller.signal,
    cancel: () => clearTimeout(timer),
  };
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => reject(new SsrfError('Host did not resolve to a public address.')), ms);
    work.then(
      (value) => {
        if (timer) clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        if (timer) clearTimeout(timer);
        reject(error);
      },
    );
  });
}

type IPv4Class = 'public' | 'blocked' | 'no';

function classifyIPv4(value: string): IPv4Class {
  const parts = value.split('.');
  if (parts.length !== 4) return 'no';
  if (!parts.every((part) => /^\d{1,3}$/.test(part))) return 'no';
  if (parts.some((part) => part.length > 1 && part.startsWith('0'))) return 'blocked';
  const octets = parts.map((part) => Number(part));
  if (octets.some((octet) => octet > 255)) return 'blocked';
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return 'blocked';
  if (a === 169 && b === 254) return 'blocked';
  if (a === 172 && b >= 16 && b <= 31) return 'blocked';
  if (a === 192 && b === 168) return 'blocked';
  if (a === 100 && b >= 64 && b <= 127) return 'blocked';
  return 'public';
}

function isBlockedIPv6(groups: number[]): boolean {
  const zero = groups.every((group) => group === 0);
  if (zero) return true;
  const loopback = groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1;
  if (loopback) return true;
  const mapped = groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff;
  if (mapped) return true;
  if ((groups[0] & 0xffc0) === 0xfe80) return true;
  if ((groups[0] & 0xfe00) === 0xfc00) return true;
  return false;
}

function parseIPv6(value: string): number[] | null {
  if (value.includes('%')) return null;
  let input = value;
  const dotted = input.match(/^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (dotted) {
    const tail = classifyIPv4(dotted[2]);
    if (tail !== 'public' && tail !== 'blocked') return null;
    const octets = dotted[2].split('.').map((part) => Number(part));
    if (octets.some((octet) => octet > 255)) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    input = `${dotted[1]}${hi}:${lo}`;
  }
  const halves = input.split('::');
  if (halves.length > 2) return null;
  const left = parseIPv6Side(halves[0] ?? '');
  if (!left) return null;
  if (halves.length === 1) {
    if (left.length !== 8) return null;
    return left.map((group) => parseInt(group, 16));
  }
  const right = parseIPv6Side(halves[1] ?? '');
  if (!right) return null;
  if (left.length + right.length > 7) return null;
  const missing = 8 - left.length - right.length;
  const groups = [...left, ...Array.from({ length: missing }, () => '0'), ...right];
  if (groups.length !== 8) return null;
  return groups.map((group) => parseInt(group, 16));
}

function parseIPv6Side(side: string): string[] | null {
  if (side === '') return [];
  const groups = side.split(':');
  if (groups.some((group) => !/^[0-9a-f]{1,4}$/i.test(group))) return null;
  return groups;
}
