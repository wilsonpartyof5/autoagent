import type { SupabaseClient } from '@supabase/supabase-js';

import {
  normalizeListingVehicle,
  resolveRooftopListing,
  type ListingVehicleFacts,
  type ResolvedRooftop,
  type RooftopDirectory,
  type RooftopResolveOptions,
} from '@/lib/dealer/rooftop-store';
import type { RateLimitStore } from '@/lib/public-discover/rate-limit';
import {
  IN_NETWORK_CHANNEL,
  inNetworkOpener,
  shopperFirstNameOnly,
  type ListingDealerIdentity,
  type MatchMethod,
  type RooftopMatch,
} from '@/lib/dealer/rooftop-match';
import { recordInNetworkVdpMatch } from '@/lib/dealer/vdp-match';
import {
  ListingCarLimitUnavailable,
  ListingCarRateLimited,
} from '@/lib/marketcheck/listing-car-limit';
import { addShopperCar, type CreditSummary, type DealDeps } from './deal-actions';
import { checkCanAddCar, dealerConversationAlreadyCharged } from './credits';
import { ShopperDealError, isShopperListingId, readCreateDealInput } from './deals';
import { enforceDealPostLimit } from './off-network-lookup-limit';
import type { PresentedDeal } from './lifecycle';

export type ConversationStartResult = {
  deal: PresentedDeal;
  credits: CreditSummary;
  match: Extract<RooftopMatch, { matched: true }>;
  shopperFirstName: string | null;
};

export async function requireInNetworkMatch(
  identity: ListingDealerIdentity,
  rooftops: RooftopDirectory,
  options?: RooftopResolveOptions,
): Promise<Extract<RooftopMatch, { matched: true }>> {
  const resolved = await inNetworkListing(identity, rooftops, options);
  return resolved.match;
}

/**
 * In-network only when MarketCheck itself identifies an onboarded rooftop.
 * `listingUrl` on the identity is ignored. A miss, a throw, or an empty
 * listing is off-network, including a cached miss.
 */
async function inNetworkListing(
  identity: ListingDealerIdentity,
  rooftops: RooftopDirectory,
  options?: RooftopResolveOptions,
): Promise<ResolvedRooftop & { match: Extract<RooftopMatch, { matched: true }> }> {
  const listingId = typeof identity.listingId === 'string' && identity.listingId.length > 0
    ? identity.listingId
    : null;
  const resolved = await resolveRooftopListing({ listingId }, rooftops, options);
  if (!resolved.match.matched) throw offNetwork();
  return { ...resolved, match: resolved.match };
}

type ConversationDeps = DealDeps & {
  rooftops: RooftopDirectory;
  rateLimitStore?: RateLimitStore;
  rateLimitEnv?: NodeJS.ProcessEnv;
};

