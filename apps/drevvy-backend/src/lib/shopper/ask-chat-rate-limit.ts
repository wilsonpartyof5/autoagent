import { createHash } from 'node:crypto';

import { DISCOVER_DAY_MS, DISCOVER_MINUTE_MS } from '@/lib/public-discover/constants';
import type { RateLimitStore } from '@/lib/public-discover/rate-limit';

import { ShopperDealError } from './deals';
import { DurableRateLimitUnavailable, takeDurableLimits, type DurableWindow } from './durable-rate-limit';

/**
 * Per-shopper limits for Ask chat sync. Buckets are hashes of the shopper id.
 * No new table or RPC. The limiter fails closed when the counter is down,
 * same as other shopper routes.
 *
 * GET is 60 a minute and 2,000 a day. A sync opens the newest page and may
 * follow a few cursors. That covers a refresh and walking the account cap.
 * A client looping faster than once a second is refused. The day cap stops a
 * client that sits on the minute cap.
 *
 * PUT is 30 a minute and 500 a day. Saving a chat while typing stays under
 * the minute cap. A client that keeps saving every second stops after a
 * minute, and the day cap stops that pattern from running all day.
 *
 * DELETE is 30 a minute and 200 a day, in its own buckets, so a delete burst
 * does not spend the save budget and a save does not block a delete.
 */

export const ASK_CHAT_READ_PER_MINUTE = 60;
export const ASK_CHAT_READ_PER_DAY = 2_000;
export const ASK_CHAT_WRITE_PER_MINUTE = 30;
export const ASK_CHAT_WRITE_PER_DAY = 500;
export const ASK_CHAT_DELETE_PER_MINUTE = 30;
export const ASK_CHAT_DELETE_PER_DAY = 200;

export const ASK_CHAT_MINUTE_COPY = 'Slow down a little. Try again in a minute.';
export const ASK_CHAT_DAY_COPY = 'Slow down a little. Try again tomorrow.';
export const ASK_CHAT_UNAVAILABLE_COPY = 'Ask chats are paused. Try again in a minute.';

const BUCKET_MIN = 8;
const BUCKET_MAX = 180;

export type AskChatLimitKind = 'read' | 'write' | 'delete';

export type AskChatLimitOptions = {
  nowMs?: number;
  store?: RateLimitStore;
  env?: NodeJS.ProcessEnv;
};

function subjectKey(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function askChatLimitWindows(userId: string, kind: AskChatLimitKind): DurableWindow[] {
  const user = subjectKey(userId);
  if (kind === 'read') {
    return [
      { bucket: `get:ask:u:${user}:m`, windowMs: DISCOVER_MINUTE_MS, limit: ASK_CHAT_READ_PER_MINUTE },
      { bucket: `get:ask:u:${user}:d`, windowMs: DISCOVER_DAY_MS, limit: ASK_CHAT_READ_PER_DAY },
    ];
  }
  if (kind === 'write') {
    return [
      { bucket: `put:ask:u:${user}:m`, windowMs: DISCOVER_MINUTE_MS, limit: ASK_CHAT_WRITE_PER_MINUTE },
      { bucket: `put:ask:u:${user}:d`, windowMs: DISCOVER_DAY_MS, limit: ASK_CHAT_WRITE_PER_DAY },
    ];
  }
  return [
    { bucket: `del:ask:u:${user}:m`, windowMs: DISCOVER_MINUTE_MS, limit: ASK_CHAT_DELETE_PER_MINUTE },
    { bucket: `del:ask:u:${user}:d`, windowMs: DISCOVER_DAY_MS, limit: ASK_CHAT_DELETE_PER_DAY },
  ];
}

export async function enforceAskChatLimit(input: {
  userId: string;
  kind: AskChatLimitKind;
  nowMs?: number;
  store?: RateLimitStore;
  env?: NodeJS.ProcessEnv;
}): Promise<void> {
  const windows = askChatLimitWindows(input.userId, input.kind);
  for (const window of windows) {
    if (window.bucket.length < BUCKET_MIN || window.bucket.length > BUCKET_MAX) {
      throw new ShopperDealError(ASK_CHAT_UNAVAILABLE_COPY, 503, 'rate_limit_unavailable');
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
      throw new ShopperDealError(ASK_CHAT_UNAVAILABLE_COPY, 503, 'rate_limit_unavailable');
    }
    throw error;
  }
  if (!blocked) return;
  const copy = blocked.windowMs >= DISCOVER_DAY_MS ? ASK_CHAT_DAY_COPY : ASK_CHAT_MINUTE_COPY;
  throw new ShopperDealError(copy, 429, 'rate_limited');
}
