import type { Metadata } from 'next';
import { notFound } from 'next/navigation';

import { InboxDesk } from '@/components/dealer/inbox-desk';
import { loadDeskConversation } from '@/lib/dealer/desk-data';

import { withRooftopDesk } from '../../rooftop-gate';

export const metadata: Metadata = { title: 'Conversation' };

export default function DealerConversationPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  return withRooftopDesk(async (session) => {
    const { id } = await params;
    const desk = await loadDeskConversation(session, id);
    if (!desk.conversation) notFound();
    return (
      <InboxDesk
        initialItems={desk.items}
        initialConversation={desk.conversation}
        selectedId={id}
      />
    );
  });
}
