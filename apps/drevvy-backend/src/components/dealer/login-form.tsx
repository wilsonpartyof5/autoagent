'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState, type FormEvent } from 'react';

import { ThemeToggle } from '@/components/glass/glass-theme';
import {
  DEALER_CODE_BUTTON,
  DEALER_CODE_FIELD_LABEL,
  DEALER_CODE_MISMATCH,
  DEALER_CODE_PROMPT,
  DEALER_HELP_EMAIL,
  DEALER_OTP_LENGTH,
  DEALER_PASSWORD_REJECTED,
  DEALER_PASSWORD_SAVED_RETRY,
  DEALER_SIGN_IN_OTP_TYPES,
  dealerCodeRequestMessage,
  dealerPasswordRequestMessage,
  dealerPasswordSaveMessage,
  dealerSessionDestination,
  isDealerEmailCode,
  resendWaitSeconds,
} from '@/lib/dealer/auth-sign-in';
import { dealerPasswordProblem } from '@/lib/dealer/password-policy';
import { ONBOARDING_MESSAGES } from '@/lib/dealer/onboarding-copy';
import { createClient } from '@/lib/supabase/client';

type Mode = 'code' | 'password' | 'reset';

async function readErrorCode(response: Response): Promise<unknown> {
  const body = await response.json().catch(() => null) as { error?: unknown } | null;
  return body?.error ?? null;
}

