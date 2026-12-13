import { createHash } from 'node:crypto';

import { DISCOVER_DAY_MS, DISCOVER_MINUTE_MS } from '@/lib/public-discover/constants';
import type { RateLimitStore } from '@/lib/public-discover/rate-limit';

import { ShopperDealError } from './deals';
import { DurableRateLimitUnavailable, takeDurableLimits, type DurableWindow } from './durable-rate-limit';
import { listSavedCars, saveSavedCar, type SavedCarDeps, type SavedCarView } from './saved-cars';

/**
 * GET /api/consumer/saved-cars only. A heart save does not enter these buckets
 * and does not spend a key.
 *
 * Each allowed list can live-read up to 50 listings, and MarketCheck forbids
 * caching that detail. 10 a minute covers opening Saved, a refresh, and a few
 * returns from a car. A client looping faster than that is refused. 200 a day
 * matches the shopper message day cap, so a normal day of browsing stays under
 * it while a client sitting on the minute cap is stopped after 20 minutes.
 *
 * Buckets are hashes of the shopper id. No new table or RPC.
 */
export const SAVED_CAR_LIST_PER_MINUTE = 10;
export const SAVED_CAR_LIST_PER_DAY = 200;

export const SAVED_CAR_LIST_MINUTE_COPY = 'Slow down a little. Try again in a minute.';
export const SAVED_CAR_LIST_DAY_COPY = 'Slow down a little. Try again tomorrow.';
export const SAVED_CAR_LIST_UNAVAILABLE_COPY = 'Saved cars are paused. Try again in a minute.';

/**
 * POST /api/consumer/saved-cars. A new heart can live-read one listing.
 * 30 a minute covers tapping hearts through a results page, including a retry.
 * 200 a day matches the list cap, so a normal day of saving stays under it
 * while a client sitting on the minute cap stops after about seven minutes.
 * Separate buckets from GET, so opening Saved does not spend the save budget.
 * The limiter fails closed when the counter is down, same as the list.
 */
export const SAVED_CAR_SAVE_PER_MINUTE = 30;
export const SAVED_CAR_SAVE_PER_DAY = 200;

export const SAVED_CAR_SAVE_MINUTE_COPY = 'Slow down a little. Try again in a minute.';
export const SAVED_CAR_SAVE_DAY_COPY = 'Slow down a little. Try again tomorrow.';
export const SAVED_CAR_SAVE_UNAVAILABLE_COPY = 'Saved cars are paused. Try again in a minute.';

const BUCKET_MIN = 8;
const BUCKET_MAX = 180;

export type SavedCarListLimitOptions = {
  nowMs?: number;
  store?: RateLimitStore;
  env?: NodeJS.ProcessEnv;
};

function subjectKey(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function savedCarListLimitWindows(userId: string): DurableWindow[] {
  const user = subjectKey(userId);
  return [
    { bucket: `get:sav:u:${user}:m`, windowMs: DISCOVER_MINUTE_MS, limit: SAVED_CAR_LIST_PER_MINUTE },
    { bucket: `get:sav:u:${user}:d`, windowMs: DISCOVER_DAY_MS, limit: SAVED_CAR_LIST_PER_DAY },
  ];
}

export function savedCarSaveLimitWindows(userId: string): DurableWindow[] {
  const user = subjectKey(userId);
  return [
    { bucket: `post:sav:u:${user}:m`, windowMs: DISCOVER_MINUTE_MS, limit: SAVED_CAR_SAVE_PER_MINUTE },
    { bucket: `post:sav:u:${user}:d`, windowMs: DISCOVER_DAY_MS, limit: SAVED_CAR_SAVE_PER_DAY },
  ];
}

export async function enforceSavedCarListLimit(input: {
  userId: string;
  nowMs?: number;
  store?: RateLimitStore;
  env?: NodeJS.ProcessEnv;
}): Promise<void> {
  const windows = savedCarListLimitWindows(input.userId);
  for (const window of windows) {
    if (window.bucket.length < BUCKET_MIN || window.bucket.length > BUCKET_MAX) {
      throw new ShopperDealError(SAVED_CAR_LIST_UNAVAILABLE_COPY, 503, 'rate_limit_unavailable');
    }
  }
  let blocked: DurableWindow | null;
  try {
    blocked = await takeDurableLimits({
      windows,
      nowMs: input.nowMs ?? Date.now(),
      store: input.store,
      env: input.env,
    });
  } catch (error) {
    if (error instanceof DurableRateLimitUnavailable) {
      throw new ShopperDealError(SAVED_CAR_LIST_UNAVAILABLE_COPY, 503, 'rate_limit_unavailable');
    }
    throw error;
  }
  if (!blocked) return;
  const copy = blocked.windowMs >= DISCOVER_DAY_MS
    ? SAVED_CAR_LIST_DAY_COPY
    : SAVED_CAR_LIST_MINUTE_COPY;
  throw new ShopperDealError(copy, 429, 'rate_limited');
}

export async function enforceSavedCarSaveLimit(input: {
  userId: string;
  nowMs?: number;
  store?: RateLimitStore;
  env?: NodeJS.ProcessEnv;
}): Promise<void> {
  const windows = savedCarSaveLimitWindows(input.userId);
  for (const window of windows) {
    if (window.bucket.length < BUCKET_MIN || window.bucket.length > BUCKET_MAX) {
      throw new ShopperDealError(SAVED_CAR_SAVE_UNAVAILABLE_COPY, 503, 'rate_limit_unavailable');
    }
  }
  let blocked: DurableWindow | null;
  try {
    blocked = await takeDurableLimits({
      windows,
      nowMs: input.nowMs ?? Date.now(),
      store: input.store,
      env: input.env,
    });
  } catch (error) {
    if (error instanceof DurableRateLimitUnavailable) {
      throw new ShopperDealError(SAVED_CAR_SAVE_UNAVAILABLE_COPY, 503, 'rate_limit_unavailable');
    }
    throw error;
  }
  if (!blocked) return;
  const copy = blocked.windowMs >= DISCOVER_DAY_MS
    ? SAVED_CAR_SAVE_DAY_COPY
    : SAVED_CAR_SAVE_MINUTE_COPY;
  throw new ShopperDealError(copy, 429, 'rate_limited');
}

/**
 * Rate limit, then save. A refusal does not call MarketCheck.
 * Repeat saves of a car this shopper already kept skip the live read inside saveSavedCar.
 */
export async function saveLimitedSavedCar(
  userId: string,
  body: unknown,
  deps: SavedCarDeps,
  limits?: SavedCarListLimitOptions,
): Promise<SavedCarView> {
  await enforceSavedCarSaveLimit({
    userId,
    nowMs: limits?.nowMs,
    store: limits?.store,
    env: limits?.env,
  });
  return saveSavedCar(userId, body, deps);
}

/** Rate limit, then live-read. A refusal does not call MarketCheck. */
export async function readSavedCarList(
  userId: string,
  deps: SavedCarDeps,
  limits?: SavedCarListLimitOptions,
): Promise<SavedCarView[]> {
  await enforceSavedCarListLimit({
    userId,
    nowMs: limits?.nowMs,
    store: limits?.store,
    env: limits?.env,
  });
  return listSavedCars(userId, deps);
}
