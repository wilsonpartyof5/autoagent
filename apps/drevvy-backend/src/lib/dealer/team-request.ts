import { NextResponse } from 'next/server';

import {
  dealerAuthErrorResponse,
  DealerAuthError,
  requireDealerApi,
  requireDeskSession,
} from './session';
import { createTeamStore } from './team-invites-store';
import { teamIpHash, type TeamDeps } from './team-invites-http';

export async function teamDeps(request: Request, mode: 'desk' | 'rooftop'): Promise<TeamDeps | NextResponse> {
  try {
    const session = mode === 'rooftop'
      ? await requireDealerApi(request)
      : await requireDeskSession(request);
    if (session.source !== 'live') {
      return NextResponse.json({ error: 'forbidden' }, { status: 403 });
    }
    return {
      actor: {
        userId: session.userId,
        email: session.email,
        rooftops: session.rooftops,
      },
      store: createTeamStore(),
      origin: inviteOrigin(request),
      ipHash: teamIpHash(request),
    };
  } catch (error) {
    if (error instanceof DealerAuthError) return dealerAuthErrorResponse(error);
    throw error;
  }
}

function inviteOrigin(request: Request): string {
  const url = new URL(request.url);
  if (url.hostname === 'admin.drevvy.com' || url.hostname === 'localhost' || url.hostname === '127.0.0.1') {
    return url.origin;
  }
  return 'https://admin.drevvy.com';
}
