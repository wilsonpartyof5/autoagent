import type { ReactNode } from 'react';

import { AdminOnlyNotice } from '@/components/dealer/admin-only-notice';
import {
  platformAdminWithoutRooftop,
  requireDealerPageSession,
  type DealerSession,
} from '@/lib/dealer/session';

export async function withRooftopDesk(
  render: (session: DealerSession | null) => Promise<ReactNode> | ReactNode,
  options?: { fresh?: boolean },
): Promise<ReactNode> {
  const session = await requireDealerPageSession(options);
  if (platformAdminWithoutRooftop(session)) return <AdminOnlyNotice />;
  return render(session);
}
