import type { Metadata } from 'next';

import { InboxDesk } from '@/components/dealer/inbox-desk';
import { loadDeskInbox } from '@/lib/dealer/desk-data';

import { withRooftopDesk } from '../rooftop-gate';

export const metadata: Metadata = { title: 'Inbox' };

export default function DealerInboxPage() {
  return withRooftopDesk(async (session) => {
    const desk = await loadDeskInbox(session);
    return (
      <InboxDesk
        initialItems={desk.items}
        initialConversation={null}
        previewConversation={desk.preview}
        selectedId={null}
      />
    );
  });
}
