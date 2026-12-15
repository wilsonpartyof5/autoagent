import { NextResponse } from 'next/server';

import { rejectDealerInspectBypass } from '@/lib/dealer/inspect-isolation';
import { handleListPendingDealers, identifyReviewAdmin } from '@/lib/dealer/verification-review';
import type { VerificationDb } from '@/lib/dealer/verification-store';
import { privateNoStore } from '@/lib/http/private-no-store';
import { createAdminClient } from '@/lib/supabase/admin';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const blocked = rejectDealerInspectBypass(request);
  if (blocked) return blocked;
  const admin = await identifyReviewAdmin();
  if (admin instanceof NextResponse) return admin;
  let db: VerificationDb;
  try {
    db = createAdminClient() as unknown as VerificationDb;
  } catch {
    return privateNoStore(NextResponse.json(
      { error: 'verification_unavailable', message: 'The review list is not available yet.' },
      { status: 503 },
    ));
  }
  return handleListPendingDealers(request, {
    identify: async () => admin,
    db,
  });
}
