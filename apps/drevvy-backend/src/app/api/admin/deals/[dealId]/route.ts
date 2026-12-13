import { adminJson, isAdminAuthFailure, requireAdminApi } from '@/lib/admin/guard';
import { loadDeal } from '@/lib/admin/repository';

export const dynamic = 'force-dynamic';

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ dealId: string }> },
) {
  const auth = await requireAdminApi({ fresh: true });
  if (isAdminAuthFailure(auth)) return auth;
  const { dealId } = await params;
  const loaded = await loadDeal(dealId);
  if (!loaded) return adminJson({ error: 'not_found' }, 404);
  return adminJson({ success: true, source: 'mock', data: loaded.deal });
}
