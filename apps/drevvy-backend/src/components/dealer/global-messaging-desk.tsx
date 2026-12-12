import Link from 'next/link';

import type { GlobalThreadDetail, GlobalThreadSummary } from '@/lib/dealer/global-messaging';
import { LocalStamp } from './local-stamp';

function stateLabel(thread: Pick<GlobalThreadSummary, 'needsReply' | 'stageLabel'>): string {
  if (thread.needsReply) return 'Needs reply';
  return thread.stageLabel;
}

export function GlobalThreadListView({
  threads,
  capped,
  selectedId = null,
}: {
  threads: GlobalThreadSummary[];
  capped: boolean;
  selectedId?: string | null;
}) {
  return (
    <section className="g card" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <p className="mut">
        Read-only. Every dealership, shopper first name only.
        There is no read cursor, so Needs reply means the latest message is still waiting on the dealership.
      </p>
      {capped ? (
        <p className="mut">Showing the {threads.length} newest opened conversations.</p>
      ) : null}
      {threads.length === 0 ? (
        <p className="mut" style={{ padding: 16 }}>No shopper conversations yet.</p>
      ) : threads.map((thread) => {
        const selected = thread.dealId === selectedId;
        return (
          <Link
            key={thread.dealId}
            href={`/dealer/global/${thread.dealId}`}
            className={`lead${selected ? ' on' : ''}`}
            aria-current={selected ? 'page' : undefined}
          >
            <div className="av">{thread.shopperFirstName.slice(0, 1)}</div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                <b>
                  {thread.shopperFirstName}
                  {thread.qa ? <span className="chip" style={{ marginLeft: 8 }}>QA</span> : null}
                </b>
                <span className="mut"><LocalStamp iso={thread.lastMessageAt} /></span>
              </div>
              <div className="mut">{thread.dealershipName}</div>
              <div className="mut">{stateLabel(thread)}</div>
              <div
                style={{
                  fontSize: 12,
                  marginTop: 4,
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                }}
              >
                {thread.lastMessagePreview}
              </div>
            </div>
          </Link>
        );
      })}
    </section>
  );
}

function authorLabel(author: GlobalThreadDetail['messages'][number]['author']): string {
  if (author === 'shopper') return 'Shopper';
  if (author === 'salesperson') return 'Dealership';
  return 'Drevvy';
}

export function GlobalThreadDetailView({ thread }: { thread: GlobalThreadDetail }) {
  return (
    <section className="g card" style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div>
        <Link href="/dealer/global" className="mut">Global messaging</Link>
        <div className="h1" style={{ marginTop: 8 }}>
          {thread.shopperFirstName}
          {thread.qa ? <span className="chip" style={{ marginLeft: 8 }}>QA</span> : null}
        </div>
        <p className="mut" style={{ marginTop: 4 }}>
          {thread.dealershipName} · {stateLabel(thread)}
        </p>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {thread.messages.length === 0 ? (
          <p className="mut">No messages in this conversation.</p>
        ) : thread.messages.map((message) => (
          <div key={message.id}>
            <div className="mut" style={{ marginBottom: 4 }}>
              {authorLabel(message.author)} · <LocalStamp iso={message.sentAt} />
            </div>
            <div className={`bub ${message.author === 'shopper' ? 'them' : 'me'}`}>
              <div style={{ whiteSpace: 'pre-wrap' }}>{message.body}</div>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

export function GlobalMessagingDenied() {
  return (
    <section className="g card" style={{ padding: 20 }}>
      <div className="h1">Global messaging</div>
      <p className="mut" style={{ marginTop: 8 }}>
        This view is limited to platform admins.
      </p>
    </section>
  );
}

export function GlobalMessagingUnavailable() {
  return (
    <section className="g card" style={{ padding: 20 }}>
      <div className="h1">Global messaging</div>
      <p className="mut" style={{ marginTop: 8 }}>
        Global messaging is unavailable right now.
      </p>
    </section>
  );
}
