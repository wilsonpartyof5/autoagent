import { VerificationReview } from '@/components/dealer/verification-review';
import { requireDealerPageSession } from '@/lib/dealer/session';

export const metadata = { title: 'Verify dealerships' };

export default async function DealerReviewPage() {
  const session = await requireDealerPageSession();
  if (session?.platformAdmin !== true) {
    return <p className="dn">You don’t have access to review dealerships.</p>;
  }
  return <VerificationReview />;
}
