/**
 * Facets-First Canonical Filter Resolver
 *
 * Converts AI-extracted intent (ApiCompatibleFilters) into MarketCheck-validated
 * canonical values by:
 *   1. Keeping a value that is already the local lexicon / verified MarketCheck
 *      string, with no lookup.
 *   2. Otherwise fetching facet value lists. The lists are cached for hours.
 *      Inventory rows from the search are not cached.
 *   3. Using a direct string match for free; falling back to a single AI batch
 *      call when direct matching fails.
 *   4. Falling back gracefully to the existing normalized value on any failure.
 *
 * At most one facet lookup runs per resolve. A known make scopes the model
 * list. An unknown make shares that one lookup with the model list.
 *
 * Exported types:  CanonicalFilters, ResolutionMeta, ResolveResult
 * Exported fn:     resolveCanonicalFilters()
 * Exported fn:     cleanupFacetCache()   – no-op; TTL lives in the shared cache
 */

import { loadMarketCheck } from '@/lib/marketcheck/cache-policy';
import { callMcpTool, McpQuotaError, McpRateLimitError } from '@/lib/marketcheck/mcp-client';
import { recordMarketCheckDedupe } from '@/lib/marketcheck/usage';
import {
  isCanonicalBodyType,
  isCanonicalPowertrain,
  isExactMarketCheckMake,
  type ApiCompatibleFilters,
} from './parse-inventory-query';
import { completeShopperText, createShopperOpenAIClient, shopperOpenAIKey, shopperOpenAIModel } from './shopper-openai';
import { isExactSearchModel } from './vehicle-lexicon';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** All fields are MarketCheck-validated canonical values ready for the API. */
export interface CanonicalFilters {
  minPrice?: number;
  maxPrice?: number;
  make?: string;
  model?: string;
  year?: number;
  minYear?: number;
  maxYear?: number;
  maxMiles?: number;
  condition?: 'new' | 'used' | 'certified';
  bodyType?: string;
  exteriorColor?: string;
  powertrainType?: string;
  seatingCapacity?: number;
  trim?: string;
  fuelType?: string;
  drivetrain?: string;
  thirdRow?: boolean;
  radiusMiles?: number;
}

export interface ResolutionField {
  intent: string;
  resolved: string;
  source: 'direct' | 'ai' | 'fallback';
  confidence: number;
  candidates?: string[];
}

export interface ResolutionMeta {
  /** One entry per categorical field that was actively resolved. */
  fields: Record<string, ResolutionField>;
  /** Where the facet data came from. */
  facetSource: 'cache' | 'mcp' | 'lexicon' | 'none';
  /** Paid facet lookups. Zero when the lexicon or the facet cache answered. */
  facetCalls?: number;
  latencyMs: number;
}

export interface ResolveResult {
  canonicalFilters: CanonicalFilters;
  meta: ResolutionMeta;
}

// ---------------------------------------------------------------------------
// Internal: MCP facet response shapes
// ---------------------------------------------------------------------------

interface MCFacetItem {
  item: string;
  count: number;
}

interface MCFacetsEnvelope {
  data?: {
    facets?: Record<string, MCFacetItem[]>;
    num_found?: number;
  };
}

/**
 * Facet lists expire by TTL in the shared MarketCheck cache.
 * This does not drop a live entry: the parse route calls it often.
 */
export function cleanupFacetCache(): void {}

class FacetListUnavailable extends Error {
  constructor() {
    super('facet list unavailable');
    this.name = 'FacetListUnavailable';
  }
}

/**
 * Cache identity for a facet value list. Field names and an optional make
 * scope only. Coordinates, radius, and shopper text never go in the key.
 */
export function facetValueCacheKey(fields: string[], scopeMake?: string): string {
  const names = [...new Set(fields.map((field) => field.trim()).filter(Boolean))].sort().join(',');
  return scopeMake ? `${names}|make:${scopeMake}` : names;
}

