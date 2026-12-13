import { createHash } from 'node:crypto';

import { getVehicleDetailMcp } from '@/lib/marketcheck/mcp-adapter';
import { toClientPhotoUrl } from '@/lib/marketcheck/photos';
import { payloadContainsSecret, redactSecrets } from '@/lib/marketcheck/secrets';
import { DISCOVER_DAY_MS, DISCOVER_MINUTE_MS } from '@/lib/public-discover/constants';
import type { RateLimitStore } from '@/lib/public-discover/rate-limit';

import { takeDurableLimits, type DurableWindow } from './durable-rate-limit';

/**
 * Live primary photo for a shopper deal.
 *
 * MarketCheck listing detail is read when the deal list or deal is read.
 * The URL is not written to shopper_deals or vehicle_snapshot, and it is
 * not cached. A missing key, timeout, rate limit, or unsafe URL is
 * `photoUrl: null`. That miss does not fail the deal read.
 *
 * Each live lookup spends a durable per-shopper minute bucket, a per-shopper
 * day bucket, and a global day bucket. A full bucket or a down limiter skips
 * MarketCheck and leaves photoUrl null. The deal response still succeeds.
 */

/** Open deals on a list that may call MarketCheck. Later rows stay null. */
export const DEAL_PHOTO_LIST_CAP = 8;
/** Paid listing reads for one shopper in one minute. */
export const DEAL_PHOTO_USER_PER_MINUTE = 20;
/** Paid listing reads for one shopper in one day. */
export const DEAL_PHOTO_USER_PER_DAY = 100;
/** Paid listing reads for every shopper in one day. */
export const DEAL_PHOTO_GLOBAL_PER_DAY = 2_000;
/** At most this many listing reads run at once on one request. */
export const DEAL_PHOTO_LOOKUP_CONCURRENCY = 4;
/** Bound a slow MarketCheck read so the deal response is not held open. */
export const DEAL_PHOTO_LOOKUP_TIMEOUT_MS = 3_000;

export type DealPhotoSubject = {
  listingId: string;
  status?: string;
  endState?: string;
  vin?: string | null;
  vehicle?: { vin?: string | null } | null;
};

export type DealPhotoLookup = (
  listingId: string,
  vin: string | null,
) => Promise<unknown | null>;

export type DealPhotoReadMode = 'list' | 'detail';

/** Test double for the durable photo buckets. `'allow'` may call MarketCheck. */
export type DealPhotoLimiter = (input: {
  userId: string;
  listingId: string;
}) => Promise<'allow' | 'block'>;

export type DealPhotoReadOptions = {
  lookup?: DealPhotoLookup;
  /** List reads skip closed deals and stop after DEAL_PHOTO_LIST_CAP lookups. */
  mode?: DealPhotoReadMode;
  cap?: number;
  concurrency?: number;
  timeoutMs?: number;
  /** Shopper id. Production passes this so the durable buckets run before MarketCheck. */
  subject?: string;
  /** Replaces takeDurableLimits. Tests use this to simulate a block or a thrown limiter. */
  limit?: DealPhotoLimiter;
  nowMs?: number;
  store?: RateLimitStore;
  env?: NodeJS.ProcessEnv;
};

type PhotoGroup = {
  listingId: string;
  vin: string | null;
};

const BUCKET_MIN = 8;
const BUCKET_MAX = 180;

function subjectKey(userId: string): string {
  return createHash('sha256').update(userId).digest('hex');
}

/** Per-shopper minute, per-shopper day, then the global day cap. The id is hashed. */
export function dealPhotoLimitWindows(userId: string): DurableWindow[] {
  const user = subjectKey(userId);
  return [
    { bucket: `mc:photo:u:${user}:m`, windowMs: DISCOVER_MINUTE_MS, limit: DEAL_PHOTO_USER_PER_MINUTE },
    { bucket: `mc:photo:u:${user}:d`, windowMs: DISCOVER_DAY_MS, limit: DEAL_PHOTO_USER_PER_DAY },
    { bucket: 'mc:photo:global:d', windowMs: DISCOVER_DAY_MS, limit: DEAL_PHOTO_GLOBAL_PER_DAY },
  ];
}

/**
 * Same live listing read saved cars use. No key, or any MarketCheck
 * failure, is a missing photo. Listing detail is not stored.
 */
export async function liveMarketCheckDealPhoto(
  listingId: string,
  vin: string | null,
): Promise<unknown | null> {
  if (!(process.env.MARKETCHECK_API_KEY ?? '').trim()) return null;
  try {
    return await getVehicleDetailMcp(listingId, vin ?? undefined, ['listing']);
  } catch (error) {
    logPhotoFailure(listingId, error);
    return null;
  }
}

