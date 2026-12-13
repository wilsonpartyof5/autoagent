import { handlePlatformKpis } from '@/lib/admin/alpha-admin';
import { isAdminAuthFailure, requireAdminApi } from '@/lib/admin/guard';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const auth = await requireAdminApi({ fresh: true });
  if (isAdminAuthFailure(auth)) return auth;
  return handlePlatformKpis(request);
}
