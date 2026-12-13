import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';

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

/**
 * Resolve once and return only addresses that were checked.
 * Callers pin these on the connection so a later DNS answer cannot swap in a private target.
 */
export async function resolvePublicAddresses(
  hostname: string,
  lookupFn: HostLookup = defaultLookup,
): Promise<string[]> {
  const name = normalizeHostname(hostname);
  if (isBlockedHostname(name)) throw new SsrfError('Host is not public.');
  if (classifyIPv4(name) === 'public' || (name.includes(':') && !isBlockedAddress(name))) {
    return [name];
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
  return addresses;
}

export async function assertPublicResolution(
  hostname: string,
  lookupFn: HostLookup = defaultLookup,
): Promise<void> {
  await resolvePublicAddresses(hostname, lookupFn);
}

/** URL and resolved addresses must both be public before a connection is opened. */
export async function assertPublicUrl(
  raw: string,
  lookupFn: HostLookup = defaultLookup,
): Promise<URL> {
  const url = assertNetworkTarget(raw);
  await assertPublicResolution(url.hostname, lookupFn);
  return url;
}

/** DNS callback that always returns the already vetted addresses. */
export function createPinnedLookup(addresses: readonly string[]): LookupFunction {
  const records = addresses.map((address) => ({
    address,
    family: address.includes(':') ? 6 as const : 4 as const,
  }));
  return (_hostname, options, callback) => {
    if (records.length === 0) {
      const error = Object.assign(new Error('Host is not public.'), { code: 'ENOTFOUND' });
      callback(error, '', 0);
      return;
    }
    if (options.all) {
      callback(null, records.map((record) => ({ address: record.address, family: record.family })));
      return;
    }
    const first = records[0];
    callback(null, first.address, first.family);
  };
}

type PinnedDispatchOptions = {
  path: string;
  origin: string;
  method: string;
  headers?: unknown;
};

type PinnedDispatchHandler = {
  onConnect: (abort: (reason?: unknown) => void) => void;
  onHeaders: (
    status: number,
    rawHeaders: Buffer[],
    resume: () => void,
    statusText: string,
  ) => boolean | void;
  onData: (chunk: Buffer) => boolean | void;
  onComplete: (trailers?: unknown) => void;
  onError: (error: Error) => void;
};

export type PinnedDispatcher = {
  lookup: LookupFunction;
  dispatch: (options: PinnedDispatchOptions, handler: PinnedDispatchHandler) => boolean;
  close: () => Promise<void>;
  destroy: () => Promise<void>;
};

/**
 * Dispatcher for Node's built-in fetch (undici).
 * The socket uses the vetted addresses. The request-target is the raw path:
 * joining that path onto the origin with `new URL` treats `//host` as a new host,
 * and Node then dials an IP literal without calling lookup.
 */
export function createPinnedDispatcher(addresses: readonly string[]): PinnedDispatcher {
  const pinnedLookup = createPinnedLookup(addresses);
  const vetted = new Set(addresses.map((address) => normalizeHostname(address)));
  return {
    lookup: pinnedLookup,
    close: () => Promise.resolve(),
    destroy: () => Promise.resolve(),
    dispatch(options, handler) {
      let settled = false;
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        handler.onError(error);
      };
      let originUrl: URL;
      let requestPath: string;
      try {
        requestPath = vettedRequestPath(options.path);
        originUrl = new URL(options.origin);
      } catch (error) {
        handler.onError(error instanceof Error ? error : new Error('URL is not allowed.'));
        return true;
      }
      const hostname = normalizeHostname(originUrl.hostname);
      if (
        originUrl.username
        || originUrl.password
        || (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:')
        || !hostname
        || addresses.length === 0
        || (isIP(hostname) !== 0 && !vetted.has(hostname))
      ) {
        fail(new SsrfError('Host is not public.'));
        return true;
      }
      const headers = headersForPinnedRequest(options.headers);
      headers.host = originUrl.host;
      const requestOptions = {
        protocol: originUrl.protocol,
        hostname,
        port: originUrl.port ? Number(originUrl.port) : undefined,
        method: options.method,
        path: requestPath,
        headers,
        lookup: pinnedLookup,
        agent: false as const,
        setHost: false,
      };
      const req = originUrl.protocol === 'https:'
        ? httpsRequest({
          ...requestOptions,
          ...(isIP(hostname) === 0 ? { servername: hostname } : {}),
        })
        : httpRequest(requestOptions);
      handler.onConnect((reason) => {
        const error = reason instanceof Error
          ? reason
          : new DOMException('The operation was aborted.', 'AbortError');
        req.destroy(error);
      });
      req.on('error', (error) => fail(error));
      req.on('response', (res) => {
        const rawHeaders: Buffer[] = [];
        for (let index = 0; index < res.rawHeaders.length; index += 1) {
          rawHeaders.push(Buffer.from(res.rawHeaders[index], 'latin1'));
        }
        try {
          handler.onHeaders(res.statusCode ?? 0, rawHeaders, () => res.resume(), res.statusMessage ?? '');
        } catch (error) {
          fail(error instanceof Error ? error : new Error('Response headers failed.'));
          res.destroy();
          return;
        }
        res.on('data', (chunk: Buffer) => {
          if (settled) return;
          try {
            if (handler.onData(chunk) === false) res.pause();
          } catch (error) {
            fail(error instanceof Error ? error : new Error('Response body failed.'));
            res.destroy();
          }
        });
        res.on('end', () => {
          if (settled) return;
          settled = true;
          handler.onComplete([]);
        });
        res.on('error', (error) => fail(error));
      });
      try {
        req.end();
      } catch (error) {
        fail(error instanceof Error ? error : new Error('Request failed.'));
      }
      return true;
    },
  };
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
    const addresses = await resolvePublicAddresses(current.hostname, lookupFn);
    const timer = timeoutSignal(options.timeoutMs);
    try {
      const response = await fetchImpl(current.toString(), {
        method: 'GET',
        redirect: 'manual',
        credentials: 'omit',
        signal: timer.signal,
        headers: options.headers,
        dispatcher: createPinnedDispatcher(addresses),
      } as unknown as Parameters<typeof fetch>[1]);
      if (!isRedirect(response.status)) {
        const text = await readCapped(response, maxBytes, timer.signal);
        return { finalUrl: current.toString(), status: response.status, text };
      }
      await cancelBody(response);
      if (hop === maxRedirects) break;
      const location = response.headers.get('location');
      if (!location) throw new SsrfError('Redirect is missing a location.');
      current = assertPageFetchUrl(new URL(location, current).toString());
    } finally {
      timer.cancel();
    }
  }
  throw new SsrfError('Too many redirects.');
}

