import { rejectDealerInspectBypass } from '@/lib/dealer/inspect-isolation';
import { DEALER_AUTH_MIN_RESPONSE_MS, handleDealerPasswordUpdate } from '@/lib/dealer/dealer-auth-http';
import { updateDealerPassword } from '@/lib/dealer/dealer-auth-send';
import { createClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  const blocked = rejectDealerInspectBypass(request);
  if (blocked) return blocked;
  const supabase = await createClient();
  const { data } = await supabase.auth.getUser();
  return handleDealerPasswordUpdate(request, {
    minResponseMs: DEALER_AUTH_MIN_RESPONSE_MS,
    sessionEmail: data.user?.email ?? null,
    updatePassword: updateDealerPassword,
  });
}
