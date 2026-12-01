import type { Metadata } from 'next';
import { redirect } from 'next/navigation';

import {
  GlobalMessagingDenied,
  GlobalMessagingUnavailable,
  GlobalThreadListView,
} from '@/components/dealer/global-messaging-desk';
import { loadGlobalThreadListForCurrentAdmin } from '@/lib/dealer/global-messaging';
import { DealerAuthError } from '@/lib/dealer/session';

export const metadata: Metadata = { title: 'Global messaging' };

export const dynamic = 'force-dynamic';

export default async function GlobalMessagingPage() {
  try {
    const listed = await loadGlobalThreadListForCurrentAdmin();
    if (!listed) return <GlobalMessagingUnavailable />;
    return <GlobalThreadListView threads={listed.threads} capped={listed.capped} />;
  } catch (error) {
    if (error instanceof DealerAuthError && error.status === 401) redirect('/dealer/login');
    if (error instanceof DealerAuthError && error.status === 403) return <GlobalMessagingDenied />;
    throw error;
  }
}