export function LoginForm({ passwordSignInEnabled = false }: { passwordSignInEnabled?: boolean }) {
  const router = useRouter();
  const [mode, setMode] = useState<Mode>('code');
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [nextPassword, setNextPassword] = useState('');
  const [sent, setSent] = useState(false);
  const [sentAtMs, setSentAtMs] = useState<number | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dealershipMissing, setDealershipMissing] = useState(false);

  useEffect(() => {
    const flag = new URLSearchParams(window.location.search).get('error');
    if (flag === 'membership') {
      setError('This work email is not on a Drevvy rooftop.');
    } else if (flag === 'link') {
      setError('That sign-in did not open the desk. Email me a code and enter it here.');
    }
  }, []);

  useEffect(() => {
    if (sentAtMs === null) return undefined;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [sentAtMs]);

  const resendIn = sentAtMs === null ? 0 : resendWaitSeconds(sentAtMs, nowMs);

  function switchMode(next: Mode) {
    setMode(next);
    setSent(false);
    setSentAtMs(null);
    setCode('');
    setPassword('');
    setNextPassword('');
    setError(null);
    setDealershipMissing(false);
  }

  async function openDesk() {
    const session = await fetch('/api/dealer/v1/session', { credentials: 'include' });
    const body = await session.json().catch(() => null) as {
      platformAdmin?: unknown;
      rooftops?: unknown;
    } | null;
    const destination = dealerSessionDestination(session.status, body);
    if (!destination) {
      setError('Signed in, but Drevvy could not load rooftop access.');
      return;
    }
    router.push(destination);
    router.refresh();
  }

  async function sendCode(event?: FormEvent) {
    event?.preventDefault();
    if (sent && resendIn > 0) return;
    setPending(true);
    setError(null);
    setDealershipMissing(false);
    try {
      const response = await fetch('/api/dealer/v1/auth/code', {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: email.trim(), purpose: 'sign-in' }),
      });
      if (!response.ok) {
        const errorCode = await readErrorCode(response);
        setDealershipMissing(errorCode === 'dealership_not_found');
        setSent(false);
        setError(dealerCodeRequestMessage(response.status, errorCode, ONBOARDING_MESSAGES.workEmail));
        return;
      }
      setSent(true);
      setSentAtMs(Date.now());
      setNowMs(Date.now());
    } catch {
      setError(dealerCodeRequestMessage(503, null, ONBOARDING_MESSAGES.workEmail));
    } finally {
      setPending(false);
    }
  }

  async function verifyCode(event: FormEvent) {
    event.preventDefault();
    if (!isDealerEmailCode(code)) {
      setError(DEALER_CODE_PROMPT);
      return;
    }
    setPending(true);
    setError(null);
    try {
      const supabase = createClient();
      const { error: verifyError } = await supabase.auth.verifyOtp({
        email: email.trim(),
        token: code.trim(),
        type: DEALER_SIGN_IN_OTP_TYPES[0],
      });
      if (verifyError) {
        setError(DEALER_CODE_MISMATCH);
        return;
      }
      await openDesk();
    } catch {
      setError(DEALER_CODE_MISMATCH);
    } finally {
      setPending(false);
    }
  }

  async function signInWithPassword(event: FormEvent) {
    event.preventDefault();
    if (!passwordSignInEnabled) return;
    setPending(true);
    setError(null);
    try {
      const response = await fetch('/api/dealer/v1/auth/password', {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: email.trim(), password }),
      });
      if (!response.ok) {
        setError(dealerPasswordRequestMessage(response.status));
        return;
      }
      await openDesk();
    } catch {
      setError(DEALER_PASSWORD_REJECTED);
    } finally {
      setPending(false);
      setPassword('');
    }
  }

  async function sendReset(event?: FormEvent) {
    event?.preventDefault();
    if (!passwordSignInEnabled) return;
    if (sent && resendIn > 0) return;
    setPending(true);
    setError(null);
    try {
      const response = await fetch('/api/dealer/v1/auth/recovery', {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: email.trim() }),
      });
      if (!response.ok) {
        setError(dealerCodeRequestMessage(response.status, await readErrorCode(response), ONBOARDING_MESSAGES.workEmail));
        return;
      }
      setSent(true);
      setSentAtMs(Date.now());
      setNowMs(Date.now());
    } catch {
      setError(dealerCodeRequestMessage(503, null, ONBOARDING_MESSAGES.workEmail));
    } finally {
      setPending(false);
    }
  }

  async function completeReset(event: FormEvent) {
    event.preventDefault();
    if (!passwordSignInEnabled) return;
    if (!isDealerEmailCode(code)) {
      setError(DEALER_CODE_PROMPT);
      return;
    }
    if (password !== nextPassword) {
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
      const supabase = createClient();
      const { error: verifyError } = await supabase.auth.verifyOtp({
        email: email.trim(),
        token: code.trim(),
        type: 'recovery',
      });
      if (verifyError) {
        setError(dealerPasswordSaveMessage(verifyError.code));
        return;
      }
      const saved = await fetch('/api/dealer/v1/auth/password/update', {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password }),
      });
      if (!saved.ok) {
        const savedBody = await saved.json().catch(() => null) as { error?: string; message?: string } | null;
        setError(savedBody?.error === 'weak_password' && savedBody.message
          ? savedBody.message
          : dealerPasswordSaveMessage(savedBody?.error));
        return;
      }
      setPassword('');
      setNextPassword('');
      await openDesk();
    } catch {
      setError(DEALER_PASSWORD_SAVED_RETRY);
    } finally {
      setPending(false);
    }
  }

  const submit = mode === 'password'
    ? signInWithPassword
    : mode === 'reset'
      ? (sent ? completeReset : sendReset)
      : (sent ? verifyCode : sendCode);

  return (
    <div className="ob">
      <div className="top g" style={{ marginBottom: 18 }}>
        <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
          <Link className="logo" href="/dealer/inbox">
            D
          </Link>
          <div className="wm">
            Drevvy <span>Dealer</span>
          </div>
        </div>
        <ThemeToggle />
      </div>
      <form className="g card" style={{ padding: 28, marginTop: 18 }} onSubmit={submit}>
        <div className="h1">Sign in to your dealer desk</div>
        <p className="mut" style={{ margin: '6px 0 18px' }}>
          {passwordSignInEnabled
            ? 'Use the work email for your dealership. We’ll email an 8-digit code, or you can sign in with a password.'
            : 'Use the work email for your dealership. We’ll email an 8-digit code. Enter it here. There is no password.'}
        </p>
        <label className="lab" htmlFor="work-email">
          Work email
        </label>
        <input
          id="work-email"
          className="inp"
          type="email"
          autoComplete="username"
          value={email}
          onChange={event => setEmail(event.target.value)}
        />
        {passwordSignInEnabled && mode === 'password' ? (
          <>
            <label className="lab" htmlFor="password">
              Password
            </label>
            <input
              id="password"
              className="inp"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={event => setPassword(event.target.value)}
            />
          </>
        ) : null}
        {mode !== 'password' && sent ? (
          <>
            <p className="mut" style={{ margin: '12px 0' }}>
              {DEALER_CODE_PROMPT}
            </p>
            <label className="lab" htmlFor="otp-code">
              {DEALER_CODE_FIELD_LABEL}
            </label>
            <input
              id="otp-code"
              className="inp"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={DEALER_OTP_LENGTH}
              value={code}
              onChange={event => setCode(event.target.value)}
            />
            {mode === 'reset' ? (
              <>
                <label className="lab" htmlFor="new-password">
                  New password
                </label>
                <input
                  id="new-password"
                  className="inp"
                  type="password"
                  autoComplete="new-password"
                  value={password}
                  onChange={event => setPassword(event.target.value)}
                />
                <label className="lab" htmlFor="confirm-password">
                  Confirm password
                </label>
                <input
                  id="confirm-password"
                  className="inp"
                  type="password"
                  autoComplete="new-password"
                  value={nextPassword}
                  onChange={event => setNextPassword(event.target.value)}
                />
              </>
            ) : null}
            <button
              type="button"
              className="btn2"
              style={{ width: '100%', marginTop: 8 }}
              disabled={pending || resendIn > 0}
              onClick={() => { void (mode === 'reset' ? sendReset() : sendCode()); }}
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
        {dealershipMissing ? (
          <p className="mut" style={{ marginTop: 8 }}>
            <Link href="/dealer/start" style={{ color: 'var(--acc)' }}>
              Set up your dealer desk
            </Link>
          </p>
        ) : null}
        <button type="submit" className="btn" style={{ width: '100%', marginTop: 8 }} disabled={pending}>
          {mode === 'password'
            ? 'Sign in'
            : mode === 'reset'
              ? (sent ? 'Set a new password' : 'Email me a reset code')
              : (sent ? 'Continue' : DEALER_CODE_BUTTON)}
        </button>
        {passwordSignInEnabled ? (
          <p className="mut" style={{ marginTop: 12, textAlign: 'center' }}>
            {mode === 'code' ? (
              <button type="button" className="btn2" onClick={() => switchMode('password')}>
                Sign in with a password
              </button>
            ) : (
              <button type="button" className="btn2" onClick={() => switchMode('code')}>
                {DEALER_CODE_BUTTON}
              </button>
            )}
          </p>
        ) : null}
        {passwordSignInEnabled && mode !== 'reset' ? (
          <p className="mut" style={{ marginTop: 8, textAlign: 'center' }}>
            <button type="button" onClick={() => switchMode('reset')} style={{ background: 'none', border: 0, color: 'var(--acc)', cursor: 'pointer' }}>
              Forgot password
            </button>
          </p>
        ) : null}
        <p className="mut" style={{ marginTop: 12, textAlign: 'center' }}>
          New dealership?{' '}
          <Link href="/dealer/start" style={{ color: 'var(--acc)' }}>
            Set up your dealer desk
          </Link>
        </p>
        <p className="mut" style={{ marginTop: 8, textAlign: 'center' }}>
          Need help?{' '}
          <a href={`mailto:${DEALER_HELP_EMAIL}`} style={{ color: 'var(--acc)' }}>
            {DEALER_HELP_EMAIL}
          </a>
        </p>
        <p className="mut" style={{ marginTop: 8, textAlign: 'center' }}>
          Have an invite?{' '}
          <Link href="/dealer/invite/demo" style={{ color: 'var(--acc)' }}>
            Accept invite
          </Link>
        </p>
      </form>
    </div>
  );
}
