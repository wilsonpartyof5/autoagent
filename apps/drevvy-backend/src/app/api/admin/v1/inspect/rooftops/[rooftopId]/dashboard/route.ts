import { handleInspectDashboard } from '@/lib/admin/alpha-admin';
import { isAdminAuthFailure, requireAlphaAdminApi } from '@/lib/admin/guard';

export const dynamic = 'force-dynamic';

export async function GET(
  request: Request,
  { params }: { params: Promise<{ rooftopId: string }> },
) {
  const auth = await requireAlphaAdminApi({ fresh: true });
  if (isAdminAuthFailure(auth)) return auth;
  const { rooftopId } = await params;
  return handleInspectDashboard(request, rooftopId, 'dashboard');
}
