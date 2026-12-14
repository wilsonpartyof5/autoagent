/**
 * Auth cookies written by @supabase/ssr. Production responses set Secure
 * even when the library omits it.
 */
export function withSecureAuthCookie<T extends object>(
  options: T | undefined,
  nodeEnv: string | undefined = process.env.NODE_ENV,
): T & { secure?: boolean } {
  const base = (options ?? {}) as T;
  if (nodeEnv !== 'production') return base;
  return { ...base, secure: true };
}
