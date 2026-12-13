import Link from 'next/link';

import { AlphaInspectPanel } from '@/components/admin/alpha-inspect-panel';
import { readAlphaInspect } from '@/lib/admin/alpha-admin';
import { requireAlphaAdmin } from '@/lib/admin/guard';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Alpha Admin inspection | Drevvy' };

export default async function AlphaInspectPage({
  params,
}: {
  params: Promise<{ rooftopId: string }>;
}) {
  const admin = await requireAlphaAdmin({ fresh: true });
  const { rooftopId } = await params;
  const result = await readAlphaInspect({ principal: admin, rooftopId });
  if (!result.summary) {
    return (
      <section className="g card">
        <div className="lab">Alpha Admin</div>
        <div className="h1">Inspection unavailable</div>
        <p className="mut">
          {result.error === 'audit_failed'
            ? 'The inspection was not recorded, so no rooftop data was loaded.'
            : 'This rooftop is not available for inspection.'}
        </p>
        <Link href="/admin/dashboard">Back to Alpha Admin</Link>
      </section>
    );
  }
  return <AlphaInspectPanel summary={result.summary} />;
}
