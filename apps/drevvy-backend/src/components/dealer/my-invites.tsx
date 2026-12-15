'use client';

import { useEffect, useState } from 'react';

type Invite = { id: string; dealershipName: string | null; role: string; email: string };

export function MyInvites() {
  const [invites, setInvites] = useState<Invite[]>([]);
  const [message, setMessage] = useState<string | null>('Checking invites…');
  const [signedOut, setSignedOut] = useState(false);

  useEffect(() => {
    void fetch('/api/dealer/v1/team/mine', { credentials: 'include' })
      .then(async (response) => {
        const body = await response.json().catch(() => null) as { invites?: Invite[] } | null;
        if (!response.ok) {
          setSignedOut(true);
          setMessage('Sign in with the work email on the invite.');
          return;
        }
        setSignedOut(false);
        setMessage(null);
        setInvites(body?.invites ?? []);
      })
      .catch(() => setMessage('Invites are not available yet.'));
  }, []);

  async function accept(inviteId: string) {
    const response = await fetch('/api/dealer/v1/team/accept', {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ inviteId }),
    });
    const body = await response.json().catch(() => null) as { redirectTo?: string } | null;
    if (!response.ok || !body?.redirectTo) {
      setMessage('That invite could not be accepted.');
      return;
    }
    window.location.assign(body.redirectTo);
  }

  return (
    <div className="g card" style={{ padding: 28, maxWidth: 640, width: 'min(640px, calc(100% - 32px))' }}>
      <div className="h1">Your invites</div>
      <p className="mut">These are invites for the work email you signed in with. Nothing was emailed from Drevvy.</p>
      {message ? <p className="dn" role="status">{message}</p> : null}
      {signedOut ? null : invites.length === 0 && !message ? <p>No invite is waiting on this email.</p> : invites.map((invite) => (
        <p key={invite.id}>
          {invite.dealershipName ?? 'A dealership'} · {invite.role}
          <button type="button" className="btn" onClick={() => { void accept(invite.id); }}>Accept</button>
        </p>
      ))}
    </div>
  );
}
