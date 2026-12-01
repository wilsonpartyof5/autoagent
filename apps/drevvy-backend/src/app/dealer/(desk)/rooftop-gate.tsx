import type { ReactNode } from 'react';

import { AdminOnlyNotice } from '@/components/dealer/admin-only-notice';
import {
  platformAdminWithoutRooftop,
  requireDealerPageSession,
  type DealerSession,
} from '@/lib/dealer/session';

export async function withRooftopDesk(
  render: (session: DealerSession | null) => Promise<ReactNode> | ReactNode,
): Promise<ReactNode> {
  const session = await requireDealerPageSession();
  if (platformAdminWithoutRooftop(session)) return <AdminOnlyNotice />;
  return render(session);
}
