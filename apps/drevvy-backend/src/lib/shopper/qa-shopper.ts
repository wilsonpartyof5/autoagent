/**
 * QA glass-desk override.
 *
 * Active only when DREVVY_QA_GLASS_DESK is exactly `1`, DREVVY_QA_ROOFTOP_ID
 * is one uuid, and DREVVY_QA_SHOPPER_IDS is a comma-separated uuid list that
 * contains the server-verified user id. DREVVY_QA_LISTING_IDS, when set, is
 * a comma-separated listing-id list. When that variable is unset, every
 * listing is in scope. Any missing or malformed value keeps the override off.
 *
 * The decision inputs are the verified user id, that environment, and the
 * listing id. Callers pass the id from auth.getUser.
 */

import { NextResponse } from 'next/server';

import {
  IN_NETWORK_CHANNEL,
  inNetworkOpener,
  type RooftopMatch,
} from '@/lib/dealer/rooftop-match';

import { isShopperListingId } from './deals';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type QaShopperConfig = {
  rooftopId: string;
  shopperIds: ReadonlySet<string>;
  /** Null means every listing. */
  listingIds: ReadonlySet<string> | null;
};

export type QaShopperDecision = 'off' | 'allow' | 'block_real';

export function readQaShopperConfig(env: NodeJS.ProcessEnv = process.env): QaShopperConfig | null {
  if (env.DREVVY_QA_GLASS_DESK !== '1') return null;
  const rooftopId = normalizeUuid(env.DREVVY_QA_ROOFTOP_ID);
  if (!rooftopId) return null;
  const shopperIds = parseUuidSet(env.DREVVY_QA_SHOPPER_IDS);
  if (!shopperIds) return null;
  const listingIds = parseListingSet(env.DREVVY_QA_LISTING_IDS);
  if (listingIds === 'malformed') return null;
  return { rooftopId, shopperIds, listingIds };
}

/**
 * `allow` forces the QA rooftop. `block_real` is an allowlisted shopper whose
 * listing is outside DREVVY_QA_LISTING_IDS: the real rooftop match is dropped.
 * `off` leaves the real match alone.
 */
export function qaShopperDecision(
  userId: string,
  listingId: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): QaShopperDecision {
  const config = readQaShopperConfig(env);
  if (!config) return 'off';
  const verified = normalizeUuid(userId);
  if (!verified || !config.shopperIds.has(verified)) return 'off';
  if (config.listingIds == null) return 'allow';
  if (typeof listingId === 'string' && config.listingIds.has(listingId)) return 'allow';
  return 'block_real';
}

export function qaShopperIsActive(userId: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return qaShopperDecision(userId, null, env) !== 'off';
}

export function applyQaShopperOverlay(
  userId: string,
  listingId: string | null | undefined,
  match: RooftopMatch,
  env: NodeJS.ProcessEnv = process.env,
): RooftopMatch {
  const decision = qaShopperDecision(userId, listingId, env);
  if (decision === 'off') return match;
  if (decision === 'block_real') return offNetwork();
  const config = readQaShopperConfig(env);
  if (!config) return offNetwork();
  return qaAllowlistMatch(config.rooftopId);
}

export function qaAllowlistMatch(rooftopId: string): Extract<RooftopMatch, { matched: true }> {
  return {
    matched: true,
    network: 'in_network',
    rooftop: {
      id: rooftopId,
      name: '',
      marketcheckDealerId: null,
      websiteUrl: null,
    },
    method: 'qa_allowlist',
    channel: IN_NETWORK_CHANNEL,
    shopperKnown: true,
    opener: inNetworkOpener(null),
  };
}

/** Exact 409 body for POST /api/consumer/otd-requests when the override is active. */
export function qaShopperOtdResponse(
  userId: string,
  env: NodeJS.ProcessEnv = process.env,
): NextResponse | null {
  if (!qaShopperIsActive(userId, env)) return null;
  return NextResponse.json({ error: 'qa_shopper' }, { status: 409 });
}

function offNetwork(): Extract<RooftopMatch, { matched: false }> {
  return {
    matched: false,
    network: 'off_network',
    rooftop: null,
    method: null,
    channel: null,
    shopperKnown: false,
    opener: null,
  };
}

function normalizeUuid(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim().toLowerCase();
  return UUID.test(text) ? text : null;
}

function parseUuidSet(raw: string | undefined): ReadonlySet<string> | null {
  const tokens = parseTokens(raw);
  if (!tokens) return null;
  const ids = tokens.map((token) => normalizeUuid(token));
  if (ids.some((id) => id == null)) return null;
  return new Set(ids as string[]);
}

/** Unset or blank means every listing. A bad token fails the whole override. */
function parseListingSet(raw: string | undefined): ReadonlySet<string> | null | 'malformed' {
  if (raw == null || raw.trim() === '') return null;
  const tokens = parseTokens(raw);
  if (!tokens) return 'malformed';
  if (tokens.some((token) => !isShopperListingId(token))) return 'malformed';
  return new Set(tokens);
}

function parseTokens(raw: string | undefined): string[] | null {
  if (raw == null || raw.trim() === '') return null;
  const tokens = raw.split(',').map((token) => token.trim());
  if (tokens.length === 0 || tokens.some((token) => token.length === 0)) return null;
  return tokens;
}
