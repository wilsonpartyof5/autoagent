import { AlphaAdminDashboard } from '@/components/admin/alpha-admin-dashboard';
import { readAlphaDashboard, clampKpiDays } from '@/lib/admin/alpha-admin';
import { requireAlphaAdmin } from '@/lib/admin/guard';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Alpha Admin | Drevvy' };

export default async function AlphaAdminDashboardPage({
  searchParams,
}: {
  searchParams: Promise<{ days?: string }>;
}) {
  const admin = await requireAlphaAdmin({ fresh: true });
  const params = await searchParams;
  const days = clampKpiDays(Number(params.days ?? '30'));
  const dashboard = await readAlphaDashboard({ principal: admin, days });
  return (
    <AlphaAdminDashboard
      kpis={dashboard.kpis}
      rooftops={dashboard.rooftops}
      error={dashboard.error}
    />
  );
}