/**
 * First photo the shopper may see. Only an HTTPS URL accepted by
 * `toClientPhotoUrl` is returned. HTTP, secrets, and placeholders are null.
 */
export function safeDealPhotoUrl(raw: unknown): string | null {
  for (const candidate of photoCandidates(raw)) {
    const safe = httpsClientPhoto(candidate);
    if (safe) return safe;
  }
  return null;
}

export async function enrichShopperDealReads<T extends DealPhotoSubject>(
  deals: readonly T[],
  options: DealPhotoReadOptions = {},
): Promise<Array<T & { photoUrl: string | null }>> {
  try {
    return await attachDealPhotos(deals, options);
  } catch (error) {
    logPhotoFailure('batch', error);
    return deals.map((deal) => ({ ...deal, photoUrl: null }));
  }
}

async function attachDealPhotos<T extends DealPhotoSubject>(
  deals: readonly T[],
  options: DealPhotoReadOptions,
): Promise<Array<T & { photoUrl: string | null }>> {
  const mode = options.mode ?? 'list';
  const cap = Math.max(0, options.cap ?? DEAL_PHOTO_LIST_CAP);
  const concurrency = options.concurrency ?? DEAL_PHOTO_LOOKUP_CONCURRENCY;
  const timeoutMs = options.timeoutMs ?? DEAL_PHOTO_LOOKUP_TIMEOUT_MS;
  const lookup = options.lookup ?? liveMarketCheckDealPhoto;

  const groupOf = new Array<number>(deals.length).fill(-1);
  const groups: PhotoGroup[] = [];
  const parent: number[] = [];
  const listingGroup = new Map<string, number>();
  const vinGroup = new Map<string, number>();

  const find = (id: number): number => {
    let current = id;
    while (parent[current] !== current) {
      const next = parent[current];
      if (next == null) return current;
      current = next;
    }
    let cursor = id;
    while (cursor !== current) {
      const next = parent[cursor];
      parent[cursor] = current;
      if (next == null) break;
      cursor = next;
    }
    return current;
  };

  const union = (left: number, right: number): number => {
    const a = find(left);
    const b = find(right);
    if (a === b) return a;
    const root = Math.min(a, b);
    parent[Math.max(a, b)] = root;
    return root;
  };

  for (let index = 0; index < deals.length; index += 1) {
    const deal = deals[index];
    if (!deal || !eligible(deal, mode)) continue;
    const listingId = deal.listingId;
    const vin = dealVin(deal);
    const byListing = listingGroup.get(listingId);
    const byVin = vin ? vinGroup.get(vin) : undefined;
    if (byListing != null || byVin != null) {
      let root = byListing != null ? find(byListing) : find(byVin as number);
      if (byListing != null && byVin != null) root = union(byListing, byVin);
      groupOf[index] = root;
      listingGroup.set(listingId, root);
      if (vin) vinGroup.set(vin, root);
      continue;
    }
    if (groups.length >= cap) continue;
    const id = groups.length;
    groups.push({ listingId, vin });
    parent.push(id);
    groupOf[index] = id;
    listingGroup.set(listingId, id);
    if (vin) vinGroup.set(vin, id);
  }

  for (let index = 0; index < deals.length; index += 1) {
    const existing = groupOf[index];
    if (existing != null && existing >= 0) {
      groupOf[index] = find(existing);
      continue;
    }
    const deal = deals[index];
    if (!deal || typeof deal.listingId !== 'string' || !deal.listingId) continue;
    const vin = dealVin(deal);
    const hit = listingGroup.get(deal.listingId) ?? (vin ? vinGroup.get(vin) : undefined);
    if (hit == null) continue;
    groupOf[index] = find(hit);
  }

  const roots = groups.map((_, id) => id).filter((id) => find(id) === id);
  const photos = new Map<number, string | null>();
  await mapWithConcurrency(roots, concurrency, async (root) => {
    const group = groups[root];
    photos.set(root, group ? await readGroupPhoto(group, lookup, timeoutMs, options) : null);
  });

  return deals.map((deal, index) => {
    const root = groupOf[index] ?? -1;
    const photoUrl = root >= 0 ? photos.get(find(root)) ?? null : null;
    return { ...deal, photoUrl };
  });
}

