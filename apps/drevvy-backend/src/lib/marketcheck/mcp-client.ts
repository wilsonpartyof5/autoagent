/**
 * MarketCheck MCP HTTP Client
 *
 * Calls the hosted MarketCheck MCP server using JSON-RPC over the
 * StreamableHTTP transport:  https://api.marketcheck.com/mcp?api_key=...
 *
 * Design choices:
 * - No SDK dependency: plain fetch + JSON-RPC so this works in Next.js serverless.
 * - Stateless calls (no session negotiation) — the hosted server handles this.
 * - SSE fallback: if the server streams, we collect the first result frame.
 * - Typed errors for quota (402, or 429 whose message says quota) and
 *   other rate limits (429) so callers can surface them. A tool result can
 *   be HTTP 200 with that refusal inside the text block.
 */

import { dedupeInflight, loadMarketCheck, policyEndpointForTool, stableStringify } from './cache-policy';
import { redactSecrets } from './secrets';
import { recordMarketCheckCall } from './usage';

function marketCheckMcpUrl(): string {
  return (process.env.MARKETCHECK_MCP_URL ?? 'https://api.marketcheck.com/mcp').replace(/\/+$/, '');
}

function marketCheckApiKey(): string {
  return process.env.MARKETCHECK_API_KEY ?? '';
}

// --------------------------------------------------------------------------
// Typed errors
// --------------------------------------------------------------------------

export class McpQuotaError extends Error {
  readonly code = 'MARKETCHECK_QUOTA_EXCEEDED';
  readonly retryAfter?: number;
  constructor(retryAfter?: number) {
    super('Monthly MarketCheck API quota reached. Upgrade your plan to continue.');
    this.name = 'McpQuotaError';
    if (retryAfter != null && Number.isFinite(retryAfter)) this.retryAfter = retryAfter;
  }
}

export class McpRateLimitError extends Error {
  readonly code = 'MARKETCHECK_RATE_LIMITED';
  readonly retryAfter?: number;
  constructor(retryAfter?: number) {
    super('Too many requests to MarketCheck. Please wait a moment and try again.');
    this.name = 'McpRateLimitError';
    this.retryAfter = retryAfter;
  }
}

export type MarketCheckUpstreamKind = 'http' | 'timeout' | 'transport' | 'tool';

/** Timeout, 5xx, transport, or a tool error. A strict caller refunds instead of treating this as "no listing". */
export class MarketCheckUpstreamError extends Error {
  readonly status: number | null;
  readonly kind: MarketCheckUpstreamKind;
  constructor(
    message: string,
    status: number | null = null,
    kind: MarketCheckUpstreamKind = 'http',
  ) {
    super(message);
    this.name = 'MarketCheckUpstreamError';
    this.status = status;
    this.kind = kind;
  }
}

export type McpCallOptions = { strict?: boolean };

// --------------------------------------------------------------------------
// MCP JSON-RPC types
// --------------------------------------------------------------------------

interface McpToolContent {
  type: 'text' | 'image' | 'resource';
  text?: string;
}

interface McpToolResult {
  content: McpToolContent[];
  isError?: boolean;
}

interface McpJsonRpcSuccess {
  jsonrpc: '2.0';
  id: number;
  result: McpToolResult;
}

interface McpJsonRpcError {
  jsonrpc: '2.0';
  id: number;
  error: {
    code: number;
    message: string;
    data?: unknown;
  };
}

type McpJsonRpcResponse = McpJsonRpcSuccess | McpJsonRpcError;

// --------------------------------------------------------------------------
// Request ID counter (per process; not persisted across serverless cold starts)
// --------------------------------------------------------------------------

let requestCounter = 0;

// --------------------------------------------------------------------------
// Core call
// --------------------------------------------------------------------------

/**
 * Call a MarketCheck MCP tool and return the parsed JSON result from the
 * first text content block.
 *
 * Returns null when the listing/resource is not found. Throws McpQuotaError
 * or McpRateLimitError for hard failures that callers must surface.
 * With `strict`, a timeout, 5xx, or tool error throws MarketCheckUpstreamError
 * instead of looking like a missing listing. Search stays non-strict.
 */
export async function callMcpTool<T = unknown>(
  toolName: string,
  args: Record<string, unknown>,
  timeoutMs = 8000,
  options?: McpCallOptions,
): Promise<T | null> {
  const key = stableStringify(args);
  const endpoint = policyEndpointForTool(toolName);
  const load = () => callMcpToolNetwork<T>(toolName, args, timeoutMs, options);
  // Fair price is stored only by getMarketCheckPrice, keyed by VIN + ZIP area.
  if (!endpoint || endpoint === 'marketcheck_price') {
    return dedupeInflight(`mcp:${toolName}:${key}`, load);
  }
  const { value } = await loadMarketCheck(endpoint, key, load);
  return value;
}

