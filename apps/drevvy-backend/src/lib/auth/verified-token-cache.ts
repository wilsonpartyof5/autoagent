import * as crypto from 'node:crypto';

/**
 * Short-TTL cache of bearer tokens that already passed live getUser(token).
 *
 * Standard shopper and dealer routes may reuse a success for at most 60 seconds,
 * and never past the token's own exp. The key is sha256(token). The raw JWT is
 * not stored. Failures are not stored. Sensitive routes pass fresh: true and
 * skip the read, so they always call getUser again.
 */

export const VERIFIED_TOKEN_TTL_MS = 60_000;
export const VERIFIED_TOKEN_CACHE_MAX = 2_000;

export type VerifiedTokenUser = {
  userId: string;
  email: string | null;
};

export type VerifiedTokenRecord = VerifiedTokenUser & {
  /** Absolute expiry of the JWT exp claim, in ms. Null when exp cannot be read. */
  tokenExpMs: number | null;
};

export type BearerGetUserResult = {
  user: { id: string; email?: string | null } | null;
  error: { message?: string; status?: number } | null;
};

export type BearerGetUser = (token: string) => Promise<BearerGetUserResult>;

export type BearerAuthOptions = {
  /** Skip the cache read and call getUser. Successful results may still be stored. */
  fresh?: boolean;
  nowMs?: number;
  cache?: VerifiedTokenCache;
  getUser?: BearerGetUser;
};

type CacheEntry = {
  userId: string;
  email: string | null;
  expiresAtMs: number;
};

export function verifiedTokenCacheKey(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

/**
 * Read exp from a JWT payload. Callers may use this only after getUser(token)
 * has already succeeded. A missing or unreadable exp returns null so the cache
 * falls back to the 60 second cap. The signature is not checked here.
 */
export function tokenExpMsFromVerifiedJwt(token: string): number | null {
  const segment = token.split('.')[1];
  if (!segment) return null;
  try {
    const payload = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')) as { exp?: unknown };
    if (typeof payload?.exp !== 'number' || !Number.isFinite(payload.exp)) return null;
    return payload.exp * 1000;
  } catch {
    return null;
  }
}

/** Entry deadline: min(now + 60s, token exp). Missing exp uses the 60s cap. */
export function verifiedTokenExpiresAtMs(nowMs: number, tokenExpMs: number | null): number {
  const ttlCap = nowMs + VERIFIED_TOKEN_TTL_MS;
  if (tokenExpMs == null || !Number.isFinite(tokenExpMs)) return ttlCap;
  return Math.min(ttlCap, tokenExpMs);
}

/**
 * LRU of verified tokens. Map insertion order is recency: oldest key is evicted
 * when a new insert would pass the cap. Reads of a live entry move it to the end.
 */
export class VerifiedTokenCache {
  private readonly entries = new Map<string, CacheEntry>();

  constructor(readonly maxEntries = VERIFIED_TOKEN_CACHE_MAX) {}

  get size(): number {
    return this.entries.size;
  }

  keys(): string[] {
    return [...this.entries.keys()];
  }

  read(token: string, nowMs: number): VerifiedTokenUser | null {
    const key = verifiedTokenCacheKey(token);
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (entry.expiresAtMs <= nowMs) {
      this.entries.delete(key);
      return null;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return { userId: entry.userId, email: entry.email };
  }

  remember(token: string, record: VerifiedTokenRecord, nowMs: number): void {
    if (!record.userId) return;
    const key = verifiedTokenCacheKey(token);
    const expiresAtMs = verifiedTokenExpiresAtMs(nowMs, record.tokenExpMs);
    if (expiresAtMs <= nowMs) {
      this.entries.delete(key);
      return;
    }
    if (this.entries.has(key)) this.entries.delete(key);
    this.entries.set(key, {
      userId: record.userId,
      email: record.email,
      expiresAtMs,
    });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  evict(token: string): void {
    this.entries.delete(verifiedTokenCacheKey(token));
  }
}

const sharedVerifiedTokenCache = new VerifiedTokenCache();

export function sharedVerifiedTokenCacheInstance(): VerifiedTokenCache {
  return sharedVerifiedTokenCache;
}

/** Drop one verified token from this instance. Sign-out and account deletion call this. */
export function evictVerifiedToken(token: string): void {
  sharedVerifiedTokenCache.evict(token);
}

/**
 * Return a user only after getUser succeeds, or from a still-fresh success.
 * Errors, 401s, null users, and thrown failures are not written to the cache.
 * A live rejection also drops any previous success for that token.
 * exp is parsed only on the success path.
 */
export async function verifyBearerToken(input: {
  token: string;
  fresh?: boolean;
  nowMs?: number;
  cache?: VerifiedTokenCache;
  getUser: BearerGetUser;
}): Promise<VerifiedTokenUser | null> {
  const nowMs = input.nowMs ?? Date.now();
  const cache = input.cache ?? sharedVerifiedTokenCache;
  if (input.fresh !== true) {
    const cached = cache.read(input.token, nowMs);
    if (cached) return cached;
  }

  const result = await input.getUser(input.token);
  if (result.error || !result.user || typeof result.user.id !== 'string' || result.user.id.length === 0) {
    cache.evict(input.token);
    return null;
  }

  const tokenExpMs = tokenExpMsFromVerifiedJwt(input.token);
  const email = typeof result.user.email === 'string' ? result.user.email : null;
  const user: VerifiedTokenUser = { userId: result.user.id, email };
  cache.remember(input.token, { ...user, tokenExpMs }, nowMs);
  return user;
}