// ---------------------------------------------------------------------------
// Internal: MCP facet fetch
// ---------------------------------------------------------------------------

function facetNames(raw: MCFacetsEnvelope | null, fields: string[]): Record<string, string[]> {
  const data: Record<string, string[]> = {};
  for (const field of fields) {
    const items: MCFacetItem[] = raw?.data?.facets?.[field] ?? [];
    data[field] = items.map((item) => item.item).filter(Boolean);
  }
  return data;
}

/**
 * Fetch one or more field facets from MarketCheck via MCP.
 * The value lists are cached. The listing row in the response is not.
 *
 * @param fields  MCP field names, e.g. ['body_type', 'powertrain_type', 'make']
 * @param scope   Optional filter context to scope make→model hierarchy
 */
async function fetchFacets(
  latitude: number,
  longitude: number,
  radiusMiles: number,
  fields: string[],
  scope?: { make?: string },
): Promise<{ data: Record<string, string[]>; fromCache: boolean }> {
  // Build facets parameter: "field|offset|limit" for each field
  const facetsParam = fields.map((field) => `${field}|0|60`).join(',');

  const args: Record<string, unknown> = {
    latitude,
    longitude,
    radius: radiusMiles,
    rows: 1,
    facets: facetsParam,
    include_build_object: false,
    include_dealer_object: false,
  };
  if (scope?.make) args.make = scope.make;

  const key = facetValueCacheKey(fields, scope?.make);
  try {
    const loaded = await loadMarketCheck('facet_values', key, async () => {
      let raw: MCFacetsEnvelope | null = null;
      try {
        raw = await callMcpTool<MCFacetsEnvelope>('search_active_cars', args, 10000);
      } catch (err) {
        if (err instanceof McpQuotaError) {
          console.error(JSON.stringify({
            event: 'canonical_resolver_quota_exceeded',
            message: '🚫 MarketCheck quota exhausted during facet resolution — resolver will fall back to normalized values',
            fields,
          }));
          throw err;
        }
        if (err instanceof McpRateLimitError) {
          console.warn(JSON.stringify({
            event: 'canonical_resolver_rate_limited',
            retryAfter: err.retryAfter,
            fields,
          }));
          throw err;
        }
        throw err;
      }
      if (!raw?.data?.facets) throw new FacetListUnavailable();
      return facetNames(raw, fields);
    });
    if (loaded.fromCache) recordMarketCheckDedupe('facet_values');
    return { data: loaded.value, fromCache: loaded.fromCache };
  } catch (err) {
    if (err instanceof FacetListUnavailable) {
      return { data: facetNames(null, fields), fromCache: false };
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Internal: field-name mapping between our API surface and MCP facet names
// ---------------------------------------------------------------------------

const FIELD_TO_FACET: Record<string, string> = {
  bodyType: 'body_type',
  powertrainType: 'powertrain_type',
  make: 'make',
  model: 'model',
};

// ---------------------------------------------------------------------------
// Internal: AI batch resolver
// ---------------------------------------------------------------------------

interface ResolvedValue {
  value: string | null;
  source: 'direct' | 'ai' | 'fallback';
  confidence: number;
}

/**
 * Resolve multiple categorical fields in a single AI call.
 * Attempts a free direct-match first; only calls the LLM for fields that
 * didn't match.
 *
 * @param intents  { fieldName: userIntentString }
 * @param facets   { mcpFieldName: string[] } — from fetchFacets()
 */
async function resolveAllCategoricalFields(
  intents: Record<string, string>,
  facets: Record<string, string[]>,
  options?: { quiet?: boolean; timeoutMs?: number },
): Promise<Record<string, ResolvedValue>> {
  const results: Record<string, ResolvedValue> = {};
  const needsAI: Record<string, string> = {};

  // Pass 1: free direct case-insensitive match
  for (const [field, intent] of Object.entries(intents)) {
    const mcpField = FIELD_TO_FACET[field];
    const candidates = facets[mcpField] ?? [];

    if (candidates.length === 0) {
      // No facets returned — keep the normalized value as-is
      results[field] = { value: intent, source: 'fallback', confidence: 0.5 };
      continue;
    }

    const direct = candidates.find(
      (c) => c.toLowerCase() === intent.toLowerCase(),
    );
    if (direct) {
      results[field] = { value: direct, source: 'direct', confidence: 1.0 };
    } else {
      needsAI[field] = intent;
    }
  }

  if (Object.keys(needsAI).length === 0) return results;

  // Pass 2: one shopping-model call for every field that did not match a facet.
  if (!shopperOpenAIKey()) {
    for (const [field, intent] of Object.entries(needsAI)) {
      results[field] = { value: intent, source: 'fallback', confidence: 0.5 };
    }
    return results;
  }

  const openai = createShopperOpenAIClient();

  // Build a compact structured prompt
  const fieldLines = Object.entries(needsAI)
    .map(([field, intent]) => {
      const mcpField = FIELD_TO_FACET[field];
      const candidates = facets[mcpField] ?? [];
      return `"${field}": user said "${intent}", valid values: ${JSON.stringify(candidates)}`;
    })
    .join('\n');

  const prompt = `You are mapping user vehicle search terms to canonical API values.

For each field below, pick the EXACT string from the "valid values" list that best matches what the user meant. If nothing fits, use null.
Return valid JSON only — no explanation, no extra keys.

Fields:
${fieldLines}

Return format: {"fieldName": "chosen value or null", ...}`;

  try {
    const content = (await completeShopperText(openai, {
      model: shopperOpenAIModel(),
      instructions: 'Return valid JSON only.',
      user: prompt,
      maxOutputTokens: 2000,
      jsonObject: true,
      signal: options?.timeoutMs ? AbortSignal.timeout(options.timeoutMs) : undefined,
    })).trim();
    const parsed: Record<string, string | null> = content ? JSON.parse(content) : {};

    for (const [field, intent] of Object.entries(needsAI)) {
      const mcpField = FIELD_TO_FACET[field];
      const candidates = facets[mcpField] ?? [];
      const chosen = parsed[field];

      if (chosen && chosen !== 'null' && candidates.includes(chosen)) {
        results[field] = { value: chosen, source: 'ai', confidence: 0.85 };
      } else if (chosen && chosen !== 'null') {
        // AI returned something not in the exact list — attempt partial rescue
        const loose = candidates.find(
          (c) =>
            c.toLowerCase().includes(chosen.toLowerCase()) ||
            chosen.toLowerCase().includes(c.toLowerCase()),
        );
        results[field] = loose
          ? { value: loose, source: 'ai', confidence: 0.65 }
          : { value: intent, source: 'fallback', confidence: 0.5 };
      } else {
        // AI returned null or couldn't match — keep normalized intent
        results[field] = { value: intent, source: 'fallback', confidence: 0.5 };
      }
    }
  } catch (err) {
    if (!options?.quiet) {
      console.error(JSON.stringify(upstreamErrorLog('canonical_resolver_ai_error', err)));
    }
    for (const [field, intent] of Object.entries(needsAI)) {
      results[field] = { value: intent, source: 'fallback', confidence: 0.5 };
    }
  }

  return results;
}

// ---------------------------------------------------------------------------
// Public: main resolver
// ---------------------------------------------------------------------------

/**
 * Resolve API-compatible filters into MarketCheck-validated canonical values.
 *
 * Numeric and condition fields are passed through directly.
 * Categorical fields (bodyType, powertrainType, make, model) are resolved
 * against live MCP facets:
 *   - Pass 1: bodyType, powertrainType, make — one MCP call
 *   - Pass 2: model (scoped by resolved make) — second MCP call only if needed
 *
 * On any MCP or AI failure the resolver falls back to the normalized values
 * that were already in apiFilters, so it never blocks the search.
 *
 * @param apiFilters   Normalized intent from validateAndNormalize()
 * @param context      Location used to scope facets (lat/lng required)
 */
/** Safe log shape: field name and match source. Never the shopper's text. */
export function canonicalResolveLogRecord(meta: ResolutionMeta): {
  event: 'canonical_resolve_complete';
  latencyMs: number;
  facetSource: ResolutionMeta['facetSource'];
  facetCalls: number;
  fields: Array<{ field: string; source: string }>;
} {
  return {
    event: 'canonical_resolve_complete',
    latencyMs: meta.latencyMs,
    facetSource: meta.facetSource,
    facetCalls: meta.facetCalls ?? 0,
    fields: Object.entries(meta.fields).map(([field, value]) => ({
      field,
      source: value.source,
    })),
  };
}

export function upstreamErrorLog(event: string, err: unknown): { event: string; name: string; code?: string | number } {
  const record: { event: string; name: string; code?: string | number } = {
    event,
    name: err instanceof Error ? err.name : 'Error',
  };
  if (err && typeof err === 'object' && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string' || typeof code === 'number') record.code = code;
  }
  return record;
}

export async function resolveCanonicalFilters(
  apiFilters: ApiCompatibleFilters,
  context: {
    latitude: number;
    longitude: number;
    radiusMiles?: number;
    /** Ask sets this so shopper text is not written to logs. */
    quiet?: boolean;
    timeoutMs?: number;
  },
): Promise<ResolveResult> {
  const t0 = Date.now();
  const radius = context.radiusMiles ?? 50;

  const meta: ResolutionMeta = {
    fields: {},
    facetSource: 'none',
    latencyMs: 0,
  };

  // --- Passthrough for numeric / controlled-enum fields ---
  const canonical: CanonicalFilters = {
    minPrice: apiFilters.minPrice,
    maxPrice: apiFilters.maxPrice,
    year: apiFilters.year,
    minYear: apiFilters.minYear,
    maxYear: apiFilters.maxYear,
    maxMiles: apiFilters.maxMiles,
    condition: apiFilters.condition,
    seatingCapacity: apiFilters.seatingCapacity,
    // Pass-through directly (no facet resolution needed for color)
    ...(apiFilters.exteriorColor && { exteriorColor: apiFilters.exteriorColor }),
    // Categorical defaults (overwritten below if resolution succeeds)
    ...(apiFilters.make && { make: apiFilters.make }),
    ...(apiFilters.model && { model: apiFilters.model }),
    ...(apiFilters.bodyType && { bodyType: apiFilters.bodyType }),
    ...(apiFilters.powertrainType && { powertrainType: apiFilters.powertrainType }),
    ...(apiFilters.trim && { trim: apiFilters.trim }),
    ...(apiFilters.fuelType && { fuelType: apiFilters.fuelType }),
    ...(apiFilters.drivetrain && { drivetrain: apiFilters.drivetrain }),
    ...(apiFilters.thirdRow ? { thirdRow: true } : {}),
    ...(apiFilters.radiusMiles != null ? { radiusMiles: apiFilters.radiusMiles } : {}),
  };

  // Identify which categorical fields we actually have intent for
  const intents: Record<string, string> = {};
  const fields: string[] = [];
  let categorical = false;

  const noteExact = (field: string, intent: string) => {
    meta.fields[field] = {
      intent,
      resolved: intent,
      source: 'direct',
      confidence: 1,
    };
  };

  if (apiFilters.bodyType) {
    categorical = true;
    if (isCanonicalBodyType(apiFilters.bodyType)) noteExact('bodyType', apiFilters.bodyType);
    else {
      intents.bodyType = apiFilters.bodyType;
      fields.push('body_type');
    }
  }
  if (apiFilters.powertrainType) {
    categorical = true;
    if (isCanonicalPowertrain(apiFilters.powertrainType)) noteExact('powertrainType', apiFilters.powertrainType);
    else {
      intents.powertrainType = apiFilters.powertrainType;
      fields.push('powertrain_type');
    }
  }
  // A comma-separated make is already canonical. Facet matching would collapse
  // it to one value, and a per-make lookup would add MarketCheck calls.
  const singleMake = Boolean(apiFilters.make && !apiFilters.make.includes(','));
  if (singleMake && apiFilters.make) {
    categorical = true;
    if (isExactMarketCheckMake(apiFilters.make)) noteExact('make', apiFilters.make);
    else {
      intents.make = apiFilters.make;
      fields.push('make');
    }
  }
  const singleModel = Boolean(
    apiFilters.model
    && !apiFilters.model.includes(',')
    && canonical.make
    && !canonical.make.includes(','),
  );
  const modelNeedsFacet = Boolean(
    singleModel
    && apiFilters.model
    && canonical.make
    && !isExactSearchModel(apiFilters.model, canonical.make),
  );
  if (singleModel && apiFilters.model && !modelNeedsFacet) {
    categorical = true;
    noteExact('model', apiFilters.model);
  }
  if (modelNeedsFacet && apiFilters.model) {
    categorical = true;
    intents.model = apiFilters.model;
    fields.push('model');
  }

  if (fields.length === 0) {
    meta.facetSource = categorical ? 'lexicon' : 'none';
    meta.facetCalls = 0;
    meta.latencyMs = Date.now() - t0;
    if (categorical && !context.quiet) console.log(JSON.stringify(canonicalResolveLogRecord(meta)));
    return { canonicalFilters: canonical, meta };
  }

  // A known make scopes the model list, matching the old second lookup.
  // An unknown make stays unscoped so make and model share one call.
  const scopedMake = canonical.make && isExactMarketCheckMake(canonical.make) && modelNeedsFacet
    ? canonical.make
    : undefined;
  const scope = scopedMake ? { make: scopedMake } : undefined;

  try {
    const { data: facets, fromCache } = await fetchFacets(
      context.latitude,
      context.longitude,
      radius,
      fields,
      scope,
    );
    meta.facetSource = fromCache ? 'cache' : 'mcp';
    meta.facetCalls = fromCache ? 0 : 1;

    const resolvedFields = await resolveAllCategoricalFields(intents, facets, {
      quiet: context.quiet,
      timeoutMs: context.timeoutMs,
    });

    for (const [field, resolved] of Object.entries(resolvedFields)) {
      if (resolved.value !== null) {
        if (field === 'bodyType') canonical.bodyType = resolved.value;
        if (field === 'powertrainType') canonical.powertrainType = resolved.value;
        if (field === 'make') canonical.make = resolved.value;
        if (field === 'model') canonical.model = resolved.value;
      }
      const candidates = facets[FIELD_TO_FACET[field]];
      meta.fields[field] = {
        intent: intents[field],
        resolved: resolved.value ?? intents[field],
        source: resolved.source,
        confidence: resolved.confidence,
        // Make lists are long. Model lists are truncated. Body and powertrain stay whole.
        ...(field === 'model' ? { candidates: candidates?.slice(0, 20) } : {}),
        ...(field !== 'make' && field !== 'model' ? { candidates } : {}),
      };
    }
  } catch (err) {
    // Any MCP/AI failure — canonical already holds passthrough normalized values
    if (!context.quiet) {
      console.error(JSON.stringify(upstreamErrorLog('canonical_resolver_error', err)));
    }
    meta.facetSource = 'none';
    meta.facetCalls = 0;
  }

  meta.latencyMs = Date.now() - t0;

  if (!context.quiet) {
    console.log(JSON.stringify(canonicalResolveLogRecord(meta)));
  }

  return { canonicalFilters: canonical, meta };
}