async function callMcpToolNetwork<T = unknown>(
  toolName: string,
  args: Record<string, unknown>,
  timeoutMs = 8000,
  options?: McpCallOptions,
): Promise<T | null> {
  const apiKey = marketCheckApiKey();
  if (!apiKey) {
    throw new Error('MARKETCHECK_API_KEY is not configured');
  }

  recordMarketCheckCall(toolName);

  const url = `${marketCheckMcpUrl()}?api_key=${apiKey}`;
  const id = ++requestCounter;

  const payload = JSON.stringify({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: {
      name: toolName,
      arguments: args,
    },
  });

  const controller = new AbortController();
  const tid = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: payload,
      signal: controller.signal,
      cache: 'no-store',
    });

    clearTimeout(tid);

    if (res.status === 402) {
      throw new McpQuotaError();
    }

    if (res.status === 429) {
      const retryAfter = parseInt(res.headers.get('retry-after') ?? '60', 10);
      throw new McpRateLimitError(isNaN(retryAfter) ? 60 : retryAfter);
    }

    if (res.status === 404) {
      return null;
    }

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      console.error(
        JSON.stringify({
          event: 'mc_mcp_http_error',
          tool: toolName,
          status: res.status,
          body: redactSecrets(body.substring(0, 300)),
        }),
      );
      if (options?.strict) {
        throw new MarketCheckUpstreamError(`MarketCheck ${toolName} failed (${res.status})`, res.status, 'http');
      }
      return null;
    }

    const contentType = res.headers.get('content-type') ?? '';

    if (contentType.includes('text/event-stream')) {
      return await parseStreamingResponse<T>(res, toolName, options?.strict === true);
    }

    const json = (await res.json()) as McpJsonRpcResponse;
    return extractContent<T>(json, toolName, options?.strict === true);
  } catch (err) {
    clearTimeout(tid);

    if (
      err instanceof McpQuotaError
      || err instanceof McpRateLimitError
      || err instanceof MarketCheckUpstreamError
    ) {
      throw err;
    }

    const isTimeout = err instanceof Error && err.name === 'AbortError';
    const message = err instanceof Error ? err.message : String(err);
    const cause = err && typeof err === 'object' && 'cause' in err
      ? (err as { cause?: unknown }).cause
      : undefined;
    const causeText = cause instanceof Error ? cause.message : cause == null ? '' : String(cause);
    console.error(
      JSON.stringify({
        event: isTimeout ? 'mc_mcp_timeout' : 'mc_mcp_exception',
        tool: toolName,
        timeoutMs,
        error: redactSecrets(causeText ? `${message} ${causeText}` : message),
      }),
    );
    if (options?.strict) {
      throw new MarketCheckUpstreamError(
        isTimeout ? `MarketCheck ${toolName} timed out` : `MarketCheck ${toolName} failed`,
        null,
        isTimeout ? 'timeout' : 'transport',
      );
    }
    return null;
  }
}

// --------------------------------------------------------------------------
// Helpers
// --------------------------------------------------------------------------

function extractContent<T>(json: McpJsonRpcResponse, toolName: string, strict = false): T | null {
  if ('error' in json) {
    console.error(
      JSON.stringify({
        event: 'mc_mcp_rpc_error',
        tool: toolName,
        code: json.error.code,
        message: redactSecrets(json.error.message),
      }),
    );
    if (strict) throw new MarketCheckUpstreamError(`MarketCheck ${toolName} failed`, null, 'tool');
    return null;
  }

  const result = json.result;
  if (!result) return null;

  const textBlock = result.content?.find((c) => c.type === 'text' && c.text);
  const parsed = parsedTextBlock(textBlock?.text);
  throwIfDeniedEnvelope(parsed);

  if (result.isError) {
    const msg = redactSecrets(textBlock?.text ?? 'unknown MCP tool error');
    console.error(JSON.stringify({ event: 'mc_mcp_tool_error', tool: toolName, msg }));
    if (strict) throw new MarketCheckUpstreamError(`MarketCheck ${toolName} failed`, null, 'tool');
    return null;
  }

  if (parsed === undefined) return null;
  return parsed as T;
}

/** Collect the first data frame from an SSE response and parse it. */
async function parseStreamingResponse<T>(res: Response, toolName: string, strict = false): Promise<T | null> {
  const text = await res.text().catch(() => '');
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) continue;
    const payload = trimmed.slice(5).trim();
    if (payload === '[DONE]') continue;
    try {
      const msg = JSON.parse(payload) as unknown;
      throwIfDeniedEnvelope(msg);
      const result = extractContent<T>(msg as McpJsonRpcResponse, toolName, strict);
      if (result !== null) return result;
    } catch (error) {
      if (
        error instanceof MarketCheckUpstreamError
        || error instanceof McpQuotaError
        || error instanceof McpRateLimitError
      ) throw error;
    }
  }
  return null;
}

const QUOTA_MESSAGE = /quota/i;

function parsedTextBlock(text: string | undefined): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

/**
 * MarketCheck can answer HTTP 200 with a tool result whose text is
 * `{"success":false,"status_code":429,"message":"Monthly API quota exhausted"}`.
 * That is a refusal, not an empty listing.
 */
function throwIfDeniedEnvelope(value: unknown): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const record = value as Record<string, unknown>;
  if (record.success !== false) return;
  const statusCode = record.status_code;
  if (typeof statusCode !== 'number' || !Number.isFinite(statusCode)) return;
  const message = typeof record.message === 'string' ? record.message : '';
  if (statusCode === 402 || (statusCode === 429 && QUOTA_MESSAGE.test(message))) {
    throw new McpQuotaError();
  }
  if (statusCode === 429) throw new McpRateLimitError();
}
