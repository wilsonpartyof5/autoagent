'use client';

import { useEffect, useState, type FormEvent } from 'react';

import {
  DEALER_CODE_BUTTON,
  DEALER_CODE_FIELD_LABEL,
  DEALER_CODE_PROMPT,
  DEALER_CODE_UNAVAILABLE,
  DEALER_OTP_LENGTH,
  DEALER_PASSWORD_SAVED_RETRY,
  dealerPasswordSaveMessage,
  isDealerEmailCode,
  resendWaitSeconds,
} from '@/lib/dealer/auth-sign-in';
import { dealerPasswordProblem } from '@/lib/dealer/password-policy';
import { createClient } from '@/lib/supabase/client';

/**
 * Signed-in dealers who want a password confirm a fresh code first.
 * `reauthenticate` sends the reauthentication template. `updateUser`
 * checks that code as `nonce` before it stores the password.
 */
export function SetPasswordCard({ email }: { email: string }) {
  const [sent, setSent] = useState(false);
  const [sentAtMs, setSentAtMs] = useState<number | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (sentAtMs === null) return undefined;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [sentAtMs]);

  const resendIn = sentAtMs === null ? 0 : resendWaitSeconds(sentAtMs, nowMs);

  async function sendCode(event?: FormEvent) {
    event?.preventDefault();
    if (sent && resendIn > 0) return;
    setPending(true);
    setError(null);
    setSaved(false);
    try {
      const supabase = createClient();
      const { error: sendError } = await supabase.auth.reauthenticate();
      if (sendError) {
        setError(DEALER_CODE_UNAVAILABLE);
        return;
      }
      setSent(true);
      setSentAtMs(Date.now());
      setNowMs(Date.now());
    } catch {
      setError(DEALER_CODE_UNAVAILABLE);
    } finally {
      setPending(false);
    }
  }

  async function savePassword(event: FormEvent) {
    event.preventDefault();
    if (!isDealerEmailCode(code)) {
      setError(DEALER_CODE_PROMPT);
      return;
    }
    if (password !== confirm) {
      setError('Those passwords do not match.');
      return;
    }
    const problem = dealerPasswordProblem(password, email);
    if (problem) {
      setError(problem);
      return;
    }
    setPending(true);
    setError(null);
    try {
      const saved = await fetch('/api/dealer/v1/auth/password/update', {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password, nonce: code.trim() }),
      });
      if (!saved.ok) {
        const savedBody = await saved.json().catch(() => null) as { error?: string; message?: string } | null;
        setError(savedBody?.error === 'weak_password' && savedBody.message
          ? savedBody.message
          : dealerPasswordSaveMessage(savedBody?.error));
        return;
      }
      setSaved(true);
      setCode('');
      setPassword('');
      setConfirm('');
      setSent(false);
    } catch {
      setError(DEALER_PASSWORD_SAVED_RETRY);
    } finally {
      setPending(false);
    }
  }

  return (
    <section className="g card">
      <div className="t">Password</div>
      <p className="mut">
        Set a password for this work email. We’ll email a fresh 8-digit code
        before it is saved. Rooftop access stays the same.
      </p>
      <form onSubmit={sent ? savePassword : sendCode}>
        {sent ? (
          <>
            <p className="mut">{DEALER_CODE_PROMPT}</p>
            <label className="lab" htmlFor="set-password-code">
              {DEALER_CODE_FIELD_LABEL}
            </label>
            <input
              id="set-password-code"
              className="inp"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={DEALER_OTP_LENGTH}
              value={code}
              onChange={event => setCode(event.target.value)}
            />
            <label className="lab" htmlFor="set-password">
              New password
            </label>
            <input
              id="set-password"
              className="inp"
              type="password"
              autoComplete="new-password"
              value={password}
              onChange={event => setPassword(event.target.value)}
            />
            <label className="lab" htmlFor="set-password-confirm">
              Confirm password
            </label>
            <input
              id="set-password-confirm"
              className="inp"
              type="password"
              autoComplete="new-password"
              value={confirm}
              onChange={event => setConfirm(event.target.value)}
            />
            <button
              type="button"
              className="btn2"
              style={{ marginTop: 8 }}
              disabled={pending || resendIn > 0}
              onClick={() => { void sendCode(); }}
            >
              {resendIn > 0 ? `Resend code in ${resendIn}s` : 'Resend code'}
            </button>
          </>
        ) : null}
        {error ? (
          <p className="dn" role="alert">
            {error}
          </p>
        ) : null}
        {saved ? <p className="mut" role="status">Password saved.</p> : null}
        <button type="submit" className="btn" style={{ marginTop: 8 }} disabled={pending}>
          {sent ? 'Save password' : DEALER_CODE_BUTTON}
        </button>
      </form>
    </section>
  );
}
