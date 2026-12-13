import type { InspectSummary } from '@/lib/admin/alpha-admin';
import { dealerRoleLabel, mapCanonicalDealerRole } from '@/lib/dealer/roles';

export function AlphaInspectPanel({ summary }: { summary: InspectSummary }) {
  const name = summary.inspect.rooftopName;
  return (
    <section className="space-y-4">
      <div
        role="status"
        style={{
          position: 'sticky',
          top: 0,
          zIndex: 5,
          padding: '14px 16px',
          borderRadius: 12,
          background: '#7a1f1f',
          color: '#fff',
          fontWeight: 700,
        }}
      >
        Alpha Admin viewing {name} — Read-only inspection (audited)
      </div>
      <article className="g card">
        <div className="lab">Alpha Admin</div>
        <div className="h1" style={{ marginTop: 4 }}>{name}</div>
        <p className="mut">
          Read-only inspection. Nothing on this page can send a message, share numbers, or mark a car sold.
        </p>
        <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
          <button className="btn" type="button" disabled aria-disabled="true">Send reply</button>
          <button className="btn" type="button" disabled aria-disabled="true">Share numbers</button>
          <button className="btn" type="button" disabled aria-disabled="true">Mark sold</button>
        </div>
      </article>
      <div className="row" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))' }}>
        <article className="g card">
          <div className="t">Inbox</div>
          <p>Open {summary.inbox.open}</p>
          <p>Awaiting reply {summary.inbox.awaitingReply}</p>
          <p>Sold {summary.inbox.sold}</p>
        </article>
        <article className="g card">
          <div className="t">Analytics</div>
          <p>Conversations {summary.analytics.conversations}</p>
          <p>Replied {summary.analytics.replied}</p>
          <p>OTD shares {summary.analytics.otdShares}</p>
          <p>Itemized {summary.analytics.itemized}</p>
          <p>Marked sold {summary.analytics.markedSold}</p>
        </article>
        <article className="g card">
          <div className="t">Team</div>
          {summary.team.length === 0 ? <p className="mut">No memberships on this rooftop.</p> : null}
          {summary.team.map((row) => (
            <p key={row.role}>
              {dealerRoleLabel(mapCanonicalDealerRole(row.role))} · {row.count}
            </p>
          ))}
        </article>
      </div>
    </section>
  );
}
