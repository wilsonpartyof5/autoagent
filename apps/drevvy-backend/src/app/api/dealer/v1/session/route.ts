import { NextResponse } from 'next/server';

import { rejectDealerInspectBypass } from '@/lib/dealer/inspect-isolation';
import {
  DealerAuthError,
  dealerAuthErrorResponse,
  dealerPreviewEnabled,
  publicDealerSession,
  requireDeskSession,
} from '@/lib/dealer/session';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const blocked = rejectDealerInspectBypass(request);
  if (blocked) return blocked;
  try {
    const session = await requireDeskSession(request);
    return NextResponse.json(publicDealerSession(session));
  } catch (error) {
    if (error instanceof DealerAuthError) {
      if (error.code === 'unauthorized' && dealerPreviewEnabled()) {
        return NextResponse.json({ source: 'mock', preview: true });
      }
      return dealerAuthErrorResponse(error);
    }
    console.error(JSON.stringify({
      event: 'dealer_session_failed',
      message: error instanceof Error ? error.message : 'unknown',
    }));
    return NextResponse.json({ error: 'internal_error' }, { status: 500 });
  }
}
