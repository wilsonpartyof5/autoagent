import type { Metadata } from 'next';

import { SettingsPanel } from '@/components/dealer/settings-panel';
import { loadDeskBilling } from '@/lib/dealer/desk-data';

import { withRooftopDesk } from '../rooftop-gate';

export const metadata: Metadata = { title: 'Settings' };

export default function DealerSettingsPage() {
  return withRooftopDesk(async (session) => (
    <SettingsPanel
      billing={await loadDeskBilling(session)}
      profile={session ? { name: session.displayName, email: session.email } : null}
      rooftops={session?.rooftops ?? []}
    />
  ));
}
