import { NextRequest, NextResponse } from 'next/server';

import { supabaseRooftopDirectory } from '@/lib/dealer/rooftop-store';
import { withListingCarLimits } from '@/lib/marketcheck/listing-car-limit';
import { discoverClientIp } from '@/lib/public-discover/client-ip';
import { startDealerConversation } from '@/lib/shopper/conversation';
import { readRequestJson, shopperDeps } from '@/lib/shopper/deal-actions';
import { shopperDealErrorResponse } from '@/lib/shopper/deals';
import { requireShopperAuth } from '@/lib/shopper/session';
import { createAdminClient } from '@/lib/supabase/admin';

/**
 * POST /api/consumer/keys/conversation
 *
 * Spends the dealer-conversation key and starts in-app chat with a salesperson
 * only when the listing matches an onboarded rooftop. Off-network listings
 * receive 409 off_network — use POST /api/consumer/otd-requests instead.
 *
 * Body: { "listingId": "mc-listing-1", "vehicle": { "year", "make", "model", "price" }, "listingUrl"?, "zip"? }
 *
 * `listingUrl` is accepted and ignored. Rooftop matching uses only the
 * MarketCheck listing. The deal's car facts come only from that listing.
 * The request body is not copied onto the car. A listing without year, make,
 * model, and price is 409 listing_incomplete and does not spend a key.
 * The native app should not rely on `listingUrl` or the body vehicle.
 *
 * `data` is the same presented deal as POST /api/consumer/deals, including
 * `dealer`: `{ name, city, state }` or null. Phone, email, website, street,
 * salesperson, and MarketCheck ids stay off `data`.
 */

export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest) {
  try {
    const auth = await requireShopperAuth(request);
    const body = await readRequestJson(request);
    const deps = await shopperDeps(auth.userId);
    const supabase = deps.supabase ?? createAdminClient();
    const result = await withListingCarLimits(
      { ip: discoverClientIp(request.headers) },
      () => startDealerConversation(auth.userId, body, {
        ...deps,
        supabase,
        rooftops: supabaseRooftopDirectory(supabase),
      }),
    );
    return NextResponse.json({
      success: true,
      data: result.deal,
      credits: result.credits,
      match: {
        network: result.match.network,
        method: result.match.method,
        rooftopId: result.match.rooftop.id,
        channel: result.match.channel,
        shopperFirstName: result.shopperFirstName,
        opener: result.match.opener,
      },
    });
  } catch (error) {
    return shopperDealErrorResponse(error);
  }
}
