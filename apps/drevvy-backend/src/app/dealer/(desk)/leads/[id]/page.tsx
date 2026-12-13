import type { Metadata } from 'next';
import { notFound } from 'next/navigation';

import { InboxDesk } from '@/components/dealer/inbox-desk';
import { loadDeskConversation } from '@/lib/dealer/desk-data';
import { deskFilterFromQuery } from '@/lib/dealer/inbox-selection';

import { withRooftopDesk } from '../../rooftop-gate';

export const metadata: Metadata = { title: 'Conversation' };

export default function DealerConversationPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ filter?: string | string[] }>;
}) {
  return withRooftopDesk(async (session) => {
    const [{ id }, query] = await Promise.all([params, searchParams]);
    if (!id) notFound();
    const desk = await loadDeskConversation(session, id);
    if (!desk.conversation) notFound();
    return (
      <InboxDesk
        initialItems={desk.items}
        initialConversation={desk.conversation}
        selectedId={id}
        initialFilter={deskFilterFromQuery(query.filter)}
      />
    );
  });
}
