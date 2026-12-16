import { rejectDealerInspectBypass } from '@/lib/dealer/inspect-isolation';
import { handleDealerOnboarding } from '@/lib/dealer/self-serve-onboarding';
import {
  createSupabaseOnboardingRepository,
  loadVerifiedOnboardingUser,
} from '@/lib/dealer/self-serve-onboarding-store';
import { createTeamStore } from '@/lib/dealer/team-invites-store';

export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  const blocked = rejectDealerInspectBypass(request);
  if (blocked) return blocked;
  const team = createTeamStore();
  return handleDealerOnboarding(request, {
    getUser: loadVerifiedOnboardingUser,
    repository: createSupabaseOnboardingRepository(),
    rejectedMailbox: (email) => team.rejectedMailbox(email),
  });
}
