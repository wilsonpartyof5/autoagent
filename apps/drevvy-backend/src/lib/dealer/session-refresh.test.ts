import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { NextRequest } from 'next/server';

import { middleware } from '../../middleware';
import { dealerApiPath, dealerAuthCookieOptions, dealerSessionRefreshAllowed, refreshSupabaseSession } from './session-refresh';

const HERE = dirname(fileURLToPath(import.meta.url));

test('dealer api paths are refreshed with the desk pages', () => {
  assert.equal(dealerApiPath('/api/dealer/v1/session'), true);
  assert.equal(dealerApiPath('/api/dealer'), true);
  assert.equal(dealerApiPath('/dealer/inbox'), false);
  const source = readFileSync(join(HERE, '../../middleware.ts'), 'utf8');
  assert.match(source, /refreshSupabaseSession\(request\)/);
  assert.match(source, /dealerApiPath\(pathname\)/);
  assert.match(source, /'\/api\/dealer\/:path\*'/);
  assert.equal(source.includes('if (dealerPath(pathname)) {\n    return NextResponse.next()'), false);
});

test('a refreshed dealer session writes a secure cookie and keeps the desk up when refresh throws', async () => {
  const request = new NextRequest('https://admin.drevvy.com/dealer/inbox', {
    headers: {
      host: 'admin.drevvy.com',
      cookie: 'sb-access-token=old',
    },
  });
  const response = await refreshSupabaseSession(request, {
    nodeEnv: 'production',
    getUser: async (cookies) => {
      assert.equal(cookies.getAll().some((cookie) => cookie.value === 'old'), true);
      cookies.setAll([{
        name: 'sb-access-token',
        value: 'refreshed',
        options: { path: '/', sameSite: 'lax', httpOnly: false },
      }]);
    },
  });
  const setCookie = response.headers.getSetCookie().join('; ');
  assert.match(setCookie, /sb-access-token=refreshed/);
  assert.match(setCookie, /Secure/i);
  assert.match(setCookie, /SameSite=lax/i);
  assert.equal(dealerAuthCookieOptions('production').secure, true);
  assert.equal(dealerAuthCookieOptions('production').httpOnly, false);
  assert.equal(dealerAuthCookieOptions('development').secure, undefined);
  assert.equal(dealerAuthCookieOptions('development').httpOnly, false);
  const login = readFileSync(join(HERE, '../../components/dealer/login-form.tsx'), 'utf8');
  const signOut = readFileSync(join(HERE, '../../components/dealer/sign-out-button.tsx'), 'utf8');
  assert.match(login, /createBrowserClient|@\/lib\/supabase\/client/);
  assert.match(login, /verifyOtp/);
  assert.match(signOut, /auth\.signOut/);

  const thrown = await refreshSupabaseSession(request, {
    nodeEnv: 'production',
    getUser: async () => {
      throw new Error('auth down');
    },
  });
  assert.equal(thrown.status, 200);
  assert.equal(thrown.headers.getSetCookie().length, 0);
});

test('a cross-site fetch does not refresh the dealer session, and a navigation does', async () => {
  const crossSite = new NextRequest('https://admin.drevvy.com/api/dealer/v1/session', {
    headers: {
      host: 'admin.drevvy.com',
      origin: 'https://evil.example',
      'sec-fetch-site': 'cross-site',
      'sec-fetch-mode': 'cors',
      'sec-fetch-dest': 'empty',
      cookie: 'sb-access-token=old',
    },
  });
  assert.equal(dealerSessionRefreshAllowed(crossSite), false);
  const blocked = await middleware(crossSite);
  assert.equal(blocked.headers.getSetCookie().length, 0);

  const linked = new NextRequest('https://admin.drevvy.com/dealer/inbox', {
    headers: {
      host: 'admin.drevvy.com',
      'sec-fetch-site': 'cross-site',
      'sec-fetch-mode': 'navigate',
      'sec-fetch-dest': 'document',
    },
  });
  assert.equal(dealerSessionRefreshAllowed(linked), true);
  const typed = new NextRequest('https://admin.drevvy.com/dealer/inbox', {
    headers: { host: 'admin.drevvy.com', 'sec-fetch-site': 'none' },
  });
  assert.equal(dealerSessionRefreshAllowed(typed), true);
  const same = new NextRequest('https://admin.drevvy.com/api/dealer/v1/session', {
    method: 'POST',
    headers: {
      host: 'admin.drevvy.com',
      origin: 'https://admin.drevvy.com',
      'sec-fetch-site': 'same-origin',
    },
  });
  assert.equal(dealerSessionRefreshAllowed(same), true);

  const forwarded = new NextRequest('https://admin.drevvy.com/api/dealer/v1/session', {
    method: 'POST',
    headers: {
      host: 'admin.drevvy.com',
      'x-forwarded-host': 'evil.example',
      origin: 'https://evil.example',
      'sec-fetch-site': 'same-origin',
    },
  });
  assert.equal(dealerSessionRefreshAllowed(forwarded), false);
  const realHost = new NextRequest('https://admin.drevvy.com/api/dealer/v1/session', {
    method: 'POST',
    headers: {
      host: 'admin.drevvy.com',
      'x-forwarded-host': 'evil.example',
      origin: 'https://admin.drevvy.com',
      'sec-fetch-site': 'same-origin',
    },
  });
  assert.equal(dealerSessionRefreshAllowed(realHost), true);
  const source = readFileSync(join(HERE, 'session-refresh.ts'), 'utf8');
  assert.equal(source.includes('x-forwarded-host'), false);
});

test('refresh does nothing until supabase is configured, and dealer pages still load', async () => {
  const request = new NextRequest('https://admin.drevvy.com/dealer/login', {
    headers: { host: 'admin.drevvy.com' },
  });
  const skipped = await refreshSupabaseSession(request, { url: null, anonKey: null, nodeEnv: 'production' });
  assert.equal(skipped.status, 200);
  assert.equal(skipped.headers.getSetCookie().length, 0);

  const env = process.env as Record<string, string | undefined>;
  const previousNode = env.NODE_ENV;
  const previousVercel = env.VERCEL_ENV;
  const previousUrl = env.NEXT_PUBLIC_SUPABASE_URL;
  const previousKey = env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  try {
    env.NODE_ENV = 'development';
    delete env.VERCEL_ENV;
    delete env.NEXT_PUBLIC_SUPABASE_URL;
    delete env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    const local = await middleware(new NextRequest('http://127.0.0.1:3000/dealer/inbox', {
      headers: { host: '127.0.0.1:3000' },
    }));
    assert.equal(local.status, 200);
  } finally {
    env.NODE_ENV = previousNode;
    env.VERCEL_ENV = previousVercel;
    env.NEXT_PUBLIC_SUPABASE_URL = previousUrl;
    env.NEXT_PUBLIC_SUPABASE_ANON_KEY = previousKey;
  }
});
