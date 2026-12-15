import { MyInvites } from '@/components/dealer/my-invites';
import { requireDealerPageSession } from '@/lib/dealer/session';

export const metadata = { title: 'Invites' };

export default async function DealerInvitesPage() {
  await requireDealerPageSession();
  return <MyInvites />;
}
