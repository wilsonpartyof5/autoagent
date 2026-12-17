/**
 * Multi-turn filter carry-over for POST /api/consumer/ask.
 *
 * The client may echo the previous response `filters` as `previousFilters`.
 * When that field is omitted and the shopper presents a verified
 * conversation id, a bounded in-memory cache supplies the same object.
 * The cache key is sha256(`${userId}:${conversationId}`). Raw ids are not
 * stored. Nothing is written to the database, and error responses are not cached.
 *
 * A reset phrase drops carried filters. A leading reset clause is removed
 * before parsing (`messageForAskParse`) so "New search:" is not read as
 * condition "new", while this module still treats the original message
 * as a reset. A changed make, model, body, powertrain, fuel, year, or
 * location replaces the fields that would contradict it. Every other
 * carried field stays until the new turn sets it.
 *
 * "Actually show me pickup trucks" is a new search. "Actually make it
 * under $28,000" is not: a pivot counts only when the words after it
 * name a make, model, or body. "Show me all colors" clears only color.
 * The cache also keeps the ordered vehicles from a needs recommendation
 * so a later turn can say "the second one".
 */

import { createHash } from 'node:crypto';

import { askMessageAddsVehicle, askTextNamesVehicle, messageClearsExteriorColor } from '@/lib/query/deterministic-parse';
import type { AskRecommendation } from '@/lib/shopper/ask-recommendations';
import type { ParsedFilters, ParseOpenAIResult } from '@/lib/query/parse-inventory-query';
import { joinSearchValues, splitSearchValues } from '@/lib/query/vehicle-lexicon';

export const ASK_FILTER_CACHE_MAX = 2_000;
export const ASK_FILTER_CACHE_TTL_MS = 30 * 60 * 1000;

/** Public filter object emitted by `publicAskFilters` and accepted back from the client. */
export type AskCarriedFilters = {
  make?: string;
  model?: string;
  trim?: string;
  year?: number;
  minYear?: number;
  maxYear?: number;
  minPrice?: number;
  maxPrice?: number;
  maxMiles?: number;
  condition?: 'new' | 'used' | 'certified';
  bodyType?: string;
  exteriorColor?: string;
  drivetrain?: string;
  powertrainType?: string;
  fuelType?: string;
  seatingCapacity?: number;
  /** 1 when seatingCapacity is a minimum. */
  seatingAtLeast?: number;
  /** 1 when the shopper asked for a third row. */
  thirdRow?: number;
  radiusMiles?: number;
  location?: string;
};

const PARSED_FIELDS = [
  'make', 'model', 'trim', 'year', 'minYear', 'maxYear', 'minPrice', 'maxPrice',
  'maxMiles', 'condition', 'bodyType', 'exteriorColor', 'interiorColor',
  'drivetrain', 'fuelType', 'powertrainType', 'seatingCapacity', 'seatingAtLeast', 'thirdRow',
  'radiusMiles', 'locationText',
] as const satisfies readonly (keyof ParsedFilters)[];

/** Shopper text that means the next parse stands alone. */
const ASK_RESET = /\b(?:start over|start again|start fresh|new search|forget (?:that|it)|scratch that|clear (?:my |the )?filters?|from scratch|reset)\b/i;

/**
 * A reset clause at the start of the message, then the search itself.
 * Longer phrases come first so "start from scratch" is not cut at "from scratch".
 */
const LEADING_RESET = /^(?:please\s+)?(?:start\s+from\s+scratch|start\s+over|start\s+again|start\s+fresh|new\s+search|forget\s+(?:that|it)|scratch\s+that|clear\s+(?:my\s+|the\s+)?filters?|from\s+scratch|reset)\b[\s,.:;\-–—]*(.+)$/i;

/** Opens a different search. The remainder has to name a vehicle or body. */
const ASK_PIVOT = /^(?:(?:actually|instead)\s+show\s+me|switch\s+to|never\s+mind\s*,?\s*show\s+me)\b[\s,.:;\-–—]*(.*)$/i;

export function messageResetsAskFilters(message: string): boolean {
  if (ASK_RESET.test(message)) return true;
  const pivot = ASK_PIVOT.exec(message.trim());
  if (!pivot) return false;
  const remainder = (pivot[1] ?? '').trim();
  if (!remainder) return false;
  return askTextNamesVehicle(remainder);
}