async function consumeDealPhotoAllowance(
  options: DealPhotoReadOptions,
  listingId: string,
): Promise<boolean> {
  if (options.limit) {
    try {
      return (await options.limit({ userId: options.subject ?? '', listingId })) === 'allow';
    } catch (error) {
      logPhotoFailure(listingId, error);
      return false;
    }
  }
  const subject = options.subject?.trim() ?? '';
  if (!subject) return options.lookup != null;
  const windows = dealPhotoLimitWindows(subject);
  if (windows.some((window) => window.bucket.length < BUCKET_MIN || window.bucket.length > BUCKET_MAX)) {
    logPhotoFailure(listingId, new Error('rate limit unavailable'));
    return false;
  }
  try {
    const blocked = await takeDurableLimits({
      windows,
      nowMs: options.nowMs ?? Date.now(),
      store: options.store,
      env: options.env,
    });
    if (blocked) {
      logPhotoFailure(listingId, new Error('rate limited'));
      return false;
    }
    return true;
  } catch (error) {
    logPhotoFailure(listingId, error);
    return false;
  }
}

async function readGroupPhoto(
  group: PhotoGroup,
  lookup: DealPhotoLookup,
  timeoutMs: number,
  options: DealPhotoReadOptions,
): Promise<string | null> {
  if (!(await consumeDealPhotoAllowance(options, group.listingId))) return null;
  let finished = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const pending = lookup(group.listingId, group.vin).then(
      (value) => {
        finished = true;
        return value;
      },
      (error: unknown) => {
        finished = true;
        logPhotoFailure(group.listingId, error);
        return null;
      },
    );
    const raw = await Promise.race([
      pending,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), Math.max(0, timeoutMs));
      }),
    ]);
    if (!finished) {
      logPhotoFailure(group.listingId, new Error('timeout'));
      return null;
    }
    return safeDealPhotoUrl(raw);
  } catch (error) {
    logPhotoFailure(group.listingId, error);
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function eligible(deal: DealPhotoSubject, mode: DealPhotoReadMode): boolean {
  if (typeof deal.listingId !== 'string' || deal.listingId.trim() === '') return false;
  if (mode === 'detail') return true;
  return isActiveDeal(deal);
}

function isActiveDeal(deal: DealPhotoSubject): boolean {
  if (typeof deal.endState === 'string') return deal.endState === 'open';
  if (typeof deal.status === 'string') return deal.status !== 'closed';
  return true;
}

function dealVin(deal: DealPhotoSubject): string | null {
  const fromVehicle = deal.vehicle && typeof deal.vehicle === 'object' ? deal.vehicle.vin : null;
  const raw = typeof fromVehicle === 'string' && fromVehicle.trim()
    ? fromVehicle
    : typeof deal.vin === 'string'
      ? deal.vin
      : '';
  const vin = raw.trim().toUpperCase();
  return vin || null;
}

function photoCandidates(raw: unknown): string[] {
  if (typeof raw === 'string') return [raw];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  const record = raw as Record<string, unknown>;
  const media = record.media && typeof record.media === 'object' && !Array.isArray(record.media)
    ? record.media as Record<string, unknown>
    : null;
  const thumbnail = media?.thumbnail;
  const nestedThumb = thumbnail && typeof thumbnail === 'object' && !Array.isArray(thumbnail)
    ? (thumbnail as { url?: unknown }).url
    : undefined;
  return [
    ...strings(record.photoUrls),
    ...strings(record.primaryPhotoUrl),
    ...strings(record.thumbnailUrl),
    ...strings(media?.photo_links),
    ...strings(media?.photo_links_cached),
    ...strings(media?.primary_photo_url),
    ...strings(media?.photo_url),
    ...strings(record.photo_url),
    ...strings(typeof thumbnail === 'string' ? thumbnail : nestedThumb),
  ];
}

function strings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

function httpsClientPhoto(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed.toLowerCase().startsWith('https://')) return null;
  const safe = toClientPhotoUrl(trimmed);
  if (!safe || !safe.toLowerCase().startsWith('https://')) return null;
  if (payloadContainsSecret(safe)) return null;
  return safe;
}

function logPhotoFailure(listingId: string, error: unknown): void {
  console.error(JSON.stringify({
    event: 'deal_photo_lookup_failed',
    listingId,
    message: redactSecrets(error instanceof Error ? error.message : 'unknown'),
  }));
}

async function mapWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  const lanes = Math.max(1, Math.min(concurrency, items.length));
  let next = 0;

  async function lane(): Promise<void> {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      const item = items[index];
      if (item === undefined) return;
      await worker(item);
    }
  }

  await Promise.all(Array.from({ length: lanes }, () => lane()));
}
