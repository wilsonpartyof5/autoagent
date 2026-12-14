'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState, type FormEvent } from 'react';

import { ThemeToggle } from '@/components/glass/glass-theme';
import {
  DEALER_CODE_BUTTON,
  DEALER_CODE_MISMATCH,
  DEALER_CODE_PROMPT,
  DEALER_SIGNUP_OTP_TYPES,
  dealerCodeRequestMessage,
  DEALER_CODE_FIELD_LABEL,
  DEALER_OTP_LENGTH,
  isDealerEmailCode,
  resendWaitSeconds,
} from '@/lib/dealer/auth-sign-in';
import { ONBOARDING_MESSAGES, ONBOARDING_REDIRECT } from '@/lib/dealer/onboarding-copy';
import { isBlockedPersonalEmail, isQaDrevvyEmail } from '@/lib/dealer/work-email';
import { createClient } from '@/lib/supabase/client';

const DRAFT_KEY = 'drevvy-dealer-start';

type Draft = { email: string; dealershipName: string; website: string };

export function StartForm() {
  const router = useRouter();
  const [email, setEmail] = useState('');
  const [dealershipName, setDealershipName] = useState('');
  const [website, setWebsite] = useState('');
  const [code, setCode] = useState('');
  const [sent, setSent] = useState(false);
  const [sentAtMs, setSentAtMs] = useState<number | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const qa = isQaDrevvyEmail(email);

  useEffect(() => {
    const draft = readDraft();
    if (!draft) return;
    setEmail(draft.email);
    setDealershipName(draft.dealershipName);
    setWebsite(draft.website);
    void finishIfSignedIn(draft, setError, setPending, router);
  }, [router]);

  useEffect(() => {
    if (sentAtMs === null) return undefined;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [sentAtMs]);

  const resendIn = sentAtMs === null ? 0 : resendWaitSeconds(sentAtMs, nowMs);

  async function sendCode(event?: FormEvent) {
    event?.preventDefault();
    if (sent && resendIn > 0) return;
    const workEmail = email.trim();
    if (isBlockedPersonalEmail(workEmail)) {
      setError(ONBOARDING_MESSAGES.workEmail);
      return;
    }
    if (!qa && dealershipName.trim().length < 2) {
      setError(ONBOARDING_MESSAGES.invalid);
      return;
    }
    setPending(true);
    setError(null);
    const draft = { email: workEmail, dealershipName: dealershipName.trim(), website: website.trim() };
    writeDraft(draft);
    try {
      const response = await fetch('/api/dealer/v1/auth/code', {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: workEmail, purpose: 'signup' }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => null) as { error?: unknown } | null;
        setError(dealerCodeRequestMessage(response.status, body?.error, ONBOARDING_MESSAGES.workEmail));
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
      let verified = false;
      for (const type of DEALER_SIGNUP_OTP_TYPES) {
        const { error: verifyError } = await supabase.auth.verifyOtp({
          email: email.trim(),
          token: code.trim(),
          type,
        });
        if (!verifyError) {
          verified = true;
          break;
        }
      }
      if (!verified) {
        setError(DEALER_CODE_MISMATCH);
        return;
      }
      await submitOnboarding(readDraft() ?? {
        email: email.trim(),
        dealershipName: dealershipName.trim(),
        website: website.trim(),
      }, setError, router);
    } catch {
      setError(DEALER_CODE_MISMATCH);
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="ob">
      <div className="top g" style={{ marginBottom: 18 }}>
        <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
          <Link className="logo" href="/dealer/login">
            D
          </Link>
          <div className="wm">
            Drevvy <span>Dealer</span>
          </div>
        </div>
        <ThemeToggle />
      </div>
      <form className="g card" style={{ padding: 28, marginTop: 18 }} onSubmit={sent ? verifyCode : sendCode}>
        <div className="h1">Open your dealer desk</div>
        <p className="mut" style={{ margin: '6px 0 18px' }}>
          Use a verified work email on your dealership’s website domain. Personal
          inboxes stay closed. After the 8-digit code, the desk opens at the inbox.
        </p>
        <label className="lab" htmlFor="start-email">Work email</label>
        <input
          id="start-email"
          className="inp"
          type="email"
          autoComplete="username"
          spellCheck={false}
          value={email}
          onChange={(event) => {
            setEmail(event.target.value);
            setError(null);
          }}
        />
        {qa ? (
          <p className="mut" style={{ margin: '12px 0' }}>
            This QA mailbox opens the isolated Drevvy QA rooftop. It does not contact a real dealership.
          </p>
        ) : (
          <>
            <label className="lab" htmlFor="start-name">Dealership name</label>
            <input
              id="start-name"
              className="inp"
              value={dealershipName}
              onChange={(event) => setDealershipName(event.target.value)}
            />
            <label className="lab" htmlFor="start-website">Dealership website</label>
            <input
              id="start-website"
              className="inp"
              inputMode="url"
              autoComplete="url"
              placeholder="https://rockhillgmc.com"
              value={website}
              onChange={(event) => setWebsite(event.target.value)}
            />
          </>
        )}
        {sent ? (
          <>
            <p className="mut" style={{ margin: '12px 0' }}>
              {DEALER_CODE_PROMPT}
            </p>
            <label className="lab" htmlFor="start-code">{DEALER_CODE_FIELD_LABEL}</label>
            <input
              id="start-code"
              className="inp"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={DEALER_OTP_LENGTH}
              value={code}
              onChange={(event) => setCode(event.target.value)}
            />
            <button
              type="button"
              className="btn2"
              style={{ width: '100%', marginTop: 8 }}
              disabled={pending || resendIn > 0}
              onClick={() => { void sendCode(); }}
            >
              {resendIn > 0 ? `Resend code in ${resendIn}s` : 'Resend code'}
            </button>
          </>
        ) : null}
        {error ? <p className="dn" role="alert">{error}</p> : null}
        <button type="submit" className="btn" style={{ width: '100%', marginTop: 8 }} disabled={pending}>
          {sent ? 'Verify and open inbox' : DEALER_CODE_BUTTON}
        </button>
        <p className="mut" style={{ marginTop: 12, textAlign: 'center' }}>
          Already on a rooftop?{' '}
          <Link href="/dealer/login" style={{ color: 'var(--acc)' }}>Sign in</Link>
        </p>
      </form>
    </div>
  );
}

async function finishIfSignedIn(
  draft: Draft,
  setError: (value: string | null) => void,
  setPending: (value: boolean) => void,
  router: ReturnType<typeof useRouter>,
) {
  const supabase = createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return;
  setPending(true);
  try {
    await submitOnboarding(draft, setError, router);
  } finally {
    setPending(false);
  }
}

async function submitOnboarding(
  draft: Draft,
  setError: (value: string | null) => void,
  router: ReturnType<typeof useRouter>,
) {
  const response = await fetch('/api/dealer/v1/onboarding', {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(isQaDrevvyEmail(draft.email)
      ? {}
      : { dealershipName: draft.dealershipName, website: draft.website }),
  });
  const body = await response.json().catch(() => null) as { message?: unknown; redirectTo?: unknown } | null;
  if (!response.ok) {
    setError(typeof body?.message === 'string' ? body.message : ONBOARDING_MESSAGES.unavailable);
    return;
  }
  window.sessionStorage.removeItem(DRAFT_KEY);
  router.push(typeof body?.redirectTo === 'string' ? body.redirectTo : ONBOARDING_REDIRECT);
  router.refresh();
}

function readDraft(): Draft | null {
  try {
    const raw = window.sessionStorage.getItem(DRAFT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<Draft>;
    if (typeof parsed.email !== 'string') return null;
    return {
      email: parsed.email,
      dealershipName: typeof parsed.dealershipName === 'string' ? parsed.dealershipName : '',
      website: typeof parsed.website === 'string' ? parsed.website : '',
    };
  } catch {
    return null;
  }
}

function writeDraft(draft: Draft) {
  window.sessionStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
}
