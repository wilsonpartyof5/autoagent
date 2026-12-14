import { createClient as createAuthClient } from '@supabase/supabase-js';

import { createClient } from '@/lib/supabase/server';

import type { DealerAuthSendResult } from './dealer-auth-http';

function codeOf(error: { code?: string } | null): string | null {
  if (!error) return null;
  return error.code || 'invalid_credentials';
}

/**
 * Sends a code with the anon key and does not start a browser session.
 * No redirect is set, so Auth has nothing to put in a link.
 */
export function createDealerCodeSender(env: NodeJS.ProcessEnv = process.env) {
  const url = env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const anon = env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();
  if (!url || !anon) return null;
  return createAuthClient(url, anon, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

export async function sendDealerSignInCode(email: string, createUser: boolean): Promise<DealerAuthSendResult> {
  const supabase = createDealerCodeSender();
  if (!supabase) return { errorCode: 'unavailable' };
  const { error } = await supabase.auth.signInWithOtp({
    email,
    options: { shouldCreateUser: createUser },
  });
  return { errorCode: codeOf(error) };
}

export async function sendDealerRecoveryCode(email: string): Promise<DealerAuthSendResult> {
  const supabase = createDealerCodeSender();
  if (!supabase) return { errorCode: 'unavailable' };
  const { error } = await supabase.auth.resetPasswordForEmail(email);
  return { errorCode: codeOf(error) };
}

/** Password sign-in stores the session on the dealer host cookies. */
export async function signInDealerWithPassword(email: string, password: string): Promise<DealerAuthSendResult> {
  const supabase = await createClient();
  const { error } = await supabase.auth.signInWithPassword({ email, password });
  return { errorCode: codeOf(error) };
}

/** Saves a password for the signed-in dealer after the server policy check. */
export async function updateDealerPassword(password: string, nonce: string | null): Promise<DealerAuthSendResult> {
  const supabase = await createClient();
  const { data } = await supabase.auth.getUser();
  if (!data.user) return { errorCode: 'session_missing' };
  const { error } = await supabase.auth.updateUser(nonce ? { password, nonce } : { password });
  return { errorCode: codeOf(error) };
}
