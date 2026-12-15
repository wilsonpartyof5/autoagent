'use client';

import Link from 'next/link';
import { useState } from 'react';

export function AcceptInviteLink({ token }: { token: string }) {
  const [message, setMessage] = useState<string | null>(null);

  async function accept() {
    setMessage(null);
    const response = await fetch('/api/dealer/v1/team/accept', {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    const body = await response.json().catch(() => null) as { redirectTo?: string; error?: string } | null;
    if (response.status === 401) {
      setMessage('Sign in with the invited work email, then open this link again.');
      return;
    }
    if (!response.ok || !body?.redirectTo) {
      setMessage('This invite is not for the email you are signed in with.');
      return;
    }
    window.location.assign(body.redirectTo);
  }

  return (
    <div className="g card" style={{ padding: 28, maxWidth: 640, margin: '40px auto', width: 'min(640px, calc(100% - 32px))' }}>
      <div className="h1">You’re invited to the desk</div>
      <p className="mut">Sign in with the work email on the invite. We don’t email the link. Accepting adds you to that rooftop.</p>
      <button type="button" className="btn" onClick={() => { void accept(); }}>Accept invite</button>
      {message ? <p role="alert">{message}</p> : null}
      <p><Link href="/dealer/login">Sign in</Link></p>
    </div>
  );
}