export async function startDealerConversation(
  userId: string,
  body: unknown,
  deps: ConversationDeps,
): Promise<ConversationStartResult> {
  const input = readCreateDealInput(body);
  const listingId = isShopperListingId(input.listingId) ? input.listingId : null;
  // Accepted so older clients keep working. It is not dealer identity and is not stored as the VDP.
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    optionalUrl((body as { listingUrl?: unknown }).listingUrl);
  }

  const nowMs = deps.now.getTime();
  await enforceDealPostLimit({
    userId,
    nowMs,
    store: deps.rateLimitStore,
    env: deps.rateLimitEnv,
  });

  let openDealId: string | null = null;
  if (listingId) {
    const existing = await deps.deals.findOpen(userId, listingId);
    if (existing) {
      openDealId = existing.id;
      if (!deps.supabase) {
        throw new ShopperDealError(
          'Drevvy could not open that chat. Try again in a minute.',
          503,
          'conversation_unreadable',
        );
      }
      const stored = await loadStoredInNetworkMatch(deps.supabase, existing.id);
      if (stored.status === 'unreadable') {
        throw new ShopperDealError(
          'Drevvy could not open that chat. Try again in a minute.',
          503,
          'conversation_unreadable',
        );
      }
      if (stored.status === 'ready') {
        const shopperFirstName = await loadShopperFirstName(deps.supabase, userId);
        const result = await addShopperCar(userId, { ...input, rooftopId: stored.match.rooftop.id }, deps);
        return {
          ...result,
          match: { ...stored.match, opener: inNetworkOpener(shopperFirstName) },
          shopperFirstName,
        };
      }
    }
  }

  if (deps.supabase && !(await dealAlreadyCharged(deps.supabase, userId, openDealId))) {
    const creditCheck = await checkCanAddCar(deps.supabase, userId);
    if (!creditCheck.canAdd) {
      throw new ShopperDealError(
        'You need a key to open a dealer conversation. Buy a key pack to continue.',
        402,
        'no_credits',
      );
    }
  }

  const resolved = await inNetworkListing({ listingId }, deps.rooftops, { nowMs }).catch(rethrowListingCap);
  const match = resolved.match;
  const vehicle = await vehicleForInNetworkDeal(listingId, resolved, deps.rooftops);
  const shopperFirstName = deps.supabase ? await loadShopperFirstName(deps.supabase, userId) : null;
  const namedMatch = { ...match, opener: inNetworkOpener(shopperFirstName) };
  const vdpMatchId = deps.supabase && listingId
    ? await recordInNetworkVdpMatch(deps.supabase, {
      listingId,
      listingUrl: resolved.listingUrl,
      match: namedMatch,
    })
    : null;
  const result = await addShopperCar(userId, {
    ...input,
    vehicle,
    vdpMatchId,
    rooftopId: match.rooftop.id,
  }, deps);
  if (deps.supabase && listingId) {
    const wrote = await recordInNetworkConversation(deps.supabase, {
      dealId: openDealId ?? result.deal.id,
      userId,
      listingId,
      match: namedMatch,
      shopperFirstName,
    });
    if (!wrote) {
      // refund_credit_atomic only accepts no_reply_7d, sold, dealer_declined,
      // dealer_opted_out, and admin. conversation_unrecorded is rejected, so
      // the key stays spent and the shopper retries this start.
      throw new ShopperDealError(
        'Drevvy could not open that dealer conversation.',
        500,
        'conversation_unrecorded',
      );
    }
  }
  return { ...result, match: namedMatch, shopperFirstName };
}

/**
 * The deal snapshot is only the fetched listing. The request body is not copied.
 * A cached identity has no facts, so those chats read the listing again.
 * That read is not cached. Empty or unparseable facts are a missing listing.
 * Year, make, model, and price are required before a key is spent.
 */
async function vehicleForInNetworkDeal(
  listingId: string | null,
  resolved: { vehicle: ListingVehicleFacts | null; listingFetched: boolean },
  rooftops: RooftopDirectory,
): Promise<Record<string, unknown>> {
  let facts = normalizeListingVehicle(resolved.vehicle);
  if (!facts && !resolved.listingFetched && listingId && rooftops.loadListingVehicle) {
    try {
      facts = normalizeListingVehicle(await rooftops.loadListingVehicle(listingId));
    } catch (error) {
      if (error instanceof ListingCarRateLimited || error instanceof ListingCarLimitUnavailable) {
        rethrowListingCap(error);
      }
      throw offNetwork();
    }
  }
  return vehicleSnapshotFromFacts(facts);
}

function vehicleSnapshotFromFacts(facts: ListingVehicleFacts | null): Record<string, unknown> {
  if (facts?.year == null || !facts.make || !facts.model || facts.price == null) {
    throw listingIncomplete();
  }
  const snapshot: Record<string, unknown> = {
    year: facts.year,
    make: facts.make,
    model: facts.model,
    price: facts.price,
  };
  if (facts.trim) snapshot.trim = facts.trim;
  if (facts.msrp != null) snapshot.msrp = facts.msrp;
  if (facts.miles != null) snapshot.miles = facts.miles;
  if (facts.condition) snapshot.condition = facts.condition;
  if (facts.vin) snapshot.vin = facts.vin;
  if (facts.bodyType) snapshot.bodyType = facts.bodyType;
  if (facts.city) snapshot.city = facts.city;
  if (facts.state) snapshot.state = facts.state;
  if (facts.latitude != null) snapshot.latitude = facts.latitude;
  if (facts.longitude != null) snapshot.longitude = facts.longitude;
  if (facts.daysOnMarket != null) snapshot.daysOnMarket = facts.daysOnMarket;
  if (facts.thumbnailUrl) snapshot.thumbnailUrl = facts.thumbnailUrl;
  return snapshot;
}

function listingIncomplete(): ShopperDealError {
  return new ShopperDealError(
    'Drevvy could not read the price and details for that car.',
    409,
    'listing_incomplete',
  );
}