/**
 * Parse the search that follows a leading reset clause.
 * "Start over" alone is unchanged. The original text still resets the turn.
 */
export function messageForAskParse(message: string): string {
  const trimmed = message.trim();
  const match = LEADING_RESET.exec(trimmed);
  const remainder = match?.[1]?.trim();
  if (!remainder) return trimmed;
  return remainder;
}

export function mergeAskTurn(input: {
  message: string;
  current: ParseOpenAIResult;
  prior?: AskCarriedFilters;
  /** True when the request sent a ZIP or both lat and lng. */
  requestHasLocation: boolean;
}): ParseOpenAIResult {
  if (messageResetsAskFilters(input.message) || !hasCarriedFilters(input.prior)) {
    return input.current;
  }

  const priorFilters = parsedFromCarried(input.prior);
  const result: ParsedFilters = { ...priorFilters };
  const nextMake = explicitValue(input.current, 'make');
  const nextModel = explicitValue(input.current, 'model');
  const additive = askMessageAddsVehicle(input.message);
  const makeUnion = addedName(additive, priorFilters.make, nextMake);
  const modelUnion = addedName(additive, priorFilters.model, nextModel);
  const nextBody = explicitValue(input.current, 'bodyType');
  const nextPower = explicitValue(input.current, 'powertrainType');
  const nextFuel = explicitValue(input.current, 'fuelType');
  const nextPlace = explicitValue(input.current, 'locationText');

  if (typeof nextMake === 'string' && priorFilters.make && !sameFilterValue(nextMake, priorFilters.make)) {
    if (typeof nextModel !== 'string') delete result.model;
    if (!explicitValue(input.current, 'trim')) delete result.trim;
  }
  if (typeof nextModel === 'string' && !sameFilterValue(nextModel, priorFilters.model)) {
    if (!explicitValue(input.current, 'trim')) delete result.trim;
    if (typeof nextMake !== 'string' && result.make) delete result.make;
  }
  if (typeof nextBody === 'string' && priorFilters.bodyType && !sameFilterValue(nextBody, priorFilters.bodyType)) {
    if (typeof nextModel !== 'string') {
      delete result.model;
      delete result.trim;
    }
  }
  const powerChanged = typeof nextPower === 'string' && !sameFilterValue(nextPower, priorFilters.powertrainType);
  const fuelChanged = typeof nextFuel === 'string' && !sameFilterValue(nextFuel, priorFilters.fuelType);
  if (powerChanged || fuelChanged) {
    if (typeof nextPower !== 'string') delete result.powertrainType;
    if (typeof nextFuel !== 'string') delete result.fuelType;
  }
  if (explicitValue(input.current, 'year') != null) {
    delete result.minYear;
    delete result.maxYear;
  }
  if (explicitValue(input.current, 'minYear') != null || explicitValue(input.current, 'maxYear') != null) {
    delete result.year;
  }
  if (input.requestHasLocation && typeof nextPlace !== 'string') {
    delete result.locationText;
  }

  for (const field of PARSED_FIELDS) {
    const value = field === 'make' && makeUnion
      ? makeUnion
      : field === 'model' && modelUnion
        ? modelUnion
        : explicitValue(input.current, field);
    if (value == null || value === '') continue;
    result[field] = value as never;
  }

  if (explicitValue(input.current, 'thirdRow') === true) {
    delete result.seatingCapacity;
    delete result.seatingAtLeast;
  } else if (explicitValue(input.current, 'seatingCapacity') != null) {
    delete result.thirdRow;
    if (explicitValue(input.current, 'seatingAtLeast') !== true) delete result.seatingAtLeast;
  }
  if (messageClearsExteriorColor(input.message)) delete result.exteriorColor;

  const explicitFields: string[] = [];
  for (const field of PARSED_FIELDS) {
    const value = result[field];
    if (value == null || value === '') continue;
    explicitFields.push(field);
  }
  return {
    filters: result,
    explicitFields,
    confidence: input.current.confidence,
  };
}

function hasCarriedFilters(prior: AskCarriedFilters | undefined): prior is AskCarriedFilters {
  if (!prior) return false;
  return Object.values(prior).some((value) => value != null && value !== '');
}

