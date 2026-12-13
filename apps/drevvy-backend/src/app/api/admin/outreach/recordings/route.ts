import { NextRequest, NextResponse } from 'next/server';

import { adminJson, isAdminAuthFailure, requireAdminApi } from '@/lib/admin/guard';
import { safeRecordingPath } from '@/lib/brain/telnyx';
import { createAdminClient } from '@/lib/supabase/admin';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  const auth = await requireAdminApi({ fresh: true });
  if (isAdminAuthFailure(auth)) return auth;

  const path = safeRecordingPath(request.nextUrl.searchParams.get('path') ?? '');
  if (!path) return adminJson({ error: 'not_found' }, 404);
  if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    return adminJson({ error: 'not_found' }, 404);
  }

  const admin = createAdminClient();
  const { data, error } = await admin.storage.from('call-recordings').download(path);
  if (error || !data) return adminJson({ error: 'not_found' }, 404);

  const bytes = Buffer.from(await data.arrayBuffer());
  return new NextResponse(bytes, {
    headers: {
      'Content-Type': 'audio/mpeg',
      'Content-Length': String(bytes.byteLength),
      'Cache-Control': 'private, no-store',
      'Content-Disposition': 'inline; filename="call.mp3"',
    },
  });
}
