/**
 * OpenAI direct client for Ask and Discovery.
 * gpt-6 rejects Chat Completions `max_tokens` and `temperature`.
 * The call uses the Responses API, same as the deal brain, with no
 * reasoning effort so the 8s Ask timeout still covers a short parse.
 */

import OpenAI from 'openai';

import { DEFAULT_OPENAI_MODEL } from '@/lib/brain/config';

export const SHOPPER_OPENAI_BASE_URL = 'https://api.openai.com/v1';

export function shopperOpenAIModel(env: Record<string, string | undefined> = process.env): string {
  const configured = env.OPENAI_MODEL?.trim();
  return configured || DEFAULT_OPENAI_MODEL;
}

export function shopperOpenAIKey(env: Record<string, string | undefined> = process.env): string | undefined {
  const key = env.OPENAI_API_KEY?.trim();
  return key || undefined;
}

export function createShopperOpenAIClient(
  env: Record<string, string | undefined> = process.env,
): OpenAI {
  const apiKey = shopperOpenAIKey(env);
  if (!apiKey) throw new Error('OPENAI_API_KEY is required');
  return new OpenAI({ apiKey, baseURL: SHOPPER_OPENAI_BASE_URL });
}

/** gpt-5, gpt-6, o-series, and grok reject max_tokens on chat completions. */
export function shopperUsesResponsesApi(model: string): boolean {
  const name = model.trim().toLowerCase().replace(/^openai\//, '');
  return name.startsWith('gpt-6') || name.startsWith('gpt-5') || name.startsWith('grok-') || /^o\d/.test(name);
}

export type ShopperJsonSchema = {
  name: string;
  schema: Record<string, unknown>;
};

export async function completeShopperText(
  client: OpenAI,
  input: {
    model: string;
    instructions: string;
    user: string;
    maxOutputTokens?: number;
    schema?: ShopperJsonSchema;
    jsonObject?: boolean;
    signal?: AbortSignal;
  },
): Promise<string> {
  if (shopperUsesResponsesApi(input.model)) {
    const format = input.schema
      ? {
        type: 'json_schema' as const,
        name: input.schema.name,
        strict: true,
        schema: input.schema.schema,
      }
      : input.jsonObject
        ? { type: 'json_object' as const }
        : undefined;
    const response = await client.responses.create({
      model: input.model,
      instructions: input.instructions,
      input: input.user,
      ...(input.maxOutputTokens ? { max_output_tokens: input.maxOutputTokens } : {}),
      store: false,
      ...(format ? { text: { format } } : {}),
    }, input.signal ? { signal: input.signal } : undefined);
    if (response.error) {
      const failure = new Error('model response error');
      const code = response.error.code ?? 'provider_error';
      throw Object.assign(failure, { code, status: null });
    }
    return response.output_text ?? '';
  }

  if (input.schema) {
    const completion = await client.beta.chat.completions.parse({
      model: input.model,
      messages: [
        { role: 'system', content: input.instructions },
        { role: 'user', content: input.user },
      ],
      ...(input.maxOutputTokens ? { max_tokens: input.maxOutputTokens } : {}),
      response_format: {
        type: 'json_schema',
        json_schema: {
          name: input.schema.name,
          strict: true,
          schema: input.schema.schema,
        },
      },
    }, input.signal ? { signal: input.signal } : undefined);
    return completion.choices[0]?.message?.content?.trim() ?? '';
  }

  const completion = await client.chat.completions.create({
    model: input.model,
    messages: [
      { role: 'system', content: input.instructions },
      { role: 'user', content: input.user },
    ],
    ...(input.maxOutputTokens ? { max_tokens: input.maxOutputTokens } : {}),
    ...(input.jsonObject ? { response_format: { type: 'json_object' as const } } : {}),
  }, input.signal ? { signal: input.signal } : undefined);
  return completion.choices[0]?.message?.content?.trim() ?? '';
}

export type ProviderFailure = {
  status: number | null;
  code: string;
};

function readString(error: unknown, key: string): string {
  if (!error || typeof error !== 'object' || !(key in error)) return '';
  const value = (error as Record<string, unknown>)[key];
  return typeof value === 'string' ? value : '';
}

function readStatus(error: unknown): number | null {
  if (!error || typeof error !== 'object' || !('status' in error)) return null;
  const value = (error as { status?: unknown }).status;
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Stable code only. The message, headers, and body are not returned. */
export function classifyProviderFailure(error: unknown): ProviderFailure {
  const status = readStatus(error);
  const name = error instanceof Error ? error.name : '';
  const code = readString(error, 'code') || readString((error as { error?: unknown } | null)?.error, 'code');
  const param = readString(error, 'param');
  if (
    name === 'AbortError'
    || name === 'TimeoutError'
    || name === 'APIUserAbortError'
    || code === 'ETIMEDOUT'
    || code === 'UND_ERR_CONNECT_TIMEOUT'
    || code === 'timeout'
  ) {
    return { status, code: 'timeout' };
  }
  if (status === 401 || code === 'invalid_api_key' || name === 'AuthenticationError') {
    return { status: status ?? 401, code: 'invalid_api_key' };
  }
  if (status === 403 || name === 'PermissionDeniedError') {
    return { status: status ?? 403, code: code || 'permission_denied' };
  }
  if (status === 404 || code === 'model_not_found') {
    return { status: status ?? 404, code: 'model_not_found' };
  }
  if (name === 'SchemaParseError' || code === 'schema_parse_failed') {
    return { status, code: 'schema_parse_failed' };
  }
  if (status === 400 && /schema|response_format|text\.format/i.test(param)) {
    return { status, code: 'schema_parse_failed' };
  }
  if (status === 400) return { status, code: code || 'invalid_request' };
  if (name === 'APIConnectionError' || error instanceof TypeError) {
    return { status, code: code || 'connection_error' };
  }
  return { status, code: code || 'provider_error' };
}

export function logProviderFailure(input: {
  provider: string;
  model: string;
  status: number | null;
  code: string;
  latencyMs: number;
}): void {
  console.warn(JSON.stringify({
    event: 'consumer_ask_provider_error',
    provider: input.provider,
    model: input.model,
    status: input.status,
    code: input.code,
    latencyMs: Math.max(0, Math.round(input.latencyMs)),
  }));
}

export function logParserFallback(reason: 'llm_unavailable' | 'parse_failed' | 'reply_failed'): void {
  console.warn(JSON.stringify({
    event: 'consumer_ask_parser_fallback',
    provider: 'parser',
    reason,
  }));
}