function parsedFromCarried(prior: AskCarriedFilters): ParsedFilters {
  const filters: ParsedFilters = {};
  if (prior.make) filters.make = prior.make;
  if (prior.model) filters.model = prior.model;
  if (prior.trim) filters.trim = prior.trim;
  if (prior.year != null) filters.year = prior.year;
  if (prior.minYear != null) filters.minYear = prior.minYear;
  if (prior.maxYear != null) filters.maxYear = prior.maxYear;
  if (prior.minPrice != null) filters.minPrice = prior.minPrice;
  if (prior.maxPrice != null) filters.maxPrice = prior.maxPrice;
  if (prior.maxMiles != null) filters.maxMiles = prior.maxMiles;
  if (prior.condition) filters.condition = prior.condition;
  if (prior.bodyType) filters.bodyType = prior.bodyType;
  if (prior.exteriorColor) filters.exteriorColor = prior.exteriorColor;
  if (prior.drivetrain) filters.drivetrain = prior.drivetrain;
  if (prior.powertrainType) filters.powertrainType = prior.powertrainType;
  if (prior.fuelType) filters.fuelType = prior.fuelType;
  if (prior.seatingCapacity != null) filters.seatingCapacity = prior.seatingCapacity;
  if (prior.thirdRow === 1) filters.thirdRow = true;
  else if (prior.seatingAtLeast === 1 && prior.seatingCapacity != null) filters.seatingAtLeast = true;
  if (prior.radiusMiles != null) filters.radiusMiles = prior.radiusMiles;
  if (prior.location) filters.locationText = prior.location;
  return filters;
}

/**
 * A follow-up that adds one name keeps the names already in the search.
 * A message that names the whole set, or that switches makes, replaces it.
 */
function addedName(additive: boolean, prior: string | undefined, next: string | number | undefined): string | undefined {
  if (!additive || typeof next !== 'string' || !prior) return undefined;
  const nextParts = splitSearchValues(next);
  if (nextParts.length !== 1) return undefined;
  const priorParts = splitSearchValues(prior);
  if (priorParts.some((part) => part.toLowerCase() === nextParts[0].toLowerCase())) return prior;
  return joinSearchValues([...priorParts, ...nextParts]);
}

function explicitValue<K extends keyof ParsedFilters>(
  current: ParseOpenAIResult,
  field: K,
): ParsedFilters[K] | undefined {
  if (!current.explicitFields.includes(field)) return undefined;
  const value = current.filters[field];
  if (value == null || value === '') return undefined;
  return value;
}

function sameFilterValue(left: string | number | undefined, right: string | number | undefined): boolean {
  if (typeof left === 'string' || typeof right === 'string') {
    const a = typeof left === 'string' ? left.trim().toLowerCase() : '';
    const b = typeof right === 'string' ? right.trim().toLowerCase() : '';
    return a.length > 0 && a === b;
  }
  return left != null && left === right;
}

type CacheEntry = {
  filters: AskCarriedFilters;
  recommendations: AskRecommendation[];
  storedAt: number;
};

export type AskFilterCache = {
  read(userId: string, conversationId: string, nowMs: number): AskCarriedFilters | undefined;
  recommendations(userId: string, conversationId: string, nowMs: number): AskRecommendation[];
  write(
    userId: string,
    conversationId: string,
    filters: Record<string, string | number>,
    nowMs: number,
    recommendations?: AskRecommendation[],
  ): void;
  reset(): void;
  size(): number;
  keys(): string[];
};

/**
 * In-instance cache. Defaults are 2,000 entries and 30 minutes.
 * Access moves an entry to the back. At the cap, the least recently used entry is dropped.
 * TTL is measured from the write, not from the last read.
 */
