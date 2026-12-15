import assert from 'node:assert/strict';
import test from 'node:test';

import { MemoryRateLimitStore } from '@/lib/public-discover/rate-limit';

import {
  DEALER_ACCESS_HELP,
  DEALER_CODE_PROMPT,
  DEALER_DEALERSHIP_NOT_FOUND,
  DEALER_PASSWORD_REJECTED,
  DEALER_PASSWORD_SAVED_RETRY,
} from './auth-sign-in';
import {
  DEALER_AUTH_IP_PER_QUARTER,
  DEALER_CODE_EMAIL_PER_QUARTER,
  dealerAuthLimitWindows,
  dealerAuthRateLimitMailbox,
  dealerAuthSameOrigin,
  dealerCodeSendStatus,
  dealerPasswordSignInStatus,
  handleDealerPasswordSignIn,
  handleDealerPasswordUpdate,
  handleDealerRecoveryCode,
  handleDealerSignInCode,
  type DealerAuthSendResult,
} from './dealer-auth-http';
import { ONBOARDING_MESSAGES } from './onboarding-copy';
import { DEALER_PASSWORD_SIGN_IN_ENV } from './password-sign-in-flag';

const NOW = Date.parse('2026-12-14T18:00:00.000Z');
const CLOSED: NodeJS.ProcessEnv = { NODE_ENV: 'production', VERCEL_ENV: 'production' };
const PASSWORD_ON: NodeJS.ProcessEnv = { NODE_ENV: 'test', [DEALER_PASSWORD_SIGN_IN_ENV]: 'enabled' };
const PASSWORD_ON_CLOSED: NodeJS.ProcessEnv = { ...CLOSED, [DEALER_PASSWORD_SIGN_IN_ENV]: 'enabled' };

