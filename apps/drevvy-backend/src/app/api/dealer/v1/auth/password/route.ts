import { rejectDealerInspectBypass } from '@/lib/dealer/inspect-isolation';
import { DEALER_AUTH_MIN_RESPONSE_MS, handleDealerPasswordSignIn } from '@/lib/dealer/dealer-auth-http';
import { signInDealerWithPassword } from '@/lib/dealer/dealer-auth-send';

export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  const blocked = rejectDealerInspectBypass(request);
  if (blocked) return blocked;
  return handleDealerPasswordSignIn(request, {
    minResponseMs: DEALER_AUTH_MIN_RESPONSE_MS,
    signInWithPassword: signInDealerWithPassword,
  });
}
