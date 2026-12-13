import type { Metadata } from 'next';

import { InboxDesk } from '@/components/dealer/inbox-desk';
import { loadDeskInbox } from '@/lib/dealer/desk-data';
import { deskFilterFromQuery } from '@/lib/dealer/inbox-selection';

import { withRooftopDesk } from '../rooftop-gate';

export const metadata: Metadata = { title: 'Inbox' };

export default function DealerInboxPage({
  searchParams,
}: {
  searchParams: Promise<{ filter?: string | string[] }>;
}) {
  return withRooftopDesk(async (session) => {
    const [desk, query] = await Promise.all([loadDeskInbox(session), searchParams]);
    return (
      <InboxDesk
        initialItems={desk.items}
        initialConversation={null}
        previewConversation={desk.preview}
        selectedId={null}
        initialFilter={deskFilterFromQuery(query.filter)}
      />
    );
  });
}
