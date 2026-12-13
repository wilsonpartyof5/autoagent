import { NextRequest, NextResponse } from 'next/server';

import { supabaseRooftopDirectory } from '@/lib/dealer/rooftop-store';
import { privateNoStore } from '@/lib/http/private-no-store';
import { withMarketCheckContext } from '@/lib/marketcheck/context';
import { withListingCarLimits } from '@/lib/marketcheck/listing-car-limit';
import { discoverClientIp } from '@/lib/public-discover/client-ip';
import { startDealerConversation } from '@/lib/shopper/conversation';
import { listShopperCars, readRequestJson, shopperDeps } from '@/lib/shopper/deal-actions';
import { enrichShopperDealReads } from '@/lib/shopper/deal-photos';
import { shopperDealErrorResponse, shopperPrivateError, shopperPrivateJson } from '@/lib/shopper/deals';
import { requireShopperAuth } from '@/lib/shopper/session';
import { createAdminClient } from '@/lib/supabase/admin';

/**
 * GET /api/consumer/deals
 * POST /api/consumer/deals
 *
 * Shopper session required. The shared inventory key is rejected.
 *
 * Create body:
 * {
 *   "listingId": "mc-listing-1",
 *   "vehicle": { "year": 2024, "make": "Chevrolet", "model": "Tahoe", "price": 52900 }
 * }
 *
 * Creating a deal spends a dealer-conversation key only when the listing matches
 * an onboarded rooftop. Off-network listings return 409 off_network — use
 * POST /api/consumer/otd-requests. `listingUrl` is accepted and ignored.
 * Matching uses the MarketCheck listing only. A miss or lookup error is
 * off-network. Car facts come only from that listing; the body is not copied.
 * A listing without year, make, model, and price is 409 listing_incomplete
 * and does not spend a key. The native app should not rely on `listingUrl`
 * or the body vehicle.
 * Market details and save are a separate key.
 * Fair price uses the onboarded rooftop ZIP (`dealerships.marketcheck_zip`),
 * then the shopper profile ZIP. A zip on the body is ignored and is not
 * stored. Listing detail is not fetched to learn the ZIP. Listing deals
 * does not load fair price.
 *
 * Deal JSON includes listing id, status, outreachLockedUntilPaid, and the
 * vehicle snapshot. It does not include dealer name, phone, email, website,
 * or street address. Each deal also includes `photoUrl` from a live
 * MarketCheck read. That URL is not written to the deal. `quota` is the
 * billing-period car count beside `data`.
 * `visit` is present only after the official offer is forwarded.
 */

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  try {
    const auth = await requireShopperAuth(request);
    const deps = await shopperDeps(auth.userId);
    const includeHidden = request.nextUrl.searchParams.get('includeHidden') === '1'
      || request.nextUrl.searchParams.get('includeHidden') === 'true';
    const result = await listShopperCars(auth.userId, deps, { includeHidden });
    result.deals = await withMarketCheckContext(
      { origin: request.nextUrl.origin, subject: auth.userId },
      () => enrichShopperDealReads(result.deals, { mode: 'list', subject: auth.userId }),
    );
    return shopperPrivateJson({ success: true, data: result.deals, credits: result.credits });
  } catch (error) {
    return shopperPrivateError(error);
  }
}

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
    return privateNoStore(NextResponse.json({
      success: true,
      data: result.deal,
      credits: result.credits,
      match: {
        network: result.match.network,
        method: result.match.method,
        rooftopId: result.match.rooftop.id,
        channel: result.match.channel,
        shopperFirstName: result.shopperFirstName,
      },
    }));
  } catch (error) {
    return privateNoStore(shopperDealErrorResponse(error));
  }
}
