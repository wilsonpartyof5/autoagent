import Link from 'next/link';

export function AdminOnlyNotice() {
  return (
    <section className="g card" style={{ padding: 20 }}>
      <div className="h1">No rooftop membership</div>
      <p className="mut" style={{ marginTop: 8 }}>
        This platform-admin account is not linked to a dealership. Inbox, analytics,
        billing, and team pages stay closed so they cannot show another rooftop.
        Global messaging is the cross-dealer view.
      </p>
      <p style={{ marginTop: 16 }}>
        <Link className="btn" href="/dealer/global">Open Global messaging</Link>
      </p>
    </section>
  );
}
