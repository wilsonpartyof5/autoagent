import { handleInspectRooftopList } from '@/lib/admin/alpha-admin';
import { isAdminAuthFailure, requireAlphaAdminApi } from '@/lib/admin/guard';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const auth = await requireAlphaAdminApi({ fresh: true });
  if (isAdminAuthFailure(auth)) return auth;
  return handleInspectRooftopList(request);
}