function post(path: string, body: unknown, ip = '203.0.113.20', headers: Record<string, string> = {}): Request {
  return new Request(`https://admin.drevvy.com${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: 'https://admin.drevvy.com',
      'sec-fetch-site': 'same-origin',
      'x-forwarded-for': ip,
      ...headers,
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
  assert.equal(dealerAuthRateLimitMailbox('GM+Desk@Rockhill.example'), 'gm@rockhill.example');
  const tagged = dealerAuthLimitWindows('code', '203.0.113.20', 'gm+desk@rockhill.example');
  assert.equal(tagged[0].bucket, windows[0].bucket);
  assert.equal(tagged[0].bucket.includes('+'), false);
});

test('sign-in code uses shouldCreateUser false and does not open a code screen when nothing was sent', async () => {
  const calls: Array<{ email: string; createUser: boolean }> = [];
  const store = new MemoryRateLimitStore();
  const response = await handleDealerSignInCode(post('/api/dealer/v1/auth/code', {
    email: 'GM@Rockhill.example',
    purpose: 'sign-in',
  }), {
    nowMs: NOW,
    store,
    lookupSignInEligibility: async () => 'eligible',
    sendSignInCode: async (email, createUser) => {
      calls.push({ email, createUser });
      return { errorCode: 'user_not_found' };
    },
  });
  const body = await response.json() as { ok?: boolean; error?: string; message?: string };
  assert.equal(response.status, 404);
  assert.equal(body.ok, false);
  assert.equal(body.error, 'dealership_not_found');
  assert.equal(body.message, DEALER_DEALERSHIP_NOT_FOUND);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].email, 'gm@rockhill.example');
  assert.equal(calls[0].createUser, false);
  assert.equal(JSON.stringify(body).includes('user_not_found'), false);
  assert.equal(JSON.stringify(body).includes('gm@rockhill.example'), false);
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
    env: PASSWORD_ON,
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
    env: PASSWORD_ON,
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
    env: PASSWORD_ON,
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
    env: PASSWORD_ON_CLOSED,
    sendRecoveryCode: async () => {
      calls += 1;
      return { errorCode: null };
    },
  });
  assert.equal(closed.status, 503);
  assert.equal(calls, 0);
});

test('personal inboxes get a generic response on sign-in, password, and recovery', async () => {
  let calls = 0;
  const send = async () => {
    calls += 1;
    return { errorCode: null };
  };
  const code = await handleDealerSignInCode(post('/api/dealer/v1/auth/code', {
    email: 'someone@gmail.com',
    purpose: 'sign-in',
  }, '203.0.113.80'), {
    nowMs: NOW,
    store: new MemoryRateLimitStore(),
    sendSignInCode: send,
  });
  const codeBody = await code.json() as { ok?: boolean; error?: string; message?: string; help?: string };
  assert.equal(code.status, 404);
  assert.equal(codeBody.ok, false);
  assert.equal(codeBody.error, 'dealership_not_found');
  assert.equal(codeBody.message, DEALER_DEALERSHIP_NOT_FOUND);
  assert.equal(codeBody.help, DEALER_ACCESS_HELP);

  const password = await handleDealerPasswordSignIn(post('/api/dealer/v1/auth/password', {
    email: 'someone@gmail.com',
    password: 'cabin-quartz-river',
  }, '203.0.113.81'), {
    nowMs: NOW,
    store: new MemoryRateLimitStore(),
    env: PASSWORD_ON,
    signInWithPassword: send,
  });
  const passwordBody = await password.json() as { message?: string };
  assert.equal(password.status, 401);
  assert.equal(passwordBody.message, DEALER_PASSWORD_REJECTED);

  const recovery = await handleDealerRecoveryCode(post('/api/dealer/v1/auth/recovery', {
    email: 'someone@gmail.com',
  }, '203.0.113.82'), {
    nowMs: NOW,
    store: new MemoryRateLimitStore(),
    env: PASSWORD_ON,
    sendRecoveryCode: send,
  });
  const recoveryBody = await recovery.json() as { ok?: boolean };
  assert.equal(recovery.status, 200);
  assert.equal(recoveryBody.ok, true);
  assert.equal(calls, 0);
});

test('a plus tag shares the rate-limit bucket and stays on the auth address', async () => {
  const store = new MemoryRateLimitStore();
  const seen: string[] = [];
  for (let index = 0; index < DEALER_CODE_EMAIL_PER_QUARTER; index += 1) {
    const response = await handleDealerSignInCode(post('/api/dealer/v1/auth/code', {
      email: 'gm@rockhill.example',
    }, '203.0.113.83'), {
      nowMs: NOW,
      store,
      sendSignInCode: async (email) => {
        seen.push(email);
        return { errorCode: null };
      },
    });
    assert.equal(response.status, 200);
  }
  const tagged = await handleDealerSignInCode(post('/api/dealer/v1/auth/code', {
    email: 'gm+desk@rockhill.example',
  }, '203.0.113.83'), {
    nowMs: NOW,
    store,
    sendSignInCode: async (email) => {
      seen.push(email);
      return { errorCode: null };
    },
  });
  assert.equal(tagged.status, 429);
  assert.equal(seen.includes('gm+desk@rockhill.example'), false);
  assert.equal(seen.every((email) => email === 'gm@rockhill.example'), true);
});

test('password routes stay closed until the feature flag is enabled', async () => {
  let calls = 0;
  const send = async () => {
    calls += 1;
    return { errorCode: null };
  };
  const password = await handleDealerPasswordSignIn(post('/api/dealer/v1/auth/password', {
    email: 'gm@rockhill.example',
    password: 'cabin-quartz-river',
  }), {
    nowMs: NOW,
    store: new MemoryRateLimitStore(),
    signInWithPassword: send,
  });
  assert.equal(password.status, 404);
  const recovery = await handleDealerRecoveryCode(post('/api/dealer/v1/auth/recovery', {
    email: 'gm@rockhill.example',
  }, '203.0.113.84'), {
    nowMs: NOW,
    store: new MemoryRateLimitStore(),
    sendRecoveryCode: send,
  });
  assert.equal(recovery.status, 404);
  const update = await handleDealerPasswordUpdate(post('/api/dealer/v1/auth/password/update', {
    password: 'cabin-quartz-river',
  }, '203.0.113.85'), {
    nowMs: NOW,
    updatePassword: send,
  });
  assert.equal(update.status, 404);
  assert.equal(calls, 0);
});

test('password updates reject a short password on the server', async () => {
  let calls = 0;
  const short = await handleDealerPasswordUpdate(post('/api/dealer/v1/auth/password/update', {
    password: 'short',
    nonce: '12345678',
  }), {
    nowMs: NOW,
    env: PASSWORD_ON,
    sessionEmail: 'gm@rockhill.example',
    updatePassword: async () => {
      calls += 1;
      return { errorCode: null };
    },
  });
  const shortBody = await short.json() as { message?: string };
  assert.equal(short.status, 400);
  assert.equal(shortBody.message, 'Use at least 10 characters.');
  assert.equal(calls, 0);

  const saved = await handleDealerPasswordUpdate(post('/api/dealer/v1/auth/password/update', {
    password: 'cabin-quartz-river',
    nonce: '12345678',
  }, '203.0.113.86'), {
    nowMs: NOW,
    env: PASSWORD_ON,
    sessionEmail: 'gm@rockhill.example',
    updatePassword: async (password, nonce) => {
      calls += 1;
      assert.equal(password, 'cabin-quartz-river');
      assert.equal(nonce, '12345678');
      return { errorCode: null };
    },
  });
  assert.equal(saved.status, 200);
  assert.equal(calls, 1);

  const mismatch = await handleDealerPasswordUpdate(post('/api/dealer/v1/auth/password/update', {
    password: 'cabin-quartz-river',
    nonce: '12',
  }, '203.0.113.87'), {
    nowMs: NOW,
    env: PASSWORD_ON,
    updatePassword: async () => {
      calls += 1;
      return { errorCode: null };
    },
  });
  const mismatchBody = await mismatch.json() as { message?: string };
  assert.equal(mismatch.status, 400);
  assert.equal(mismatchBody.message, DEALER_CODE_PROMPT);
  assert.equal(calls, 1);
});

test('auth posts from another site are refused and responses can share a minimum time', async () => {
  assert.equal(dealerAuthSameOrigin(post('/api/dealer/v1/auth/code', { email: 'gm@rockhill.example' })), true);
  const cross = post('/api/dealer/v1/auth/code', { email: 'gm@rockhill.example' }, '203.0.113.88', {
    origin: 'https://evil.example',
    'sec-fetch-site': 'cross-site',
  });
  assert.equal(dealerAuthSameOrigin(cross), false);
  let calls = 0;
  const waits: number[] = [];
  const refused = await handleDealerSignInCode(cross, {
    nowMs: NOW,
    store: new MemoryRateLimitStore(),
    minResponseMs: 50,
    sleep: async (ms) => {
      waits.push(ms);
    },
    sendSignInCode: async () => {
      calls += 1;
      return { errorCode: null };
    },
  });
  assert.equal(refused.status, 403);
  assert.equal(calls, 0);
  assert.equal(waits.length, 1);
  assert.equal(waits[0] <= 50 && waits[0] > 0, true);

  const accepted = await handleDealerSignInCode(post('/api/dealer/v1/auth/code', {
    email: 'gm@rockhill.example',
  }, '203.0.113.89'), {
    nowMs: NOW,
    store: new MemoryRateLimitStore(),
    minResponseMs: 50,
    sleep: async (ms) => {
      waits.push(ms);
    },
    sendSignInCode: async () => ({ errorCode: 'user_not_found' }),
  });
  assert.equal(accepted.status, 404);
  assert.equal(waits.length, 2);
  const provider = await handleDealerPasswordUpdate(post('/api/dealer/v1/auth/password/update', {
    password: 'cabin-quartz-river',
  }, '203.0.113.90'), {
    nowMs: NOW,
    env: PASSWORD_ON,
    updatePassword: async () => ({ errorCode: 'otp_expired' }),
  });
  const providerBody = await provider.json() as { message?: string };
  assert.equal(providerBody.message, DEALER_PASSWORD_SAVED_RETRY);
});

test('free inboxes and unknown work emails share one not-found answer and do not send a code', async () => {
  const store = new MemoryRateLimitStore();
  let calls = 0;
  const send = async () => {
    calls += 1;
    return { errorCode: null };
  };
  const gmail = await handleDealerSignInCode(post('/api/dealer/v1/auth/code', {
    email: 'someone@gmail.com',
  }, '203.0.113.91'), {
    nowMs: NOW,
    store,
    minResponseMs: 40,
    sleep: async () => undefined,
    lookupSignInEligibility: async () => 'eligible',
    sendSignInCode: send,
  });
  const unknown = await handleDealerSignInCode(post('/api/dealer/v1/auth/code', {
    email: 'buyer@not-a-rooftop.example',
  }, '203.0.113.92'), {
    nowMs: NOW,
    store: new MemoryRateLimitStore(),
    minResponseMs: 40,
    sleep: async () => undefined,
    lookupSignInEligibility: async () => 'unknown_dealership',
    sendSignInCode: send,
  });
  const gmailBody = await gmail.json();
  const unknownBody = await unknown.json();
  assert.equal(gmail.status, 404);
  assert.equal(unknown.status, 404);
  assert.deepEqual(gmailBody, unknownBody);
  assert.equal(calls, 0);
  assert.equal(JSON.stringify(gmailBody).includes('gmail.com'), false);
  assert.equal(JSON.stringify(unknownBody).includes('not-a-rooftop'), false);
});

test('a rooftop member or platform admin still gets a sign-in code', async () => {
  const sent: string[] = [];
  for (const email of ['gm@rockhill.example', 'admin@drevvy.example']) {
    const response = await handleDealerSignInCode(post('/api/dealer/v1/auth/code', { email }, '203.0.113.93'), {
      nowMs: NOW,
      store: new MemoryRateLimitStore(),
      lookupSignInEligibility: async () => 'eligible',
      sendSignInCode: async (value, createUser) => {
        sent.push(`${value}:${createUser}`);
        return { errorCode: null };
      },
    });
    assert.equal(response.status, 200);
  }
  assert.deepEqual(sent, ['gm@rockhill.example:false', 'admin@drevvy.example:false']);
});

test('a failed membership lookup does not send a code or claim the dealership is missing', async () => {
  let calls = 0;
  const response = await handleDealerSignInCode(post('/api/dealer/v1/auth/code', {
    email: 'gm@rockhill.example',
  }, '203.0.113.94'), {
    nowMs: NOW,
    store: new MemoryRateLimitStore(),
    lookupSignInEligibility: async () => 'lookup_failed',
    sendSignInCode: async () => {
      calls += 1;
      return { errorCode: null };
    },
  });
  const body = await response.json() as { error?: string };
  assert.equal(response.status, 503);
  assert.equal(body.error, 'unavailable');
  assert.equal(calls, 0);
});

test('not-found sign-in still spends the rate limit and the timing floor', async () => {
  const store = new MemoryRateLimitStore();
  const waits: number[] = [];
  for (let index = 0; index < DEALER_CODE_EMAIL_PER_QUARTER; index += 1) {
    const response = await handleDealerSignInCode(post('/api/dealer/v1/auth/code', {
      email: 'someone@gmail.com',
    }, '203.0.113.95'), {
      nowMs: NOW,
      store,
      minResponseMs: 25,
      sleep: async (ms) => {
        waits.push(ms);
      },
      sendSignInCode: async () => ({ errorCode: null }),
    });
    assert.equal(response.status, 404);
  }
  const limited = await handleDealerSignInCode(post('/api/dealer/v1/auth/code', {
    email: 'someone@gmail.com',
  }, '203.0.113.95'), {
    nowMs: NOW,
    store,
    sendSignInCode: async () => ({ errorCode: null }),
  });
  assert.equal(limited.status, 429);
  assert.equal(waits.length, DEALER_CODE_EMAIL_PER_QUARTER);
  assert.equal(waits.every((ms) => ms > 0 && ms <= 25), true);
});
