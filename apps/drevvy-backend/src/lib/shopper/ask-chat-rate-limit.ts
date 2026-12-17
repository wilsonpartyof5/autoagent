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
 * Signed-in shoppers have no daily cap. The minute buckets stay so a client
 * looping faster than the burst guard is refused.
 *
 * GET is 60 a minute. A sync opens the newest page and may follow a few
 * cursors. PUT is 30 a minute. DELETE is 30 a minute, in its own bucket, so
 * a delete burst does not spend the save budget and a save does not block
 * a delete.
 */

export const ASK_CHAT_READ_PER_MINUTE = 60;
export const ASK_CHAT_WRITE_PER_MINUTE = 30;
export const ASK_CHAT_DELETE_PER_MINUTE = 30;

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
    ];
  }
  if (kind === 'write') {
    return [
      { bucket: `put:ask:u:${user}:m`, windowMs: DISCOVER_MINUTE_MS, limit: ASK_CHAT_WRITE_PER_MINUTE },
    ];
  }
  return [
    { bucket: `del:ask:u:${user}:m`, windowMs: DISCOVER_MINUTE_MS, limit: ASK_CHAT_DELETE_PER_MINUTE },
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
