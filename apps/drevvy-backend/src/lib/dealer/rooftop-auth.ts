import { NextResponse } from 'next/server';

import { parseRooftopQuery } from './live-store';
import { errorStatus } from './mock';
import {
  billingRooftopIds,
  DealerAuthError,
  dealerAuthErrorResponse,
  ownerGmOnRooftop,
  type DealerSession,
} from './session';

export function forbiddenRooftopResponse(): NextResponse {
  return NextResponse.json({ error: 'forbidden' }, { status: errorStatus('forbidden') });
}

export type BillingGate =
  | { ok: true; rooftopIds: string[] }
  | { ok: false; response: NextResponse };

/** 403 unless this caller is owner or gm on the selected rooftop. */
export function authorizeBilling(session: DealerSession, url: string): BillingGate {
  try {
    return { ok: true, rooftopIds: billingRooftopIds(session, parseRooftopQuery(url)) };
  } catch (error) {
    if (error instanceof DealerAuthError) {
      return { ok: false, response: dealerAuthErrorResponse(error) };
    }
    throw error;
  }
}

/** 403 unless this caller is owner or gm on the lead's rooftop. Null means the write may proceed. */
export function authorizeMarkSold(session: DealerSession, rooftopId: string): NextResponse | null {
  if (ownerGmOnRooftop(session, rooftopId)) return null;
  return forbiddenRooftopResponse();
}