export function createAskFilterCache(options?: { max?: number; ttlMs?: number }): AskFilterCache {
  const max = options?.max ?? ASK_FILTER_CACHE_MAX;
  const ttlMs = options?.ttlMs ?? ASK_FILTER_CACHE_TTL_MS;
  const cache = new Map<string, CacheEntry>();

  const evictExpired = (nowMs: number) => {
    for (const key of [...cache.keys()]) {
      const entry = cache.get(key);
      if (entry && nowMs - entry.storedAt >= ttlMs) cache.delete(key);
    }
  };

  return {
    read(userId, conversationId, nowMs) {
      const key = askFilterCacheKey(userId, conversationId);
      const entry = cache.get(key);
      if (!entry) return undefined;
      if (nowMs - entry.storedAt >= ttlMs) {
        cache.delete(key);
        return undefined;
      }
      cache.delete(key);
      cache.set(key, entry);
      return { ...entry.filters };
    },
    recommendations(userId, conversationId, nowMs) {
      const key = askFilterCacheKey(userId, conversationId);
      const entry = cache.get(key);
      if (!entry) return [];
      if (nowMs - entry.storedAt >= ttlMs) {
        cache.delete(key);
        return [];
      }
      cache.delete(key);
      cache.set(key, entry);
      return entry.recommendations.map((car) => ({ ...car }));
    },
    write(userId, conversationId, filters, nowMs, recommendations) {
      const key = askFilterCacheKey(userId, conversationId);
      const existing = cache.get(key);
      const previous = existing && nowMs - existing.storedAt < ttlMs ? existing.recommendations : [];
      evictExpired(nowMs);
      if (cache.has(key)) cache.delete(key);
      while (cache.size >= max) {
        const oldest = cache.keys().next().value;
        if (oldest == null) break;
        cache.delete(oldest);
      }
      const kept = recommendations ?? previous;
      cache.set(key, {
        filters: carriedFromPublic(filters),
        recommendations: kept.map((car) => ({ ...car })),
        storedAt: nowMs,
      });
    },
    reset() {
      cache.clear();
    },
    size() {
      return cache.size;
    },
    keys() {
      return [...cache.keys()];
    },
  };
}

const sharedAskFilterCache = createAskFilterCache();

export function askFilterCacheKey(userId: string, conversationId: string): string {
  return createHash('sha256').update(`${userId}:${conversationId}`).digest('hex');
}

export function readAskFilterCache(
  userId: string,
  conversationId: string,
  nowMs: number,
): AskCarriedFilters | undefined {
  return sharedAskFilterCache.read(userId, conversationId, nowMs);
}

export function readAskRecommendations(
  userId: string,
  conversationId: string,
  nowMs: number,
): AskRecommendation[] {
  return sharedAskFilterCache.recommendations(userId, conversationId, nowMs);
}

export function writeAskFilterCache(
  userId: string,
  conversationId: string,
  filters: Record<string, string | number>,
  nowMs: number,
  recommendations?: AskRecommendation[],
): void {
  sharedAskFilterCache.write(userId, conversationId, filters, nowMs, recommendations);
}

export function resetAskFilterCacheForTests(): void {
  sharedAskFilterCache.reset();
}

export function askFilterCacheSizeForTests(): number {
  return sharedAskFilterCache.size();
}

export function askFilterCacheKeysForTests(): string[] {
  return sharedAskFilterCache.keys();
}

function carriedFromPublic(filters: Record<string, string | number>): AskCarriedFilters {
  const carried: AskCarriedFilters = {};
  const number = (key: 'year' | 'minYear' | 'maxYear' | 'minPrice' | 'maxPrice' | 'maxMiles' | 'seatingCapacity') => {
    const value = filters[key];
    if (typeof value === 'number' && Number.isFinite(value)) carried[key] = value;
  };
  number('year');
  number('minYear');
  number('maxYear');
  number('minPrice');
  number('maxPrice');
  number('maxMiles');
  number('seatingCapacity');
  const text = (key: 'make' | 'model' | 'trim' | 'bodyType' | 'exteriorColor' | 'drivetrain' | 'powertrainType' | 'fuelType' | 'location') => {
    const value = filters[key];
    if (typeof value === 'string' && value.trim()) carried[key] = value.trim();
  };
  text('make');
  text('model');
  text('trim');
  text('bodyType');
  text('exteriorColor');
  text('drivetrain');
  text('powertrainType');
  text('fuelType');
  text('location');
  const radius = filters.radiusMiles;
  if (typeof radius === 'number' && Number.isInteger(radius) && radius >= 1 && radius <= 100) {
    carried.radiusMiles = radius;
  }
  if (filters.thirdRow === 1) carried.thirdRow = 1;
  else if (filters.seatingAtLeast === 1 && typeof filters.seatingCapacity === 'number') carried.seatingAtLeast = 1;
  if (filters.condition === 'new' || filters.condition === 'used' || filters.condition === 'certified') {
    carried.condition = filters.condition;
  }
  return carried;
}
