import { NextResponse } from 'next/server';

import { privateNoStore } from '@/lib/http/private-no-store';

/**
 * Alpha Admin inspection is a separate audited API.
 * A dealer route must not accept an inspect rooftop override.
 */
export function requestCarriesInspectRooftop(request: Request): boolean {
  const url = new URL(request.url);
  if (url.searchParams.has('inspect_rooftop_id')) return true;
  return request.headers.has('inspect_rooftop_id');
}

export function rejectDealerInspectBypass(request: Request): NextResponse | null {
  if (!requestCarriesInspectRooftop(request)) return null;
  return privateNoStore(NextResponse.json(
    { error: 'inspect_forbidden' },
    { status: 403 },
  ));
}
