'use client';

import { useCallback, useEffect, useState } from 'react';

type ReviewDealer = {
  userId: string;
  email: string | null;
  emailDomain: string | null;
  videoCallDone: boolean;
  videoCallDoneAt: string | null;
  videoCallMarkedBy: string | null;
  createdAt: string;
};

export function VerificationReview() {
  const [dealers, setDealers] = useState<ReviewDealer[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});

  const load = useCallback(async (cursor: string | null, append: boolean) => {
    const url = cursor
      ? `/api/dealer/v1/verification/review?cursor=${encodeURIComponent(cursor)}`
      : '/api/dealer/v1/verification/review';
    const response = await fetch(url, { credentials: 'include' });
    const body = await response.json().catch(() => null) as {
      error?: string;
      dealers?: ReviewDealer[];
      nextCursor?: string | null;
    } | null;
    if (!response.ok) {
      setError(response.status === 403
        ? 'You don’t have access to review dealerships.'
        : 'The review list is not available yet.');
      return;
    }
    setError(null);
    setDealers((current) => append ? [...current, ...(body?.dealers ?? [])] : (body?.dealers ?? []));
    setNextCursor(body?.nextCursor ?? null);
  }, []);

  useEffect(() => {
    void load(null, false);
  }, [load]);

  async function act(userId: string, action: 'video_call' | 'approve' | 'reject', override = false) {
    setPendingId(userId);
    setError(null);
    const response = await fetch(`/api/dealer/v1/verification/review/${userId}`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action,
        override,
        note: notes[userId] ?? '',
      }),
    });
    const body = await response.json().catch(() => null) as { message?: string } | null;
    setPendingId(null);
    if (!response.ok) {
      setError(body?.message ?? 'That update did not save.');
      return;
    }
    await load(null, false);
  }

  return (
    <div className="row" style={{ gridTemplateColumns: '1fr' }}>
      <div className="g card">
        <div className="t">Dealerships waiting to be verified</div>
        <p className="mut">
          Mark the welcome video call, then approve. Approving without the call needs a short note. Approval is what lets them message shoppers.
        </p>
      </div>
      {error ? <p className="dn" role="alert">{error}</p> : null}
      <div className="g card">
        <table className="tbl">
          <thead>
            <tr>
              <th>Email</th>
              <th>Domain</th>
              <th>Waiting since</th>
              <th>Video call</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {dealers.length === 0 ? (
              <tr>
                <td colSpan={5}>No dealerships are waiting.</td>
              </tr>
            ) : dealers.map((dealer) => (
              <tr key={dealer.userId}>
                <td>{dealer.email ?? 'Work email on file'}</td>
                <td>{dealer.emailDomain ?? '—'}</td>
                <td>{dealer.createdAt.slice(0, 10)}</td>
                <td>
                  {dealer.videoCallDone
                    ? `Done${dealer.videoCallMarkedBy ? ` · ${dealer.videoCallMarkedBy.slice(0, 8)}` : ''}`
                    : 'Not yet'}
                </td>
                <td>
                  <button
                    type="button"
                    className="btn2"
                    disabled={pendingId === dealer.userId || dealer.videoCallDone}
                    onClick={() => { void act(dealer.userId, 'video_call'); }}
                  >
                    Video call done
                  </button>
                  <button
                    type="button"
                    className="btn"
                    disabled={pendingId === dealer.userId}
                    onClick={() => { void act(dealer.userId, 'approve', !dealer.videoCallDone); }}
                  >
                    Approve
                  </button>
                  <button
                    type="button"
                    className="btn2"
                    disabled={pendingId === dealer.userId}
                    onClick={() => { void act(dealer.userId, 'reject'); }}
                  >
                    Reject
                  </button>
                  {!dealer.videoCallDone ? (
                    <input
                      className="inp"
                      aria-label={`Override note for ${dealer.email ?? 'this dealership'}`}
                      placeholder="Override note if the call has not happened"
                      value={notes[dealer.userId] ?? ''}
                      onChange={(event) => {
                        setNotes((current) => ({ ...current, [dealer.userId]: event.target.value }));
                      }}
                    />
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {nextCursor ? (
          <button type="button" className="btn2" onClick={() => { void load(nextCursor, true); }}>
            Load more
          </button>
        ) : null}
      </div>
    </div>
  );
}
