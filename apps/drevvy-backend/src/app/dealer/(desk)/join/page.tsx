import { JoinDealership } from '@/components/dealer/join-dealership';
import { requireDealerPageSession } from '@/lib/dealer/session';

export const metadata = { title: 'Join your dealership' };

export default async function DealerJoinPage() {
  await requireDealerPageSession();
  return <JoinDealership />;
}
