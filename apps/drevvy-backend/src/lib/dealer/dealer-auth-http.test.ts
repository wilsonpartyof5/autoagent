import assert from 'node:assert/strict';
import test from 'node:test';

import { MemoryRateLimitStore } from '@/lib/public-discover/rate-limit';

import { DEALER_PASSWORD_REJECTED } from './auth-sign-in';
import {
  DEALER_AUTH_IP_PER_QUARTER,
  DEALER_CODE_EMAIL_PER_QUARTER,
  dealerAuthLimitWindows,
  dealerCodeSendStatus,
  dealerPasswordSignInStatus,
  handleDealerPasswordSignIn,
  handleDealerRecoveryCode,
  handleDealerSignInCode,
  type DealerAuthSendResult,
} from './dealer-auth-http';
import { ONBOARDING_MESSAGES } from './onboarding-copy';

const NOW = Date.parse('2026-12-14T18:00:00.000Z');
const CLOSED: NodeJS.ProcessEnv = { NODE_ENV: 'production', VERCEL_ENV: 'production' };

function post(path: string, body: unknown, ip = '203.0.113.20'): Request {
  return new Request(`https://admin.drevvy.com${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-forwarded-for': ip,
    },
    body: JSON.stringify(body),
  });
}

test('auth buckets hash the mailbox and fit the rate-limit key', () => {
  const windows = dealerAuthLimitWindows('code', '203.0.113.20', 'gm@rockhill.example');
  assert.equal(windows.length, 6);
  assert.equal(windows.every((window) => window.bucket.length >= 8 && window.bucket.length <= 180), true);
  assert.equal(windows.some((window) => window.bucket.includes('rockhill')), false);
  assert.equal(windows.some((window) => window.bucket.includes('203.0.113.20')), false);
});

test('sign-in code uses shouldCreateUser false and hides a missing account', async () => {
  const calls: Array<{ email: string; createUser: boolean }> = [];
  const store = new MemoryRateLimitStore();
  const response = await handleDealerSignInCode(post('/api/dealer/v1/auth/code', {
    email: 'GM@Rockhill.example',
    purpose: 'sign-in',
  }), {
    nowMs: NOW,
    store,
    sendSignInCode: async (email, createUser) => {
      calls.push({ email, createUser });
      return { errorCode: 'user_not_found' };
    },
  });
  const body = await response.json() as { ok?: boolean; message?: string };
  assert.equal(response.status, 200);
  assert.equal(body.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].email, 'gm@rockhill.example');
  assert.equal(calls[0].createUser, false);
  assert.equal(JSON.stringify(body).includes('user_not_found'), false);
});

test('signup code creates a user and still blocks a personal inbox', async () => {
  let calls = 0;
  const store = new MemoryRateLimitStore();
  const blocked = await handleDealerSignInCode(post('/api/dealer/v1/auth/code', {
    email: 'someone@gmail.com',
    purpose: 'signup',
  }), {
    nowMs: NOW,
    store,
    sendSignInCode: async () => {
      calls += 1;
      return { errorCode: null };
    },
  });
  const blockedBody = await blocked.json() as { message?: string };
  assert.equal(blocked.status, 400);
  assert.equal(blockedBody.message, ONBOARDING_MESSAGES.workEmail);
  assert.equal(calls, 0);

  const allowed = await handleDealerSignInCode(post('/api/dealer/v1/auth/code', {
    email: 'gm@rockhill.example',
    purpose: 'signup',
  }, '203.0.113.21'), {
    nowMs: NOW,
    store,
    sendSignInCode: async (_email, createUser) => {
      calls += createUser ? 1 : 0;
      return { errorCode: null };
    },
  });
  assert.equal(allowed.status, 200);
  assert.equal(calls, 1);
});

test('code sends are limited per email and per IP', async () => {
  const store = new MemoryRateLimitStore();
  let calls = 0;
  const send = async (): Promise<DealerAuthSendResult> => {
    calls += 1;
    return { errorCode: null };
  };
  for (let index = 0; index < DEALER_CODE_EMAIL_PER_QUARTER; index += 1) {
    const response = await handleDealerSignInCode(post('/api/dealer/v1/auth/code', {
      email: 'gm@rockhill.example',
    }, '203.0.113.30'), { nowMs: NOW, store, sendSignInCode: send });
    assert.equal(response.status, 200);
  }
  const limited = await handleDealerSignInCode(post('/api/dealer/v1/auth/code', {
    email: 'gm@rockhill.example',
  }, '203.0.113.30'), { nowMs: NOW, store, sendSignInCode: send });
  assert.equal(limited.status, 429);
  assert.equal(calls, DEALER_CODE_EMAIL_PER_QUARTER);

  const ipStore = new MemoryRateLimitStore();
  let ipCalls = 0;
  for (let index = 0; index < DEALER_AUTH_IP_PER_QUARTER; index += 1) {
    const response = await handleDealerSignInCode(post('/api/dealer/v1/auth/code', {
      email: `gm${index}@rockhill.example`,
    }, '203.0.113.40'), {
      nowMs: NOW,
      store: ipStore,
      sendSignInCode: async () => {
        ipCalls += 1;
        return { errorCode: null };
      },
    });
    assert.equal(response.status, 200);
  }
  const ipLimited = await handleDealerSignInCode(post('/api/dealer/v1/auth/code', {
    email: 'extra@rockhill.example',
  }, '203.0.113.40'), {
    nowMs: NOW,
    store: ipStore,
    sendSignInCode: async () => {
      ipCalls += 1;
      return { errorCode: null };
    },
  });
  assert.equal(ipLimited.status, 429);
  assert.equal(ipCalls, DEALER_AUTH_IP_PER_QUARTER);
});

test('password sign-in returns one generic error and does not echo the password', async () => {
  const secret = 'cabin-quartz-river';
  const store = new MemoryRateLimitStore();
  const missing = await handleDealerPasswordSignIn(post('/api/dealer/v1/auth/password', {
    email: 'missing@rockhill.example',
    password: secret,
  }), {
    nowMs: NOW,
    store,
    signInWithPassword: async () => ({ errorCode: 'invalid_credentials' }),
  });
  const missingText = await missing.text();
  assert.equal(missing.status, 401);
  assert.equal(missingText.includes(secret), false);
  assert.match(missingText, new RegExp(DEALER_PASSWORD_REJECTED));
  const parsed = JSON.parse(missingText) as { error?: string; message?: string };
  assert.equal(parsed.error, 'invalid_credentials');
  assert.equal(parsed.message, DEALER_PASSWORD_REJECTED);
  assert.equal(missingText.includes('missing@rockhill.example'), false);

  const ok = await handleDealerPasswordSignIn(post('/api/dealer/v1/auth/password', {
    email: 'gm@rockhill.example',
    password: secret,
  }, '203.0.113.51'), {
    nowMs: NOW,
    store,
    signInWithPassword: async (email) => {
      assert.equal(email, 'gm@rockhill.example');
      return { errorCode: null };
    },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('cache-control'), 'private, no-store');
});

test('recovery mail hides a missing account and a closed limiter does not send', async () => {
  assert.equal(dealerCodeSendStatus('recovery', 'user_not_found'), 200);
  assert.equal(dealerCodeSendStatus('signup', 'user_not_found'), 503);
  assert.equal(dealerPasswordSignInStatus('invalid_credentials'), 401);
  assert.equal(dealerPasswordSignInStatus('over_request_rate_limit'), 429);
  const hidden = await handleDealerRecoveryCode(post('/api/dealer/v1/auth/recovery', {
    email: 'missing@rockhill.example',
  }), {
    nowMs: NOW,
    store: new MemoryRateLimitStore(),
    sendRecoveryCode: async () => ({ errorCode: 'otp_disabled' }),
  });
  const hiddenBody = await hidden.json() as { ok?: boolean };
  assert.equal(hidden.status, 200);
  assert.equal(hiddenBody.ok, true);

  let calls = 0;
  const closed = await handleDealerRecoveryCode(post('/api/dealer/v1/auth/recovery', {
    email: 'gm@rockhill.example',
  }, '203.0.113.70'), {
    nowMs: NOW,
    env: CLOSED,
    sendRecoveryCode: async () => {
      calls += 1;
      return { errorCode: null };
    },
  });
  assert.equal(closed.status, 503);
  assert.equal(calls, 0);
});
