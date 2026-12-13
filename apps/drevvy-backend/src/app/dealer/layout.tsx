import type { Metadata } from 'next';
import type { ReactNode } from 'react';

import { GlassRoot, GlassThemeScript } from '@/components/glass/glass-theme';
import { dealerPreviewEnabled, loadDealerPageSession } from '@/lib/dealer/session';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: {
    default: 'Drevvy Desk',
    template: '%s · Drevvy Desk',
  },
  robots: { index: false, follow: false },
};

export default async function DealerLayout({ children }: { children: ReactNode }) {
  let rooftops: Array<{ id: string; name: string }> = [];
  let canSwitchAllRooftops = false;
  let allowDemoFixtures = false;
  try {
    const session = await loadDealerPageSession();
    if (session?.source === 'live') {
      rooftops = session.rooftops.map((rooftop) => ({ id: rooftop.id, name: rooftop.name }));
      canSwitchAllRooftops = session.canSwitchAllRooftops;
    } else if (session?.source === 'demo') {
      rooftops = session.rooftops.map((rooftop) => ({ id: rooftop.id, name: rooftop.name }));
      canSwitchAllRooftops = session.canSwitchAllRooftops;
      allowDemoFixtures = true;
    } else {
      allowDemoFixtures = dealerPreviewEnabled();
    }
  } catch {
    rooftops = [];
    allowDemoFixtures = false;
  }

  return (
    <>
      <GlassThemeScript />
      <GlassRoot
        rooftops={rooftops}
        canSwitchAllRooftops={canSwitchAllRooftops}
        allowDemoFixtures={allowDemoFixtures}
      >
        {children}
      </GlassRoot>
    </>
  );
}
