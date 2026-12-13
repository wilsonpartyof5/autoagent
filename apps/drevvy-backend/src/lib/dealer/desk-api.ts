import { NextResponse } from 'next/server';

import { privateNoStore } from '@/lib/http/private-no-store';
import { rejectDealerInspectBypass } from './inspect-isolation';

import { DealerDeskQueryError } from './live-store';
import {
  DealerAuthError,
  dealerAuthErrorResponse,
  dealerPreviewEnabled,
  requireDealerApi,
  type DealerAuthOptions,
  type DealerSession,
} from './session';

export async function withDealerApi(
  request: Request,
  live: (session: DealerSession) => Promise<NextResponse> | NextResponse,
  preview: () => NextResponse | Promise<NextResponse>,
  options?: DealerAuthOptions,
): Promise<NextResponse> {
  const blocked = rejectDealerInspectBypass(request);
  if (blocked) return blocked;
  try {
    const session = await requireDealerApi(request, options);
    return privateNoStore(await live(session));
  } catch (error) {
    if (error instanceof DealerAuthError) {
      if (error.code === 'unauthorized' && dealerPreviewEnabled()) {
        return privateNoStore(await preview());
      }
      return privateNoStore(dealerAuthErrorResponse(error));
    }
    if (error instanceof DealerDeskQueryError) {
      console.error(JSON.stringify({
        event: 'dealer_desk_query_failed',
        message: error.message,
      }));
      return privateNoStore(NextResponse.json({ error: 'unavailable' }, { status: 503 }));
    }
    console.error(JSON.stringify({
      event: 'dealer_api_failed',
      message: error instanceof Error ? error.message : 'unknown',
    }));
    return privateNoStore(NextResponse.json({ error: 'internal_error' }, { status: 500 }));
  }
}
