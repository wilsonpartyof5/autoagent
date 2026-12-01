import { NextRequest, NextResponse } from 'next/server';

import { acceptShopperDeal, shopperDeps } from '@/lib/shopper/deal-actions';
import { shopperDealErrorResponse } from '@/lib/shopper/deals';
import { requireShopperAuth } from '@/lib/shopper/session';

/**
 * POST /api/consumer/deals/[id]/accept
 *
 * The signed-in shopper accepts their own deal. Status becomes `accepted`.
 * A second call returns the same deal. This route does not write
 * dealer_close_fees and does not spend a key. The $300 fee stays on
 * POST /api/consumer/deals/[id]/outcome when bought is true.
 * shopper_dealer_messages has no system author or kind, so no thread line
 * is written.
 */

export const dynamic = 'force-dynamic';

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const auth = await requireShopperAuth(request);
    const { id } = await params;
    const deps = await shopperDeps(auth.userId);
    const deal = await acceptShopperDeal(auth.userId, id, deps);
    return NextResponse.json({ success: true, data: deal });
  } catch (error) {
    return shopperDealErrorResponse(error);
  }
}