function offNetwork(): ShopperDealError {
  return new ShopperDealError(
    'This dealership is not on Drevvy. Request their out-the-door number instead of starting a chat.',
    409,
    'off_network',
  );
}

function rethrowListingCap(error: unknown): never {
  if (error instanceof ListingCarRateLimited) {
    throw new ShopperDealError('Slow down a little. Try again tomorrow.', 429, 'rate_limited');
  }
  if (error instanceof ListingCarLimitUnavailable) {
    throw new ShopperDealError(
      'Drevvy could not check that dealership. Try again in a minute.',
      503,
      'rate_limit_unavailable',
    );
  }
  throw error;
}

async function loadShopperFirstName(supabase: SupabaseClient, userId: string): Promise<string | null> {
  const { data, error } = await supabase
    .from('consumer_profiles')
    .select('first_name')
    .eq('user_id', userId)
    .maybeSingle();
  if (error) {
    console.error(JSON.stringify({ event: 'shopper_first_name_failed', message: error.message }));
    return null;
  }
  return shopperFirstNameOnly(typeof data?.first_name === 'string' ? data.first_name : null);
}

/**
 * Skip the balance check only when this open deal was already charged.
 * consume_credit_atomic spends a key on the first call, so running it before
 * the in-network match would charge an off-network listing. The charge stays
 * after the match and is a no-op when the use event already exists.
 */
async function dealAlreadyCharged(
  supabase: SupabaseClient,
  userId: string,
  openDealId: string | null,
): Promise<boolean> {
  if (!openDealId) return false;
  const charged = await dealerConversationAlreadyCharged(supabase, userId, openDealId);
  if (charged === 'unreadable') {
    throw new ShopperDealError(
      'Drevvy could not check that key. Try again in a minute.',
      503,
      'credits_unreadable',
    );
  }
  return charged === 'charged';
}

async function recordInNetworkConversation(
  supabase: SupabaseClient,
  input: {
    dealId: string;
    userId: string;
    listingId: string;
    match: Extract<RooftopMatch, { matched: true }>;
    shopperFirstName: string | null;
  },
): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const { error } = await supabase.from('shopper_dealer_conversations').upsert({
      deal_id: input.dealId,
      consumer_user_id: input.userId,
      listing_id: input.listingId,
      rooftop_id: input.match.rooftop.id,
      match_method: input.match.method,
      channel: input.match.channel,
      shopper_known: true,
      shopper_first_name: input.shopperFirstName,
      opener: input.match.opener,
    }, { onConflict: 'deal_id' });
    if (!error) return true;
    console.error(JSON.stringify({
      event: 'in_network_conversation_record_failed',
      dealId: input.dealId,
      attempt,
      message: error.message,
    }));
  }
  return false;
}

const MATCH_METHODS: readonly MatchMethod[] = ['marketcheck_dealer_id', 'listing_url', 'dealer_domain'];

type StoredConversation =
  | { status: 'ready'; match: Extract<RooftopMatch, { matched: true }> }
  | { status: 'missing' }
  | { status: 'unreadable' };

async function loadStoredInNetworkMatch(
  supabase: SupabaseClient,
  dealId: string,
): Promise<StoredConversation> {
  const { data, error } = await supabase
    .from('shopper_dealer_conversations')
    .select('rooftop_id, match_method, opener')
    .eq('deal_id', dealId)
    .maybeSingle();
  if (error) {
    console.error(JSON.stringify({ event: 'open_deal_match_unreadable', dealId, message: error.message }));
    return { status: 'unreadable' };
  }
  if (!data) return { status: 'missing' };
  const rooftopId = typeof data.rooftop_id === 'string' ? data.rooftop_id : '';
  const method = MATCH_METHODS.find((item) => item === data.match_method);
  if (!rooftopId || !method) return { status: 'missing' };
  return {
    status: 'ready',
    match: {
      matched: true,
      network: 'in_network',
      rooftop: { id: rooftopId, name: '', marketcheckDealerId: null, websiteUrl: null },
      method,
      channel: IN_NETWORK_CHANNEL,
      shopperKnown: true,
      opener: typeof data.opener === 'string' && data.opener.trim() ? data.opener : inNetworkOpener(null),
    },
  };
}

function optionalUrl(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value !== 'string' || !value.trim()) {
    throw new ShopperDealError('listingUrl must be a URL.', 400, 'invalid_request');
  }
  return value.trim();
}
