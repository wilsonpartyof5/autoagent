import type { Metadata } from 'next';
import { notFound, redirect } from 'next/navigation';

import {
  GlobalMessagingDenied,
  GlobalMessagingUnavailable,
  GlobalThreadDetailView,
} from '@/components/dealer/global-messaging-desk';
import { loadGlobalThreadForCurrentAdmin } from '@/lib/dealer/global-messaging';
import { DealerAuthError } from '@/lib/dealer/session';

export const metadata: Metadata = { title: 'Conversation' };

export const dynamic = 'force-dynamic';

export default async function GlobalThreadPage({
  params,
}: {
  params: Promise<{ dealId: string }>;
}) {
  const { dealId } = await params;
  try {
    const result = await loadGlobalThreadForCurrentAdmin(dealId);
    if (result.status === 'unavailable') return <GlobalMessagingUnavailable />;
    if (result.status === 'not_found') notFound();
    return <GlobalThreadDetailView thread={result.thread} />;
  } catch (error) {
    if (error instanceof DealerAuthError && error.status === 401) redirect('/dealer/login');
    if (error instanceof DealerAuthError && error.status === 403) return <GlobalMessagingDenied />;
    throw error;
  }
}
