'use client';

import { useEffect, useState, type FormEvent } from 'react';

import { INVITE_ROLES } from '@/lib/dealer/team-invite-roles';

type Rooftop = { id: string; name: string; role: string };

type InviteRow = { id: string; email: string; role: string; expiresAt: string };
type JoinRow = { id: string; email: string | null; emailDomain: string; createdAt: string };

export function TeamInvites({ rooftops }: { rooftops: readonly Rooftop[] }) {
  const [dealershipId, setDealershipId] = useState(rooftops[0]?.id ?? '');
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<string>(INVITE_ROLES[4]);
  const [link, setLink] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [invites, setInvites] = useState<InviteRow[]>([]);
  const [joins, setJoins] = useState<JoinRow[]>([]);

  useEffect(() => {
    if (!dealershipId) return;
    void load(dealershipId);
  }, [dealershipId]);

  async function load(id: string) {
    const response = await fetch(`/api/dealer/v1/team/invites?dealershipId=${encodeURIComponent(id)}`, {
      credentials: 'include',
    });
    const body = await response.json().catch(() => null) as {
      invites?: InviteRow[];
      joinRequests?: JoinRow[];
    } | null;
    if (!response.ok) {
      setError('Invites are not available yet.');
      return;
    }
    setError(null);
    setInvites(body?.invites ?? []);
    setJoins(body?.joinRequests ?? []);
  }

  async function createInvite(event: FormEvent) {
    event.preventDefault();
    setLink(null);
    setError(null);
    const response = await fetch('/api/dealer/v1/team/invites', {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, role, dealershipId }),
    });
    const body = await response.json().catch(() => null) as { link?: string; error?: string } | null;
    if (!response.ok || !body?.link) {
      setError(response.status === 429 ? 'Too many invites. Try again later.' : 'That invite was not created.');
      return;
    }
    setLink(body.link);
    setEmail('');
    await load(dealershipId);
  }

  async function decide(id: string, action: 'approve' | 'deny') {
    const response = await fetch(`/api/dealer/v1/team/join/${id}`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action, dealershipId }),
    });
    if (!response.ok) {
      setError('That request was not updated.');
      return;
    }
    await load(dealershipId);
  }

  if (rooftops.length === 0) {
    return (
      <div className="g card">
        <div className="t">Team</div>
        <p className="mut">An owner or GM can invite coworkers. Ask them for a link, or sign in and open Invites.</p>
      </div>
    );
  }

  return (
    <div className="row" style={{ gridTemplateColumns: '1fr' }}>
      <form className="g card invite-grid" onSubmit={(event) => { void createInvite(event); }}>
        <div>
          <div className="lab">Work email</div>
          <input className="inp" type="email" required value={email} onChange={(event) => setEmail(event.target.value)} placeholder="name@dealership.com" />
        </div>
        <div>
          <div className="lab">Role</div>
          <select className="inp" value={role} onChange={(event) => setRole(event.target.value)}>
            {INVITE_ROLES.map((item) => <option key={item} value={item}>{item}</option>)}
          </select>
        </div>
        <div>
          <div className="lab">Rooftop</div>
          <select className="inp" value={dealershipId} onChange={(event) => setDealershipId(event.target.value)}>
            {rooftops.map((rooftop) => <option key={rooftop.id} value={rooftop.id}>{rooftop.name}</option>)}
          </select>
        </div>
        <button className="btn" type="submit">Create invite link</button>
      </form>
      {link ? (
        <div className="g card">
          <div className="t">Copy this link</div>
          <p className="mut">Nothing is emailed. Send this link yourself. It works once they sign in with that work email.</p>
          <input className="inp" readOnly value={link} aria-label="Invite link" onFocus={(event) => event.currentTarget.select()} />
        </div>
      ) : null}
      {error ? <p className="dn" role="alert">{error}</p> : null}
      <div className="g card">
        <div className="t">Open invites</div>
        {invites.length === 0 ? <p className="mut">No open invites.</p> : (
          <ul>
            {invites.map((invite) => (
              <li key={invite.id}>{invite.email} · {invite.role}</li>
            ))}
          </ul>
        )}
      </div>
      <div className="g card">
        <div className="t">Requests to join</div>
        {joins.length === 0 ? <p className="mut">No one is waiting.</p> : joins.map((join) => (
          <p key={join.id}>
            {join.email ?? join.emailDomain}
            <button type="button" className="btn" onClick={() => { void decide(join.id, 'approve'); }}>Approve</button>
            <button type="button" className="btn2" onClick={() => { void decide(join.id, 'deny'); }}>Deny</button>
          </p>
        ))}
      </div>
    </div>
  );
}
