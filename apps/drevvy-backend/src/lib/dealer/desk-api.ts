import { NextResponse } from 'next/server';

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
  try {
    const session = await requireDealerApi(request, options);
    return await live(session);
  } catch (error) {
    if (error instanceof DealerAuthError) {
      if (error.code === 'unauthorized' && dealerPreviewEnabled()) {
        return await preview();
      }
      return dealerAuthErrorResponse(error);
    }
    console.error(JSON.stringify({
      event: 'dealer_api_failed',
      message: error instanceof Error ? error.message : 'unknown',
    }));
    return NextResponse.json({ error: 'internal_error' }, { status: 500 });
  }
}
