import { adminJson, isAdminAuthFailure, requireAdminApi } from '@/lib/admin/guard';
import { loadShopper } from '@/lib/admin/repository';

export const dynamic = 'force-dynamic';

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await requireAdminApi({ fresh: true });
  if (isAdminAuthFailure(auth)) return auth;
  const { id } = await params;
  const loaded = await loadShopper(id);
  if (!loaded) return adminJson({ error: 'not_found' }, 404);
  return adminJson({
    success: true,
    source: 'mock',
    data: {
      shopper: {
        id: loaded.shopper.id,
        name: loaded.shopper.name,
        email: loaded.shopper.email,
        subscription: loaded.shopper.subscription,
        signedUpAt: loaded.shopper.signedUpAt,
      },
      cards: loaded.cards,
    },
  });
}
