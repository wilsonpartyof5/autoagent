import { type EmailOtpType } from '@supabase/supabase-js';
import { NextResponse } from 'next/server';

import { dealerOtpType } from '@/lib/dealer/auth-redirect';
import { dealerHomePath } from '@/lib/dealer/dealer-home';
import { loadDealerMemberships, userIsPlatformAdmin } from '@/lib/dealer/session';
import { recordDealerMailbox } from '@/lib/dealer/team-invites-store';
import { createClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const url = new URL(request.url);
  const login = new URL('/dealer/login', url.origin);
  const inbox = new URL('/dealer/inbox', url.origin);
  const homeFor = (platformAdmin: boolean, rooftops: readonly unknown[]) => (
    new URL(dealerHomePath({ platformAdmin, rooftops }), url.origin)
  );
  const code = url.searchParams.get('code');
  const tokenHash = url.searchParams.get('token_hash');
  const type = dealerOtpType(url.searchParams.get('type'));
  const supabase = await createClient();

  if (code) {
    const exchanged = await supabase.auth.exchangeCodeForSession(code);
    if (exchanged.error) {
      login.searchParams.set('error', 'link');
      return NextResponse.redirect(login);
    }
    return finishDealerSignIn(supabase, login, inbox, homeFor);
  }

  if (tokenHash && type) {
    const verified = await supabase.auth.verifyOtp({
      token_hash: tokenHash,
      type: type as EmailOtpType,
    });
    if (verified.error) {
      login.searchParams.set('error', 'link');
      return NextResponse.redirect(login);
    }
    return finishDealerSignIn(supabase, login, inbox, homeFor);
  }

  login.searchParams.set('error', 'link');
  return NextResponse.redirect(login);
}

async function finishDealerSignIn(
  supabase: Awaited<ReturnType<typeof createClient>>,
  login: URL,
  inbox: URL,
  homeFor: (platformAdmin: boolean, rooftops: readonly unknown[]) => URL,
) {
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) {
    login.searchParams.set('error', 'link');
    return NextResponse.redirect(login);
  }
  try {
    await recordDealerMailbox(user.id);
  } catch {
    // Sign-in still finishes. The desk records the mailbox on the next request.
  }
  try {
    const rooftops = await loadDealerMemberships(user.id);
    let platformAdmin = false;
    try {
      platformAdmin = await userIsPlatformAdmin(user.id);
    } catch {
      platformAdmin = false;
    }
    if (rooftops.length === 0 && !platformAdmin) {
      return NextResponse.redirect(new URL('/dealer/start', login.origin));
    }
    return NextResponse.redirect(homeFor(platformAdmin, rooftops));
  } catch {
    // Membership lookup failed closed for a non-member and open for a blip.
    // A configured desk still checks the session on the next page.
  }
  return NextResponse.redirect(inbox);
}
