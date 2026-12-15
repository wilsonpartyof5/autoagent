import { NextResponse } from 'next/server';

import { rejectDealerInspectBypass } from '@/lib/dealer/inspect-isolation';
import { handleAcceptInvite } from '@/lib/dealer/team-invites-http';
import { teamDeps } from '@/lib/dealer/team-request';

export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  const blocked = rejectDealerInspectBypass(request);
  if (blocked) return blocked;
  const deps = await teamDeps(request, 'desk');
  if (deps instanceof NextResponse) return deps;
  return handleAcceptInvite(request, deps);
}
