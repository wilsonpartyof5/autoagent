import { rejectDealerInspectBypass } from '@/lib/dealer/inspect-isolation';
import { DEALER_AUTH_MIN_RESPONSE_MS, handleDealerSignInCode } from '@/lib/dealer/dealer-auth-http';
import { sendDealerSignInCode } from '@/lib/dealer/dealer-auth-send';

export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  const blocked = rejectDealerInspectBypass(request);
  if (blocked) return blocked;
  return handleDealerSignInCode(request, {
    minResponseMs: DEALER_AUTH_MIN_RESPONSE_MS,
    sendSignInCode: sendDealerSignInCode,
  });
}
