import { NextResponse } from 'next/server';

import { rejectDealerInspectBypass } from '@/lib/dealer/inspect-isolation';
import { handleCreateInvite, handleListInvites } from '@/lib/dealer/team-invites-http';
import { teamDeps } from '@/lib/dealer/team-request';

export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  const blocked = rejectDealerInspectBypass(request);
  if (blocked) return blocked;
  const deps = await teamDeps(request, 'rooftop');
  if (deps instanceof NextResponse) return deps;
  return handleCreateInvite(request, deps);
}

export async function GET(request: Request) {
  const blocked = rejectDealerInspectBypass(request);
  if (blocked) return blocked;
  const deps = await teamDeps(request, 'rooftop');
  if (deps instanceof NextResponse) return deps;
  const dealershipId = new URL(request.url).searchParams.get('dealershipId') ?? '';
  return handleListInvites(dealershipId, deps);
}