export type FetchPauseDecision = 'continue-request' | 'continue-response' | 'fail';

/**
 * Allow or fail one request URL, or one redirect Location.
 * Playwright 1.49 does not deliver later hops to page.route, so a 3xx must not
 * be handed back to Chromium. Callers follow the chain themselves.
 */
export async function guardFetchPause(
  event: {
    request: { url: string };
    responseStatusCode?: number;
    responseHeaders?: Array<{ name: string; value: string }>;
  },
  lookupFn: HostLookup = defaultLookup,
): Promise<FetchPauseDecision> {
  if (event.responseStatusCode === undefined) {
    return (await outboundUrlAllowed(event.request.url, lookupFn)) ? 'continue-request' : 'fail';
  }
  if (!isRedirect(event.responseStatusCode)) return 'continue-response';
  const location = headerValue(event.responseHeaders, 'location');
  if (!location) return 'fail';
  let next: string;
  try {
    next = new URL(location, event.request.url).toString();
  } catch {
    return 'fail';
  }
  return (await outboundUrlAllowed(next, lookupFn)) ? 'continue-response' : 'fail';
}

function isRedirect(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

async function cancelBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

async function readCapped(response: Response, maxBytes: number, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) throw abortError(signal);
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
  let stopReader = false;
  try {
    while (total < maxBytes) {
      const { done, value } = await readOrAbort(reader, signal);
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const room = maxBytes - total;
      if (value.byteLength > room) {
        chunks.push(value.subarray(0, room));
        total += room;
        stopReader = true;
        break;
      }
      chunks.push(value);
      total += value.byteLength;
      if (total >= maxBytes) {
        stopReader = true;
        break;
      }
    }
  } finally {
    if (stopReader || signal?.aborted) await reader.cancel().catch(() => undefined);
    try {
      reader.releaseLock();
    } catch {
      // cancel already dropped the reader.
    }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(merged);
}

function abortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  return new DOMException('The operation was aborted.', 'AbortError');
}

