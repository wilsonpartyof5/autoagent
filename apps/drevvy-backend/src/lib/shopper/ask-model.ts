/**
 * Ask model chain. OpenAI direct only.
 *
 * OPENAI_API_KEY at https://api.openai.com/v1. The model is OPENAI_MODEL, or
 * gpt-6-astra when that is unset. A missing key or a failed call keeps the
 * deterministic parser. The gateway is not used.
 */

import OpenAI from 'openai';

import {
  classifyProviderFailure,
  logProviderFailure,
  shopperOpenAIModel,
  SHOPPER_OPENAI_BASE_URL,
} from '../query/shopper-openai';

export const ASK_OPENAI_BASE_URL = SHOPPER_OPENAI_BASE_URL;
export const ASK_PARSE_MAX_TOKENS = 800;

export type AskModelProvider = 'gateway' | 'openai';

export type AskProviderChoice = {
  provider: AskModelProvider;
  apiKey: string;
  baseURL: string;
  model: string;
};

export type AskModelContext = {
  provider: AskModelProvider;
  model: string;
  baseURL: string;
  client: OpenAI;
  signal: AbortSignal;
};

export type AskModelResult<T> =
  | { ok: true; value: T; provider: AskModelProvider }
  | { ok: false; reason: 'unavailable' | 'failed'; provider: AskModelProvider | 'parser' };

export function askNativeModel(env: Record<string, string | undefined>): string {
  return shopperOpenAIModel(env);
}

export function askProviderPlan(env: Record<string, string | undefined>): AskProviderChoice[] {
  const openaiKey = env.OPENAI_API_KEY?.trim();
  if (!openaiKey) return [];
  return [{
    provider: 'openai',
    apiKey: openaiKey,
    baseURL: ASK_OPENAI_BASE_URL,
    model: askNativeModel(env),
  }];
}

/** Auth and connection failures may try the next provider. A timeout does not. */
export function isAskProviderFallback(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const status = 'status' in error ? Number((error as { status?: unknown }).status) : Number.NaN;
  if (status === 401 || status === 403) return true;
  const name = error instanceof Error ? error.name : '';
  if (name === 'AbortError' || name === 'APIUserAbortError' || name === 'TimeoutError') return false;
  if (name === 'AuthenticationError' || name === 'PermissionDeniedError' || name === 'APIConnectionError') {
    return true;
  }
  if (error instanceof TypeError) return true;
  const code = 'code' in error ? String((error as { code?: unknown }).code) : '';
  return code === 'ECONNRESET'
    || code === 'ECONNREFUSED'
    || code === 'ENOTFOUND'
    || code === 'ETIMEDOUT'
    || code === 'EAI_AGAIN'
    || code === 'UND_ERR_CONNECT_TIMEOUT';
}

export async function callAskModel<T>(
  env: Record<string, string | undefined>,
  run: (ctx: AskModelContext) => Promise<T>,
  options?: {
    timeoutMs?: number;
    createClient?: (choice: { apiKey: string; baseURL: string }) => OpenAI;
  },
): Promise<AskModelResult<T>> {
  const plan = askProviderPlan(env);
  const timeoutMs = options?.timeoutMs ?? 8_000;
  if (plan.length === 0) return { ok: false, reason: 'unavailable', provider: 'parser' };
  for (let index = 0; index < plan.length; index += 1) {
    const choice = plan[index];
    const client = options?.createClient
      ? options.createClient({ apiKey: choice.apiKey, baseURL: choice.baseURL })
      : new OpenAI({ apiKey: choice.apiKey, baseURL: choice.baseURL });
    const started = Date.now();
    try {
      const value = await run({
        provider: choice.provider,
        model: choice.model,
        baseURL: choice.baseURL,
        client,
        signal: AbortSignal.timeout(timeoutMs),
      });
      return { ok: true, value, provider: choice.provider };
    } catch (error) {
      const failure = classifyProviderFailure(error);
      logProviderFailure({
        provider: choice.provider,
        model: choice.model,
        status: failure.status,
        code: failure.code,
        latencyMs: Date.now() - started,
      });
      const another = index < plan.length - 1;
      if (another && isAskProviderFallback(error)) continue;
      return { ok: false, reason: 'failed', provider: choice.provider };
    }
  }
  return { ok: false, reason: 'unavailable', provider: 'parser' };
}
