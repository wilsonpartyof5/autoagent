import type { Metadata } from 'next';

import { AnalyticsPanel } from '@/components/dealer/analytics-panel';
import { loadDeskAnalytics } from '@/lib/dealer/desk-data';

import { withRooftopDesk } from '../rooftop-gate';

export const metadata: Metadata = { title: 'Analytics' };

export default function DealerAnalyticsPage() {
  return withRooftopDesk(async (session) => (
    <AnalyticsPanel summaries={await loadDeskAnalytics(session)} />
  ));
}