function readOrAbort(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal?: AbortSignal,
): ReturnType<ReadableStreamDefaultReader<Uint8Array>['read']> {
  if (!signal) return reader.read();
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    const pending = reader.read();
    const onAbort = () => {
      reader.cancel().catch(() => undefined);
      reject(abortError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    pending.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        if (signal.aborted) reject(abortError(signal));
        else resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function headerValue(
  headers: Array<{ name: string; value: string }> | undefined,
  name: string,
): string | null {
  if (!headers) return null;
  const found = headers.find((header) => header.name.toLowerCase() === name);
  const value = found?.value.trim();
  return value ? value : null;
}

function vettedRequestPath(path: unknown): string {
  if (typeof path !== 'string' || !path.startsWith('/') || path.includes('\r') || path.includes('\n')) {
    throw new SsrfError('URL is not allowed.');
  }
  return path;
}

function headersForPinnedRequest(headers: unknown): Record<string, string> {
  const out: Record<string, string> = { connection: 'close' };
  if (Array.isArray(headers)) {
    for (const entry of headers) {
      if (!Array.isArray(entry) || entry.length < 2) continue;
      const key = String(entry[0]);
      if (key.toLowerCase() === 'host' || key.toLowerCase() === 'connection') continue;
      out[key] = String(entry[1]);
    }
    return out;
  }
  if (headers && typeof headers === 'object') {
    for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
      if (key.toLowerCase() === 'host' || key.toLowerCase() === 'connection') continue;
      if (typeof value === 'string') out[key] = value;
    }
  }
  return out;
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
  // 192.0.0.0/24 IETF protocol assignments.
  if (a === 192 && b === 0 && octets[2] === 0) return 'blocked';
  // 198.18.0.0/15 benchmarking.
  if (a === 198 && (b === 18 || b === 19)) return 'blocked';
  if (a >= 224 && a <= 239) return 'blocked';
  if (a >= 240) return 'blocked';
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
  // Deprecated IPv4-compatible addresses (::/96), including embedded private IPv4.
  if (groups.slice(0, 6).every((group) => group === 0)) return true;
  // NAT64 well-known prefix 64:ff9b::/96.
  if (
    groups[0] === 0x64
    && groups[1] === 0xff9b
    && groups[2] === 0
    && groups[3] === 0
    && groups[4] === 0
    && groups[5] === 0
  ) return true;
  // 6to4 2002::/16.
  if (groups[0] === 0x2002) return true;
  // ff00::/8 multicast.
  if ((groups[0] & 0xff00) === 0xff00) return true;
  // fec0::/10 deprecated site-local.
  if ((groups[0] & 0xffc0) === 0xfec0) return true;
  // 2001::/32 Teredo.
  if (groups[0] === 0x2001 && groups[1] === 0) return true;
  // 64:ff9b:1::/48 local-use NAT64 (RFC 8215).
  if (groups[0] === 0x64 && groups[1] === 0xff9b && groups[2] === 1) return true;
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
