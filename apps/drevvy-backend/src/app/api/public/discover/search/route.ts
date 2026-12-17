import { NextRequest } from 'next/server';

import { discoverOptionsResponse, handleDiscoverSearch } from '@/lib/public-discover';

/**
 * POST /api/public/discover/search
 *
 * Discover listing search for the Flutter shopper app.
 * No API key. A verified shopper JWT in Authorization skips the per-IP
 * minute and day buckets and is not counted in them. Missing, invalid,
 * and expired tokens keep today's anonymous per-IP limits and still load
 * Home. Global MarketCheck buckets stay. One search per request.
 * Contract: docs/discover-public-api.md
 */

export const dynamic = 'force-dynamic';

export const maxDuration = 30;

export async function OPTIONS() {
  return discoverOptionsResponse();
}

export async function POST(request: NextRequest) {
  return handleDiscoverSearch(request, { origin: request.nextUrl.origin });
}
