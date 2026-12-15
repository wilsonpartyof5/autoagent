'use client';

import { useState, type FormEvent } from 'react';

export function JoinDealership() {
  const [website, setWebsite] = useState('');
  const [message, setMessage] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setMessage(null);
    const response = await fetch('/api/dealer/v1/team/join', {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ website }),
    });
    const body = await response.json().catch(() => null) as { message?: string; status?: string } | null;
    if (!response.ok) {
      setMessage(body?.message ?? 'That request was not sent.');
      return;
    }
    setMessage(body?.status === 'pending'
      ? 'Your request is already with the owner.'
      : 'The owner can approve you. You can sign in, and messaging stays off until they do.');
  }

  return (
    <form className="g card" style={{ padding: 28, maxWidth: 640 }} onSubmit={(event) => { void submit(event); }}>
      <div className="h1">Ask to join your dealership</div>
      <p className="mut">If your work email is on the dealership’s website, the owner or GM can let you in. This does not message the store.</p>
      <input className="inp" required value={website} onChange={(event) => setWebsite(event.target.value)} placeholder="https://yourstore.com" aria-label="Dealership website" />
      <button className="btn" type="submit">Request to join</button>
      {message ? <p role="status">{message}</p> : null}
    </form>
  );
}
