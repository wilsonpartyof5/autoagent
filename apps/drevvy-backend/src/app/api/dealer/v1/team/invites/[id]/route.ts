import { NextResponse } from 'next/server';

import { rejectDealerInspectBypass } from '@/lib/dealer/inspect-isolation';
import { handleRevokeInvite } from '@/lib/dealer/team-invites-http';
import { teamDeps } from '@/lib/dealer/team-request';

export const dynamic = 'force-dynamic';

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const blocked = rejectDealerInspectBypass(request);
  if (blocked) return blocked;
  const deps = await teamDeps(request, 'rooftop');
  if (deps instanceof NextResponse) return deps;
  const { id } = await params;
  const dealershipId = new URL(request.url).searchParams.get('dealershipId') ?? '';
  return handleRevokeInvite(id, dealershipId, deps);
}
