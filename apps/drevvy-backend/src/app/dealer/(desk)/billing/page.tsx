import { SettingsPanel } from '@/components/dealer/settings-panel';
import { loadDeskBilling } from '@/lib/dealer/desk-data';
import { dealerPasswordSignInEnabled } from '@/lib/dealer/password-sign-in-flag';

import { withRooftopDesk } from '../rooftop-gate';

export const metadata = { title: 'Billing' };

export default function DealerBillingPage() {
  return withRooftopDesk(async (session) => (
    <SettingsPanel
      billing={await loadDeskBilling(session)}
      profile={session ? { name: session.displayName, email: session.email } : null}
      rooftops={session?.rooftops ?? []}
      passwordSignInEnabled={dealerPasswordSignInEnabled()}
    />
  ), { fresh: true });
}
