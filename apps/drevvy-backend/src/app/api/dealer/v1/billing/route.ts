import { NextResponse } from 'next/server';

import { withDealerApi } from '@/lib/dealer/desk-api';
import { liveBilling } from '@/lib/dealer/live-store';
import { billingHttp } from '@/lib/dealer/mock';
import { authorizeBilling } from '@/lib/dealer/rooftop-auth';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  return withDealerApi(
    request,
    async (session) => {
      const gate = authorizeBilling(session, request.url);
      if (!gate.ok) return gate.response;
      const snapshot = await liveBilling(session, gate.rooftopIds);
      if (!snapshot) return NextResponse.json({ error: 'unavailable' }, { status: 503 });
      return NextResponse.json(snapshot);
    },
    () => {
      const result = billingHttp();
      return NextResponse.json(result.body, { status: result.status });
    },
    { fresh: true },
  );
}
