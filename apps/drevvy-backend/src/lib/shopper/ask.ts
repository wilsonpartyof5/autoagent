/**
 * POST /api/consumer/ask
 *
 * Shopper JWT only. requireConsumerAuth checks the bearer token with
 * Supabase auth.getUser. The shared inventory key is rejected there.
 * A user_dealerships row is a dealer account, the same membership check as
 * delete_consumer_account, and this route answers 403 dealer_account.
 *
 * conversationId is `<uuid>.<hmac>`. The hmac is HMAC-SHA256 of
 * `${userId}.${uuid}`. The key is HKDF-SHA256 of SUPABASE_JWT_SECRET, or
 * CRON_SECRET when that is unset, with info
 * `drevvy-consumer-ask-conversation-v1`. Those are the same server-only
 * secrets that already sign demo desk sessions. Nothing is written to the
 * database. A missing or malformed id is replaced with a new one. A
 * well-formed id signed for a different shopper is 403 conversation_forbidden.
 *
 * previousFilters, when present, is the prior response's filters object.
 * Every field is checked with the same allowlists as a live parse. When the
 * field is omitted and the shopper presents a verified conversationId, an
 * in-memory cache of the last public filters for that thread is used instead.
 * The cache key is a sha256 of the user id and conversation id. Nothing is
 * written to the database.
 *
 * After auth, the checks run in this order: Content-Length, then the Ask
 * limiter (a per-user minute burst and a global cost breaker; no per-user
 * or per-IP hourly or daily caps), then dealer membership is resolved
 * before a search. The membership lookup overlaps reading the JSON body.
 * parseAskQuery runs only after that lookup resolves to a shopper, so a
 * 403 dealer account or a 503 membership failure never starts a paid parse.
 *
 * Ask does not spend shopper keys or call the market intel routes.
 */

import { createHash, createHmac, hkdfSync, randomUUID, timingSafeEqual } from 'node:crypto';

import { NextResponse } from 'next/server';

import { ConsumerAuthError, requireConsumerAuth } from '@/lib/consumer/auth';
import { marketCheckFilterArgs, searchActiveCarsMcp, type LiveSearchFilters, type LiveVehicle } from '@/lib/marketcheck/mcp-adapter';
import { payloadContainsSecret } from '@/lib/marketcheck/secrets';
import { assertPublicListing, publicListingFromSearchVehicle, type PublicListing } from '@/lib/public-discover/allowlist';
import { discoverClientIp } from '@/lib/public-discover/client-ip';
import { DISCOVER_DAY_MS, DISCOVER_MINUTE_MS, DISCOVER_SEARCH_MAX_PAGE_SIZE } from '@/lib/public-discover/constants';
import type { RateLimitStore } from '@/lib/public-discover/rate-limit';
import { searchResolvedInventory, type InventorySearchFailure } from '@/lib/query/inventory-search';
import {
  askMessageAddsVehicle,
  askTextNamesMakeOrModel,
  askTextNamesVehicle,
  deterministicParse,
  messageStatesPrice,
  parseAskQuery,
  stripAskUnitAmounts,
} from '@/lib/query/deterministic-parse';
import { priceInsideBudget } from '@/lib/query/listing-filter';
import { canonicalBodyType, geocodeLocation, toMapboxPlace, type LocationData, type ParseOpenAIResult } from '@/lib/query/parse-inventory-query';
import { joinSearchValues, modelsNamedInText, namedVehicleFromMessage, soleCatalogModel, spokenSearchList } from '@/lib/query/vehicle-lexicon';
import { completeShopperText, logParserFallback } from '@/lib/query/shopper-openai';
import type { CanonicalFilters } from '@/lib/query/resolve-canonical-filters';
import { createAdminClient } from '@/lib/supabase/admin';

import { ASK_FILTER_TEXT, isAskFuel, isAskPowertrain } from './ask-filter-bounds';
import { appliedFilterChips, clientDiscoverFilters, discoverSafeFilters, filtersForAskSearch } from './ask-market-filters';
import { callAskModel, type AskModelContext, type AskModelResult } from './ask-model';
import {
  mergeAskTurn,
  messageForAskParse,
  messageResetsAskFilters,
  readAskFilterCache,
  readAskRecommendations,
  writeAskFilterCache,
  type AskCarriedFilters,
} from './ask-context';
import {
  applyArchetypeFilters,
  archetypeForMessage,
  discoveryReply,
  recommendationReference,
  type AskArchetype,
  type AskRecommendation,
} from './ask-recommendations';
import { DurableRateLimitUnavailable, takeDurableLimits, type DurableWindow } from './durable-rate-limit';
import { redactShopperDealerIdentity } from './redact-dealer';

export const ASK_MESSAGE_MAX = 500;
export const ASK_BODY_MAX_BYTES = 8192;
export const ASK_UPSTREAM_TIMEOUT_MS = 8_000;
export const ASK_LOCATION_MAX = 80;

/** Per-shopper burst. Stops a client loop from calling OpenAI and MarketCheck. */
export const ASK_USER_PER_MINUTE = 30;
/** Global cost breaker, same shape as Discover's disc:*:g:m / disc:*:g:d. */
export const ASK_GLOBAL_PER_MINUTE = 300;
export const ASK_GLOBAL_PER_DAY = 20_000;

const MINUTE_COPY = 'Slow down a little. Try again in a minute.';
const DAY_COPY = 'Slow down a little. Try again tomorrow.';
const UNAVAILABLE = 'Ask is unavailable right now. Try again in a minute.';
const DEALER_COPY = 'Dealer accounts can\'t use Ask.';
const SIGN_IN = 'Sign in is required.';

const ASK_KEYS = new Set(['message', 'conversationId', 'lat', 'lng', 'zip', 'previousFilters']);

export const ASK_ERROR_CODES = [
  'invalid_request',
  'unauthorized',
  'dealer_account',
  'conversation_forbidden',
  'rate_limited',
  'ask_unavailable',
] as const;

export type AskErrorCode = (typeof ASK_ERROR_CODES)[number];

export class AskError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: AskErrorCode,
    readonly retryAfter?: number,
  ) {
    super(message);
    this.name = 'AskError';
  }
}

export type AskRequest = {
  message: string;
  /** Presented thread id. Verified, then echoed or replaced. Not stored. */
  conversationId?: string;
  lat?: number;
  lng?: number;
  zip?: string;
  /**
   * Prior response filters. When this key is present it wins over the
   * in-memory conversation cache, including when every field is dropped.
   */
  previousFilters?: Record<string, unknown>;
};

const SIGNED_CONVERSATION = /^([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.([0-9a-f]{64})$/i;

/** Domain-separates the conversation mac from other uses of the same secret. */
export const ASK_CONVERSATION_INFO = 'drevvy-consumer-ask-conversation-v1';

/**
 * Same secret demo desk sessions already use.
 * SUPABASE_JWT_SECRET, then CRON_SECRET. No new env var.
 * The HMAC key is derived; the raw secret is not the key.
 */
export function askConversationSecret(env: NodeJS.ProcessEnv = process.env): string | null {
  const value = env.SUPABASE_JWT_SECRET || env.CRON_SECRET || '';
  return value.length >= 16 ? value : null;
}

function conversationKey(secret: string): Buffer {
  return Buffer.from(hkdfSync('sha256', secret, '', ASK_CONVERSATION_INFO, 32));
}

function conversationMac(userId: string, id: string, secret: string): string {
  return createHmac('sha256', conversationKey(secret)).update(`${userId}.${id}`).digest('hex');
}

export function issueAskConversationId(userId: string, secret: string, uuid: () => string = randomUUID): string {
  const id = uuid().toLowerCase();
  return `${id}.${conversationMac(userId, id, secret)}`;
}

export function resolveAskConversation(input: {
  userId: string;
  presented?: string;
  secret: string | null;
  uuid?: () => string;
}): { ok: true; conversationId: string } | { ok: false; reason: 'mismatch' | 'unconfigured' } {
  if (!input.secret) return { ok: false, reason: 'unconfigured' };
  const presented = input.presented?.trim() ?? '';
  if (!presented) {
    return { ok: true, conversationId: issueAskConversationId(input.userId, input.secret, input.uuid) };
  }
  const match = presented.match(SIGNED_CONVERSATION);
  if (!match) {
    return { ok: true, conversationId: issueAskConversationId(input.userId, input.secret, input.uuid) };
  }
  const id = match[1].toLowerCase();
  const given = Buffer.from(match[2], 'hex');
  const expected = conversationMac(input.userId, id, input.secret);
  const right = Buffer.from(expected, 'hex');
  if (given.length !== right.length || !timingSafeEqual(given, right)) {
    return { ok: false, reason: 'mismatch' };
  }
  return { ok: true, conversationId: `${id}.${expected}` };
}

/** The presented id verified for this shopper. A missing or replaced id does not. */
function verifiedPresentedConversation(presented: string | undefined, resolved: string): string | null {
  const trimmed = presented?.trim() ?? '';
  const match = trimmed.match(SIGNED_CONVERSATION);
  if (!match) return null;
  if (!resolved.toLowerCase().startsWith(`${match[1].toLowerCase()}.`)) return null;
  return resolved;
}

export type AskProvider = 'gateway' | 'openai' | 'parser';

export type AskLogRecord = {
  event: 'consumer_ask';
  user: string;
  status: number;
  latencyMs: number;
  provider: AskProvider;
  /** search_active_cars when this Ask called MarketCheck. none when it answered without a search. */
  marketcheck: 'search_active_cars' | 'none';
  listings: number;
};

export function askLogId(userId?: string | null): string {
  return userId
    ? createHash('sha256').update(userId).digest('hex').slice(0, 12)
    : 'anonymous';
}

export function askLogRecord(input: {
  userId?: string | null;
  status: number;
  latencyMs: number;
  provider?: AskProvider;
  marketcheck?: 'search_active_cars' | 'none';
  listings?: number;
}): AskLogRecord {
  return {
    event: 'consumer_ask',
    user: askLogId(input.userId),
    status: input.status,
    latencyMs: Math.max(0, Math.round(input.latencyMs)),
    provider: input.provider ?? 'parser',
    marketcheck: input.marketcheck ?? 'none',
    listings: Math.max(0, Math.round(input.listings ?? 0)),
  };
}

export function askErrorBody(code: AskErrorCode, message: string) {
  return { success: false as const, error: { code, message } };
}

export function askErrorResponse(error: AskError): NextResponse {
  const headers: Record<string, string> = {};
  if (error.status === 429 && error.retryAfter != null) {
    headers['Retry-After'] = String(error.retryAfter);
  }
  return NextResponse.json(askErrorBody(error.code, error.message), {
    status: error.status,
    headers,
  });
}

/**
 * Signed-in Ask is not counted in ask:u:*:h, ask:u:*:d, or ask:ip:*:h.
 * The per-user minute burst runs first. A shopper already over that burst
 * does not increment the global buckets. Those global windows are the
 * MarketCheck and OpenAI cost breaker. Production and Vercel preview fail
 * closed when the durable counter is down, the same as other shopper routes.
 * Bucket names are 8 to 180 characters, the same range as
 * touch_public_discover_rate_limit. `ask:global:m` matches `mc:photo:global:d`.
 */
export function askLimitWindows(
  userId: string,
  _ip: string,
  _env?: NodeJS.ProcessEnv,
): DurableWindow[] {
  const user = createHash('sha256').update(userId).digest('hex');
  return [
    { bucket: `ask:u:${user}:m`, windowMs: DISCOVER_MINUTE_MS, limit: ASK_USER_PER_MINUTE },
    { bucket: 'ask:global:m', windowMs: DISCOVER_MINUTE_MS, limit: ASK_GLOBAL_PER_MINUTE },
    { bucket: 'ask:global:d', windowMs: DISCOVER_DAY_MS, limit: ASK_GLOBAL_PER_DAY },
  ];
}

export async function enforceAskLimit(input: {
  userId: string;
  ip: string;
  nowMs?: number;
  store?: RateLimitStore;
  env?: NodeJS.ProcessEnv;
}): Promise<void> {
  const windows = askLimitWindows(input.userId, input.ip, input.env);
  for (const window of windows) {
    if (window.bucket.length < 8 || window.bucket.length > 180) {
      throw new AskError(UNAVAILABLE, 503, 'ask_unavailable');
    }
  }
  const nowMs = input.nowMs ?? Date.now();
  let blocked: DurableWindow | null;
  try {
    blocked = await takeDurableLimits({
      windows,
      nowMs,
      store: input.store,
      env: input.env,
    });
  } catch (error) {
    if (error instanceof DurableRateLimitUnavailable) {
      throw new AskError(UNAVAILABLE, 503, 'ask_unavailable');
    }
    throw error;
  }
  if (!blocked) return;
  const copy = blocked.windowMs >= DISCOVER_DAY_MS ? DAY_COPY : MINUTE_COPY;
  const windowStartMs = nowMs - (nowMs % blocked.windowMs);
  const retryAfter = Math.max(1, Math.ceil((windowStartMs + blocked.windowMs - nowMs) / 1000));
  throw new AskError(copy, 429, 'rate_limited', retryAfter);
}

/**
 * True when this Supabase user has a rooftop membership.
 * Same predicate as delete_consumer_account's dealer_account guard.
 */
export async function shopperHasDealerMembership(
  userId: string,
  lookup: (userId: string) => Promise<boolean> = defaultDealerLookup,
): Promise<boolean> {
  return lookup(userId);
}

async function defaultDealerLookup(userId: string): Promise<boolean> {
  try {
    const admin = createAdminClient();
    const { data, error } = await admin
      .from('user_dealerships')
      .select('user_id')
      .eq('user_id', userId)
      .limit(1);
    if (error) throw error;
    return Array.isArray(data) && data.length > 0;
  } catch {
    throw new AskError(UNAVAILABLE, 503, 'ask_unavailable');
  }
}

export function readAskRequest(body: unknown): AskRequest {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new AskError('Send a message.', 400, 'invalid_request');
  }
  const record = body as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!ASK_KEYS.has(key)) {
      throw new AskError(
        'Send a message, and optionally a conversation id, location, ZIP, or previous filters.',
        400,
        'invalid_request',
      );
    }
  }
  if (typeof record.message !== 'string' || !record.message.trim()) {
    throw new AskError('Send a message.', 400, 'invalid_request');
  }
  const message = record.message.trim();
  if (message.length > ASK_MESSAGE_MAX) {
    throw new AskError('Keep the message under 500 characters.', 400, 'invalid_request');
  }

  let conversationId: string | undefined;
  if (record.conversationId == null || record.conversationId === '') {
    conversationId = undefined;
  } else if (typeof record.conversationId !== 'string') {
    throw new AskError('Send a conversation id as text, or leave it out.', 400, 'invalid_request');
  } else {
    conversationId = record.conversationId.trim() || undefined;
  }

  const lat = optionalCoord(record.lat, -90, 90, 'lat');
  const lng = optionalCoord(record.lng, -180, 180, 'lng');
  if ((lat == null) !== (lng == null)) {
    throw new AskError('Send a latitude and longitude together.', 400, 'invalid_request');
  }
  if (lat != null && lng != null && Math.abs(lat) < 0.01 && Math.abs(lng) < 0.01) {
    throw new AskError('Send a real latitude and longitude.', 400, 'invalid_request');
  }

  const request: AskRequest = { message };
  if (conversationId) request.conversationId = conversationId;
  if (lat != null && lng != null) {
    request.lat = lat;
    request.lng = lng;
  }
  if ('zip' in record && record.zip != null && record.zip !== '') {
    request.zip = parseZip(record.zip);
  }
  if ('previousFilters' in record) {
    if (!isPlainObject(record.previousFilters)) {
      throw new AskError('Send previous filters as an object, or leave them out.', 400, 'invalid_request');
    }
    request.previousFilters = record.previousFilters;
  }
  return request;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function optionalCoord(value: unknown, min: number, max: number, _name: string): number | undefined {
  if (value == null || value === '') return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new AskError('Send a real latitude and longitude.', 400, 'invalid_request');
  }
  return value;
}

function parseZip(value: unknown): string {
  if (typeof value !== 'string') {
    throw new AskError('Enter a 5-digit ZIP.', 400, 'invalid_request');
  }
  const match = value.trim().match(/^(\d{5})(?:-\d{4})?$/);
  if (!match) throw new AskError('Enter a 5-digit ZIP.', 400, 'invalid_request');
  return match[1];
}

const ASK_TEXT_FIELDS = [
  'make', 'model', 'trim', 'bodyType', 'exteriorColor', 'interiorColor',
  'drivetrain', 'fuelType', 'powertrainType', 'condition',
] as const;

/** A string that is not a vehicle name is dropped. Other fields stay. */
export function allowAskFilterFields(parsed: ParseOpenAIResult): ParseOpenAIResult {
  const filters: ParseOpenAIResult['filters'] = { ...parsed.filters };
  if (typeof filters.bodyType === 'string' && filters.bodyType.trim()) {
    filters.bodyType = canonicalBodyType(filters.bodyType);
  }
  const dropped = new Set<string>();
  for (const field of ASK_TEXT_FIELDS) {
    const value = filters[field];
    if (value == null || value === '') continue;
    if (typeof value !== 'string' || !ASK_FILTER_TEXT.test(value.trim())) {
      delete filters[field];
      dropped.add(field);
    } else {
      filters[field] = value.trim() as never;
    }
  }
  if (filters.locationText) {
    const place = toMapboxPlace(filters.locationText);
    if (!place) {
      delete filters.locationText;
      dropped.add('locationText');
    } else {
      filters.locationText = place;
    }
  }
  return {
    ...parsed,
    filters,
    explicitFields: parsed.explicitFields.filter((field) => !dropped.has(field)),
  };
}

const RESOLVER_FIELDS = [
  'make', 'model', 'trim', 'year', 'minYear', 'maxYear',
  'minPrice', 'maxPrice', 'maxMiles', 'condition', 'bodyType',
] as const;

/** Discover schema runs before the resolver. One bad field is dropped. */
function filtersBeforeResolver(parsed: ParseOpenAIResult): ParseOpenAIResult {
  const safe = discoverSafeFilters({
    make: parsed.filters.make,
    model: parsed.filters.model,
    trim: parsed.filters.trim,
    year: parsed.filters.year,
    minYear: parsed.filters.minYear,
    maxYear: parsed.filters.maxYear,
    minPrice: parsed.filters.minPrice,
    maxPrice: parsed.filters.maxPrice,
    maxMiles: parsed.filters.maxMiles,
    condition: parsed.filters.condition,
    bodyType: parsed.filters.bodyType,
  });
  const filters: ParseOpenAIResult['filters'] = { ...parsed.filters };
  const dropped = new Set<string>();
  for (const field of RESOLVER_FIELDS) {
    const next = safe[field];
    if (next == null || next === '') {
      if (filters[field] != null && filters[field] !== '') dropped.add(field);
      delete filters[field];
    } else {
      filters[field] = next as never;
    }
  }
  return {
    ...parsed,
    filters,
    explicitFields: parsed.explicitFields.filter((field) => !dropped.has(field)),
  };
}

/** Text allowlist, then Discover schema. One bad field is dropped. */
export function applyAskFilterGuards(parsed: ParseOpenAIResult): ParseOpenAIResult {
  return filtersBeforeResolver(allowAskFilterFields(parsed));
}

/** Two decimals is about 1 km. MarketCheck takes these as floats plus a radius. */
export function roundAskCoordinate(value: number): number {
  return Number(value.toFixed(2));
}

export function publicAskFilters(canonical: CanonicalFilters, location?: string): Record<string, string | number> {
  const filters: Record<string, string | number> = {};
  const entries: Array<[string, string | number | undefined]> = [
    ['make', canonical.make],
    ['model', canonical.model],
    ['minPrice', canonical.minPrice],
    ['maxPrice', canonical.maxPrice],
    // Exact year is min and max together. A lone `year` is dropped by the
    // shipped shop app, so See-all used to search every year.
    ['minYear', canonical.year ?? canonical.minYear],
    ['maxYear', canonical.year ?? canonical.maxYear],
    ['maxMiles', canonical.maxMiles],
    ['condition', canonical.condition],
    ['bodyType', canonical.bodyType],
    ['exteriorColor', canonical.exteriorColor],
    ['powertrainType', canonical.powertrainType],
    ['fuelType', canonical.fuelType],
    ['trim', canonical.trim],
    ['seatingCapacity', canonical.thirdRow ? undefined : canonical.seatingCapacity],
    ['seatingAtLeast', !canonical.thirdRow && canonical.seatingAtLeast && canonical.seatingCapacity != null ? 1 : undefined],
    ['drivetrain', canonical.drivetrain],
    ['radiusMiles', canonical.radiusMiles],
    ['thirdRow', canonical.thirdRow ? 1 : undefined],
  ];
  for (const [key, value] of entries) {
    if (typeof value === 'number' && Number.isFinite(value)) filters[key] = value;
    if (typeof value === 'string' && value.trim()) filters[key] = value.trim();
  }
  const place = toMapboxPlace(location ?? '');
  if (place) filters.location = place.slice(0, ASK_LOCATION_MAX);
  return clientDiscoverFilters(filters);
}

/**
 * Keep only canonical public filter keys, and only values that would survive
 * a live Ask parse. Unknown keys and malformed values are dropped.
 */
export function sanitizeCarriedAskFilters(input: object): AskCarriedFilters {
  if (Array.isArray(input)) return {};
  const discoverInput: LiveSearchFilters = {};
  const make = carriedFilterText(ownValue(input, 'make'));
  if (make) discoverInput.make = make;
  const model = carriedFilterText(ownValue(input, 'model'));
  if (model) discoverInput.model = model;
  const trim = carriedFilterText(ownValue(input, 'trim'));
  if (trim) discoverInput.trim = trim;
  const year = carriedFiniteNumber(ownValue(input, 'year'));
  if (year != null) discoverInput.year = year;
  const minYear = carriedFiniteNumber(ownValue(input, 'minYear'));
  if (minYear != null) discoverInput.minYear = minYear;
  const maxYear = carriedFiniteNumber(ownValue(input, 'maxYear'));
  if (maxYear != null) discoverInput.maxYear = maxYear;
  const minPrice = carriedFiniteNumber(ownValue(input, 'minPrice'));
  if (minPrice != null) discoverInput.minPrice = minPrice;
  const maxPrice = carriedFiniteNumber(ownValue(input, 'maxPrice'));
  if (maxPrice != null) discoverInput.maxPrice = maxPrice;
  const maxMiles = carriedFiniteNumber(ownValue(input, 'maxMiles'));
  if (maxMiles != null) discoverInput.maxMiles = maxMiles;
  const condition = carriedFilterText(ownValue(input, 'condition'));
  if (condition === 'new' || condition === 'used' || condition === 'certified') {
    discoverInput.condition = condition;
  }
  const bodyType = carriedFilterText(ownValue(input, 'bodyType'));
  if (bodyType) discoverInput.bodyType = bodyType;

  const safe = discoverSafeFilters(discoverInput);
  const filters: AskCarriedFilters = {};
  if (safe.make) filters.make = safe.make;
  if (safe.model) filters.model = safe.model;
  if (safe.trim) filters.trim = safe.trim;
  if (safe.year != null) filters.year = safe.year;
  if (safe.minYear != null) filters.minYear = safe.minYear;
  if (safe.maxYear != null) filters.maxYear = safe.maxYear;
  if (safe.minPrice != null) filters.minPrice = safe.minPrice;
  if (safe.maxPrice != null) filters.maxPrice = safe.maxPrice;
  if (safe.maxMiles != null) filters.maxMiles = safe.maxMiles;
  if (safe.condition) filters.condition = safe.condition;
  if (safe.bodyType) filters.bodyType = safe.bodyType;

  const color = carriedFilterText(ownValue(input, 'exteriorColor'));
  if (color) filters.exteriorColor = color;
  const powertrain = carriedFilterText(ownValue(input, 'powertrainType'));
  if (powertrain && isAskPowertrain(powertrain)) filters.powertrainType = powertrain;
  const fuel = carriedFilterText(ownValue(input, 'fuelType'));
  if (fuel && isAskFuel(fuel)) filters.fuelType = fuel;
  const drive = carriedFilterText(ownValue(input, 'drivetrain'));
  if (drive === 'AWD' || drive === '4WD' || drive === 'FWD' || drive === 'RWD') filters.drivetrain = drive;
  const radius = carriedFiniteNumber(ownValue(input, 'radiusMiles'));
  if (radius != null && Number.isInteger(radius) && radius >= 1 && radius <= 100) filters.radiusMiles = radius;
  if (ownValue(input, 'thirdRow') === 1 || ownValue(input, 'thirdRow') === true) filters.thirdRow = 1;
  const seats = carriedFiniteNumber(ownValue(input, 'seatingCapacity'));
  if (seats != null && Number.isInteger(seats) && seats >= 1 && seats <= 15) {
    filters.seatingCapacity = seats;
  }
  if (
    filters.thirdRow !== 1
    && filters.seatingCapacity != null
    && (ownValue(input, 'seatingAtLeast') === 1 || ownValue(input, 'seatingAtLeast') === true)
  ) {
    filters.seatingAtLeast = 1;
  }
  const location = ownValue(input, 'location');
  if (typeof location === 'string') {
    const place = toMapboxPlace(location);
    if (place) filters.location = place.slice(0, ASK_LOCATION_MAX);
  }
  return filters;
}

function ownValue(input: object, key: string): unknown {
  if (!Object.prototype.hasOwnProperty.call(input, key)) return undefined;
  return (input as Record<string, unknown>)[key];
}

function carriedFilterText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!ASK_FILTER_TEXT.test(trimmed)) return undefined;
  return trimmed;
}

function carriedFiniteNumber(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return value;
}

function pluralWord(value: string): string {
  if (/s$/i.test(value)) return value;
  if (/\d$/.test(value)) return `${value}s`;
  return `${value}s`;
}

function money(value: number): string {
  return `$${value.toLocaleString('en-US')}`;
}

const UNVERIFIED_NOTE: Record<string, string> = {
  exteriorColor: 'Exterior color isn\'t on these listings, so I\'m not calling them a color match.',
  drivetrain: 'Drivetrain isn\'t on these listings, so I\'m not calling them a drivetrain match.',
  powertrainType: 'Fuel type isn\'t on these listings, so I\'m not calling them a fuel match.',
  fuelType: 'Fuel type isn\'t on these listings, so I\'m not calling them a fuel match.',
  seatingCapacity: 'Seat count isn\'t on these listings, so I\'m not calling them a seating match.',
  thirdRow: 'Seat count isn\'t on these listings, so I\'m not calling them third-row matches.',
  trim: 'Trim isn\'t on these listings, so I\'m not calling them a trim match.',
  maxMiles: 'Mileage isn\'t on these listings, so I\'m not calling them a mileage match.',
};

function describeAskSearch(
  filters: Record<string, string | number>,
  location?: string,
  unverified: ReadonlySet<string> = new Set(),
): string | null {
  const skip = (key: string) => unverified.has(key);
  const parts: string[] = [];
  if (typeof filters.condition === 'string') parts.push(filters.condition);
  if (!skip('year') && typeof filters.year === 'number') parts.push(String(filters.year));
  else if (
    !skip('minYear') && !skip('maxYear')
    && typeof filters.minYear === 'number' && typeof filters.maxYear === 'number'
    && filters.minYear === filters.maxYear
  ) {
    parts.push(String(filters.minYear));
  } else if (!skip('minYear') && !skip('maxYear') && typeof filters.minYear === 'number' && typeof filters.maxYear === 'number') {
    parts.push(`${filters.minYear}-${filters.maxYear}`);
  } else if (!skip('minYear') && typeof filters.minYear === 'number') parts.push(`${filters.minYear} or newer`);
  else if (!skip('maxYear') && typeof filters.maxYear === 'number') parts.push(`${filters.maxYear} or older`);
  if (!skip('exteriorColor') && typeof filters.exteriorColor === 'string') {
    parts.push(filters.exteriorColor.toLowerCase());
  }
  if (!skip('drivetrain') && typeof filters.drivetrain === 'string') parts.push(filters.drivetrain);
  if (!skip('thirdRow') && filters.thirdRow === 1) parts.push('third row');
  else if (!skip('seatingCapacity') && typeof filters.seatingCapacity === 'number') {
    parts.push(filters.seatingAtLeast === 1 ? `${filters.seatingCapacity}+ seat` : `${filters.seatingCapacity}-seat`);
  }
  if (typeof filters.make === 'string') parts.push(spokenSearchList(filters.make));
  if (typeof filters.model === 'string') parts.push(spokenSearchList(filters.model, true));
  else if (typeof filters.make === 'string') parts[parts.length - 1] = spokenSearchList(filters.make, true);
  if (!skip('trim') && typeof filters.trim === 'string') parts.push(filters.trim);
  if (!skip('powertrainType') && filters.powertrainType === 'BEV') parts.push('electric');
  else if (!skip('powertrainType') && filters.powertrainType === 'HEV') parts.push('hybrid');
  else if (!skip('powertrainType') && filters.powertrainType === 'PHEV') parts.push('plug-in hybrid');
  if (!skip('fuelType') && filters.fuelType === 'Diesel') parts.push('diesel');
  if (typeof filters.bodyType === 'string' && typeof filters.model !== 'string') {
    parts.push(pluralWord(filters.bodyType.toLowerCase()));
  }
  if (typeof filters.radiusMiles === 'number') parts.push(`within ${filters.radiusMiles} miles`);
  const place = (location ?? (typeof filters.location === 'string' ? filters.location : ''))
    .replace(/^near\s+/i, '')
    .trim();
  if (place) parts.push(`near ${place}`);
  const vehicleKeys = Object.keys(filters).filter((key) => key !== 'location');
  if (vehicleKeys.length === 0) return null;
  // Budget and mileage caps are the shopper's bounds, not a car's price or
  // odometer. Those figures are stated only when they are on a returned listing.
  const spoken = parts.join(' ').trim();
  return spoken || 'matching cars';
}

function honestyNote(unverified: readonly string[]): string {
  const notes = [...new Set(unverified.map((key) => UNVERIFIED_NOTE[key]).filter((note): note is string => Boolean(note)))];
  return notes.join(' ');
}

function listingName(listing: PublicListing): string {
  return [listing.build.year, listing.build.make, listing.build.model, listing.build.trim]
    .filter((part) => part != null && String(part).trim() !== '')
    .join(' ');
}

function listingFact(listing: PublicListing): string {
  const price = listing.price > 0 ? ` at ${money(listing.price)}` : '';
  const miles = typeof listing.miles === 'number'
    ? ` with ${Math.round(listing.miles).toLocaleString('en-US')} miles`
    : '';
  return `${listingName(listing)}${price}${miles}`;
}

function listingExample(listings: readonly PublicListing[]): string {
  const shown = listings.slice(0, 2).map(listingFact).filter((fact) => fact.trim() !== '');
  if (shown.length === 0) return '';
  if (shown.length === 1) return `For example, a ${shown[0]}.`;
  return `For example, a ${shown[0]}, and a ${shown[1]}.`;
}

function distinctDisplayedModels(listings: readonly PublicListing[]): Array<{ make: string; model: string; year?: number; trim?: string }> {
  const seen = new Set<string>();
  const models: Array<{ make: string; model: string; year?: number; trim?: string }> = [];
  for (const listing of listings) {
    const make = listing.build.make?.trim();
    const model = listing.build.model?.trim();
    if (!make || !model) continue;
    const key = `${make.toLowerCase()}|${model.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    models.push({
      make,
      model,
      ...(Number.isFinite(listing.build.year) ? { year: listing.build.year } : {}),
      ...(listing.build.trim ? { trim: listing.build.trim } : {}),
    });
  }
  return models;
}

function sameDisplayedModel(left: string, right: string): boolean {
  const a = left.trim().toLowerCase();
  const b = right.trim().toLowerCase();
  return a === b || a.startsWith(`${b} `) || b.startsWith(`${a} `);
}

function powertrainSpeech(filters: Record<string, string | number>): string | undefined {
  if (filters.powertrainType === 'PHEV') return 'plug-in hybrid';
  if (filters.powertrainType === 'HEV' || filters.powertrainType === 'MHEV') return 'hybrid';
  if (filters.powertrainType === 'BEV') return 'electric';
  return undefined;
}

function fallbackReply(
  total: number,
  location: string | undefined,
  filters: Record<string, string | number>,
  unverified: readonly string[] = [],
  listings: readonly PublicListing[] = [],
): string {
  const place = location?.replace(/^near\s+/i, '').trim();
  const described = describeAskSearch(filters, place, new Set(unverified));
  const note = honestyNote(unverified);
  if (!described) {
    const where = place ? ` near ${place}` : '';
    return `What make or model should I look for${where}?`;
  }
  if (listings.length === 0) {
    return 'No matching cars. Try a wider budget or a nearby city.';
  }
  const cards = distinctDisplayedModels(listings);
  const filterModels = typeof filters.model === 'string'
    ? filters.model.split(',').map((part) => part.trim()).filter(Boolean)
    : [];
  const modelsMatchCards = filterModels.length > 0
    && cards.length > 0
    && filterModels.every((model) => cards.some((card) => sameDisplayedModel(model, card.model)))
    && cards.every((card) => filterModels.some((model) => sameDisplayedModel(model, card.model)));
  const cardNames = spokenSearchList(cards.map((card) => `${card.make} ${card.model}`).join(','));
  const qualifierFilters = { ...filters };
  delete qualifierFilters.make;
  delete qualifierFilters.model;
  delete qualifierFilters.trim;
  const qualifiers = describeAskSearch(qualifierFilters, place, new Set(unverified));
  const powertrain = powertrainSpeech(filters);
  const withPowertrain = (sentence: string | null): string | null => {
    if (!powertrain) return sentence;
    if (sentence && sentence.toLowerCase().includes(powertrain)) return sentence;
    return sentence ? `${powertrain} ${sentence}` : powertrain;
  };
  const lead = modelsMatchCards
    ? withPowertrain(described)
    : [withPowertrain(qualifiers), cardNames].filter(Boolean).join(qualifiers || powertrain ? ': ' : '');
  const sentence = `Found ${total.toLocaleString('en-US')} ${lead}.`;
  const example = listingExample(listings);
  const span = priceSpan(listings);
  const budget = budgetSentence(filters);
  const body = [sentence, example, span, budget].filter(Boolean).join(' ');
  return note ? `${body} ${note}` : body;
}

function priceSpan(listings: readonly PublicListing[]): string {
  const prices = listings.map((listing) => listing.price).filter((price) => price > 0);
  if (prices.length < 2) return '';
  const low = Math.min(...prices);
  const high = Math.max(...prices);
  if (low === high) return '';
  return `Prices on these run from ${money(low)} to ${money(high)}.`;
}

function statedBudget(filters: Record<string, string | number>): { minPrice?: number; maxPrice?: number } {
  const minPrice = typeof filters.minPrice === 'number' && filters.minPrice > 0 ? filters.minPrice : undefined;
  const maxPrice = typeof filters.maxPrice === 'number' && filters.maxPrice > 0 ? filters.maxPrice : undefined;
  return { minPrice, maxPrice };
}

/** The shopper's floor and ceiling. Card prices use priceSpan, not this sentence. */
function budgetPhrase(filters: Record<string, string | number>): string {
  const { minPrice, maxPrice } = statedBudget(filters);
  if (minPrice != null && maxPrice != null) return `within your ${money(minPrice)}–${money(maxPrice)} budget`;
  if (minPrice != null) return `within your budget of ${money(minPrice)} or more`;
  if (maxPrice != null) return `within your budget of up to ${money(maxPrice)}`;
  return '';
}

function budgetSentence(filters: Record<string, string | number>): string {
  const phrase = budgetPhrase(filters);
  if (!phrase) return '';
  return `${phrase.charAt(0).toUpperCase()}${phrase.slice(1)}.`;
}

const MONEY_AMOUNT = String.raw`\$\s*(\d[\d,]*(?:\.\d+)?)\s*([kK])?`;
const RADIUS_MILES = String.raw`\bwithin\s+\d[\d,]*(?:\.\d+)?\s*[kK]?\s*miles?\b`;
const ODOMETER_AMOUNT = String.raw`(\d[\d,]*(?:\.\d+)?)\s*([kK])?\s*(?:miles|mile|mi)\b`;

function scaledAmount(raw: string, suffix: string | undefined): number {
  const value = Number(raw.replace(/,/g, ''));
  if (!Number.isFinite(value)) return Number.NaN;
  return Math.round(suffix ? value * 1000 : value);
}

function amountsIn(text: string, source: string, flags: string, suffixGroup: number): number[] {
  const found: number[] = [];
  for (const match of text.matchAll(new RegExp(source, flags))) {
    found.push(scaledAmount(match[1] ?? '', match[suffixGroup]));
  }
  return found;
}

/**
 * Dollar amounts and odometer readings must be on the returned listings.
 * A count may be the returned length, or MarketCheck numFound when the
 * listing filter trusted that total. Search radius ("within N miles") is
 * not an odometer reading.
 */
const BUDGET_CLAUSE = /\bwithin your\b(?:(?![.?!]).){0,80}\bbudget\b(?:\s+of\b(?:(?![.?!]).){0,40})?/gi;
const RANGE_PAIR = /\$\s*(\d[\d,]*(?:\.\d+)?)\s*([kK])?\s*(?:–|-|to|and)\s*\$\s*(\d[\d,]*(?:\.\d+)?)\s*([kK])?/gi;

function replyGroundedInListings(
  text: string,
  listings: readonly PublicListing[],
  allowedCounts: ReadonlySet<number>,
  location?: string,
  budget: { minPrice?: number; maxPrice?: number } = {},
): boolean {
  const prices = new Set<number>();
  const miles = new Set<number>();
  const years = new Set<number>();
  for (const listing of listings) {
    if (listing.price > 0) prices.add(Math.round(listing.price));
    if (typeof listing.miles === 'number' && Number.isFinite(listing.miles)) {
      miles.add(Math.round(listing.miles));
    }
    if (Number.isFinite(listing.build.year)) years.add(listing.build.year);
  }
  const allowedBudget = [budget.minPrice, budget.maxPrice].filter(
    (amount): amount is number => amount != null && amount > 0,
  );
  BUDGET_CLAUSE.lastIndex = 0;
  for (const clause of text.matchAll(BUDGET_CLAUSE)) {
    const amounts = amountsIn(clause[0], MONEY_AMOUNT, 'g', 2);
    if (amounts.length === 0 || amounts.some((amount) => !allowedBudget.includes(amount))) return false;
  }
  const cardList = [...prices];
  const cardLow = cardList.length > 0 ? Math.min(...cardList) : undefined;
  const cardHigh = cardList.length > 0 ? Math.max(...cardList) : undefined;
  RANGE_PAIR.lastIndex = 0;
  for (const pair of text.matchAll(RANGE_PAIR)) {
    const low = scaledAmount(pair[1] ?? '', pair[2]);
    const high = scaledAmount(pair[3] ?? '', pair[4]);
    const index = pair.index ?? 0;
    const before = (text.slice(Math.max(0, index - 32), index).split(/[.?!]/).pop() ?? '');
    const after = (text.slice(index + pair[0].length, index + pair[0].length + 24).split(/[.?!]/)[0] ?? '');
    const budgetWords = /\b(?:budget|within your)\b/i.test(`${before}${pair[0]}${after}`);
    if (budgetWords) {
      if (budget.minPrice == null || budget.maxPrice == null || low !== budget.minPrice || high !== budget.maxPrice) {
        return false;
      }
      continue;
    }
    if (cardLow == null || cardHigh == null || low !== cardLow || high !== cardHigh) return false;
  }
  BUDGET_CLAUSE.lastIndex = 0;
  const pricedText = text.replace(BUDGET_CLAUSE, ' ');
  if (amountsIn(pricedText, MONEY_AMOUNT, 'g', 2).some((amount) => !Number.isFinite(amount) || !prices.has(amount))) {
    return false;
  }
  const withoutRadius = pricedText.replace(new RegExp(RADIUS_MILES, 'gi'), ' ');
  if (amountsIn(withoutRadius, ODOMETER_AMOUNT, 'gi', 2).some((amount) => !Number.isFinite(amount) || !miles.has(amount))) {
    return false;
  }

  let stripped = withoutRadius
    .replace(new RegExp(MONEY_AMOUNT, 'g'), ' ')
    .replace(new RegExp(ODOMETER_AMOUNT, 'gi'), ' ');
  for (const model of modelsNamedInText(text)) {
    stripped = stripped.replace(new RegExp(model.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'ig'), ' ');
  }
  const place = location?.replace(/^near\s+/i, '').trim();
  if (place) stripped = stripped.split(place).join(' ');
  for (const match of stripped.matchAll(/\d[\d,]*(?:\.\d+)?/g)) {
    const value = scaledAmount(match[0], undefined);
    if (!Number.isFinite(value)) return false;
    if (years.has(value) || allowedCounts.has(value)) continue;
    return false;
  }
  if (!replyCitesDisplayedModels(pricedText, listings)) return false;
  return true;
}

const MODEL_YEAR = /\b(?:19|20)\d{2}\b/g;

function yearsIn(text: string): number[] {
  const years: number[] = [];
  for (const match of text.matchAll(MODEL_YEAR)) {
    const year = Number(match[0]);
    if (year >= 1990 && year <= 2035) years.push(year);
  }
  return years;
}

function cardPrices(listings: readonly PublicListing[]): number[] {
  return listings.map((listing) => Math.round(listing.price)).filter((price) => price > 0);
}

/**
 * Every model, year, and dollar amount in the reply belongs to a returned
 * card. A year or price next to a model has to be that model's card. A
 * "high" or "low" is the max or min price on the cards. Every card model
 * is named.
 */
function replyCitesDisplayedModels(text: string, listings: readonly PublicListing[]): boolean {
  const cards = distinctDisplayedModels(listings);
  if (cards.length === 0) return modelsNamedInText(text).length === 0 && yearsIn(text).length === 0;
  const named = modelsNamedInText(text);
  if (named.length === 0) return false;
  for (const card of cards) {
    if (!named.some((model) => sameDisplayedModel(model, card.model))) return false;
  }
  for (const model of named) {
    if (!cards.some((card) => sameDisplayedModel(model, card.model))) return false;
  }
  for (const match of text.matchAll(MODEL_YEAR)) {
    const year = Number(match[0]);
    if (year < 1990 || year > 2035) continue;
    const index = match.index ?? 0;
    const window = text.slice(Math.max(0, index - 48), index + match[0].length + 48);
    const nearby = modelsNamedInText(window);
    const pool = nearby.length === 0
      ? listings
      : listings.filter((listing) => nearby.some((model) => sameDisplayedModel(model, listing.build.model)));
    if (!pool.some((listing) => listing.build.year === year)) return false;
  }
  const prices = cardPrices(listings);
  for (const match of text.matchAll(new RegExp(MONEY_AMOUNT, 'g'))) {
    const amount = scaledAmount(match[1] ?? '', match[2]);
    if (!Number.isFinite(amount) || !prices.includes(amount)) return false;
    const index = match.index ?? 0;
    const around = text.slice(Math.max(0, index - 24), index + (match[0]?.length ?? 0) + 24);
    if (/\bhigh\b/i.test(around) && amount !== Math.max(...prices)) return false;
    if (/\blow\b/i.test(around) && amount !== Math.min(...prices)) return false;
    const window = text.slice(Math.max(0, index - 80), index + (match[0]?.length ?? 0));
    const nearby = modelsNamedInText(window);
    const nearbyYears = yearsIn(window);
    if (nearby.length === 0 && nearbyYears.length === 0) continue;
    const paired = listings.some((listing) => (
      Math.round(listing.price) === amount
      && (nearby.length === 0 || nearby.some((model) => sameDisplayedModel(model, listing.build.model)))
      && (nearbyYears.length === 0 || nearbyYears.includes(listing.build.year))
    ));
    if (!paired) return false;
  }
  return true;
}

function listingReplyContext(
  listings: readonly PublicListing[],
  quotedTotal: number,
  location?: string,
): string {
  const lines = listings.map((listing) => {
    const price = listing.price > 0 ? money(listing.price) : 'price unavailable';
    const miles = typeof listing.miles === 'number'
      ? `, ${Math.round(listing.miles).toLocaleString('en-US')} miles`
      : '';
    return `${listingName(listing)} ${price}${miles}`.trim();
  });
  return [
    `Matches: ${quotedTotal}`,
    location ? `Place: ${location}` : '',
    lines.length ? `Listings:\n${lines.join('\n')}` : '',
  ].filter(Boolean).join('\n');
}

const DEALER_CONTACT_REPLY = /\b(?:contact|call|e-?mail|text)(?:\/(?:call|e-?mail|text)){0,2}\b(?:\s+\w+){0,4}\s+dealers?\b/i;

function replyAllowed(text: string): boolean {
  return !/negotiat/i.test(text) && !DEALER_CONTACT_REPLY.test(text);
}

type AskModelCaller = <T>(
  env: Record<string, string | undefined>,
  run: (ctx: AskModelContext) => Promise<T>,
) => Promise<AskModelResult<T>>;

function defaultAskModel<T>(
  env: Record<string, string | undefined>,
  run: (ctx: AskModelContext) => Promise<T>,
): Promise<AskModelResult<T>> {
  return callAskModel(env, run, { timeoutMs: ASK_UPSTREAM_TIMEOUT_MS });
}

async function groundedReply(input: {
  total: number;
  /** #218 trusts MarketCheck numFound only when no row was dropped and every sent filter was visible. */
  numFoundQuotable: boolean;
  location?: string;
  filters: Record<string, string | number>;
  unverified?: readonly string[];
  /** Public listings returned on this response. The reply may not cite anything else. */
  listings: readonly PublicListing[];
  vehicles: LiveVehicle[];
  env?: Record<string, string | undefined>;
  complete?: (context: string) => Promise<string>;
  askModel?: AskModelCaller;
}): Promise<{ text: string; provider: AskProvider }> {
  const unverified = input.unverified ?? [];
  const listings = input.listings;
  const quotedTotal = listings.length === 0
    ? 0
    : (input.numFoundQuotable ? input.total : listings.length);
  const allowedCounts = new Set<number>();
  if (listings.length > 0) allowedCounts.add(quotedTotal);
  const fallback = fallbackReply(quotedTotal, input.location, input.filters, unverified, listings);
  if (listings.length === 0 || unverified.length > 0 || !describeAskSearch(input.filters, input.location)) {
    return { text: fallback, provider: 'parser' };
  }
  const env = input.env ?? process.env;
  const context = listingReplyContext(listings, quotedTotal, input.location);
  try {
    let text = '';
    let provider: AskProvider = 'parser';
    if (input.complete) {
      text = await input.complete(context);
    } else {
      const called = await (input.askModel ?? defaultAskModel)(env, async (ctx) => {
        return completeShopperText(ctx.client, {
          model: ctx.model,
          instructions: 'You are Drevvy. Write one or two sentences about these inventory matches. Use only the counts and prices given. Do not mention dealership names, phone numbers, email addresses, or websites. Do not tell the shopper to contact, call, email, or text a dealer.',
          user: context,
          maxOutputTokens: 800,
          signal: ctx.signal,
        });
      });
      if (!called.ok) {
        logParserFallback('reply_failed');
        return { text: fallback, provider: 'parser' };
      }
      text = called.value;
      provider = called.provider;
    }
    const scrubbed = redactShopperDealerIdentity({
      assistantMessage: text.trim(),
      vehicles: input.vehicles,
    }).assistantMessage?.trim() ?? '';
    if (!scrubbed || !replyAllowed(scrubbed)) return { text: fallback, provider: 'parser' };
    if (!replyGroundedInListings(scrubbed, listings, allowedCounts, input.location, statedBudget(input.filters))) {
      return { text: fallback, provider: 'parser' };
    }
    return { text: scrubbed, provider };
  } catch {
    return { text: fallback, provider: 'parser' };
  }
}

function locationLabel(location: LocationData | undefined, zip?: string): string | undefined {
  const raw = location?.raw?.trim();
  if (raw) return raw.replace(/^near\s+/i, '');
  return zip;
}

export type AskHandlerDeps = {
  requireAuth?: (request: Request) => Promise<{ userId: string }>;
  dealerLookup?: (userId: string) => Promise<boolean>;
  nowMs?: number;
  store?: RateLimitStore;
  env?: NodeJS.ProcessEnv;
  uuid?: () => string;
  parse?: (message: string) => Promise<ParseOpenAIResult | null>;
  geocode?: (locationText: string) => Promise<LocationData | null>;
  resolveCanonical?: (filters: CanonicalFilters) => Promise<{ canonicalFilters: CanonicalFilters }>;
  search?: (params: {
    latitude: number;
    longitude: number;
    radiusMiles: number;
    filters?: LiveSearchFilters;
    rows?: number;
    start?: number;
  }) => Promise<{ vehicles: LiveVehicle[]; numFound: number; upstreamFailed?: boolean }>;
  reply?: (context: string) => Promise<string>;
  askModel?: AskModelCaller;
  log?: (line: string) => void;
  origin?: string;
};

function logAppliedAskFilters(
  filters: Record<string, string | number | boolean>,
  write: (line: string) => void,
): void {
  write(JSON.stringify({ event: 'ask_filters_applied', filters }));
}

function askHasSearchTarget(filters: ParseOpenAIResult['filters']): boolean {
  return Boolean(
    filters.make || filters.model || filters.bodyType || filters.trim
    || filters.year != null || filters.minYear != null || filters.maxYear != null
    || filters.minPrice != null || filters.maxPrice != null || filters.maxMiles != null
    || filters.exteriorColor || filters.drivetrain || filters.condition
    || filters.fuelType || filters.powertrainType
    || filters.seatingCapacity != null || filters.thirdRow,
  );
}

function stripUnnamedVehicle(parsed: ParseOpenAIResult): void {
  for (const field of ['make', 'model', 'trim', 'bodyType'] as const) {
    delete parsed.filters[field];
  }
  parsed.explicitFields = parsed.explicitFields.filter(
    (field) => field !== 'make' && field !== 'model' && field !== 'trim' && field !== 'bodyType',
  );
}

/**
 * The shopper is choosing the one model in the message. "I'd like the Soul"
 * and "I like the first one, the Soul" count. A catalog word inside another
 * request ("no charger", "a 7,000 lb trailer") does not.
 */
const SELECTS_ONE_CAR = /\b(?:like|love|prefer|rather|interested|want|wanna)\b|\b(?:how|what) about\b|\bshow me\b/i;

function messageChoosesOneCar(message: string): boolean {
  return SELECTS_ONE_CAR.test(message)
    || askMessageAddsVehicle(message)
    || recommendationReference(message) != null;
}

function modelNamedInMessage(message: string): { make: string; model: string } | null {
  const named = namedVehicleFromMessage(message);
  if (named?.model && !named.model.includes(',') && !named.make.includes(',')) {
    return { make: named.make, model: named.model };
  }
  const sole = soleCatalogModel(message);
  if (!sole || !messageChoosesOneCar(message)) return null;
  return sole;
}

function clearUnstatedVehicleDetails(parsed: ParseOpenAIResult, message: string): void {
  const text = deterministicParse(message);
  if (text.filters.trim) parsed.filters.trim = text.filters.trim;
  else delete parsed.filters.trim;
  if (text.filters.year == null && text.filters.minYear == null && text.filters.maxYear == null) {
    delete parsed.filters.year;
    delete parsed.filters.minYear;
    delete parsed.filters.maxYear;
  }
  if (!text.filters.bodyType) delete parsed.filters.bodyType;
  parsed.explicitFields = parsed.explicitFields.filter((field) => {
    if (field === 'trim' && !parsed.filters.trim) return false;
    if (field === 'year' && parsed.filters.year == null) return false;
    if (field === 'minYear' && parsed.filters.minYear == null) return false;
    if (field === 'maxYear' && parsed.filters.maxYear == null) return false;
    if (field === 'bodyType' && !parsed.filters.bodyType) return false;
    return true;
  });
}

function applyNamedVehicle(parsed: ParseOpenAIResult, message: string): void {
  const named = modelNamedInMessage(message);
  if (!named) return;
  // "or RAV4" and "Soul too" add a name. A list pick plus a model is the named car.
  const adds = askMessageAddsVehicle(message) && recommendationReference(message) == null;
  if (adds) {
    const before = parsed.filters.model;
    parsed.filters.model = joinSearchValues([parsed.filters.model, named.model]);
    parsed.filters.make = joinSearchValues([parsed.filters.make, named.make]);
    if (parsed.filters.model !== before) clearUnstatedVehicleDetails(parsed, message);
  } else {
    parsed.filters.make = named.make;
    parsed.filters.model = named.model;
    clearUnstatedVehicleDetails(parsed, message);
  }
  for (const field of ['make', 'model'] as const) {
    if (!parsed.explicitFields.includes(field)) parsed.explicitFields.push(field);
  }
}

function applyRecommendation(parsed: ParseOpenAIResult, car: AskRecommendation): void {
  parsed.filters.make = car.make;
  parsed.filters.model = car.model;
  delete parsed.filters.bodyType;
  if (car.year != null) {
    parsed.filters.year = car.year;
    delete parsed.filters.minYear;
    delete parsed.filters.maxYear;
  }
  if (car.trim) parsed.filters.trim = car.trim;
  for (const field of ['make', 'model'] as const) {
    if (!parsed.explicitFields.includes(field)) parsed.explicitFields.push(field);
  }
  if (car.year != null && !parsed.explicitFields.includes('year')) parsed.explicitFields.push('year');
  if (car.trim && !parsed.explicitFields.includes('trim')) parsed.explicitFields.push('trim');
}

export async function handleConsumerAsk(request: Request, deps: AskHandlerDeps = {}): Promise<NextResponse> {
  const started = Date.now();
  let status = 503;
  let userId: string | null = null;
  let provider: AskProvider = 'parser';
  let marketcheck: 'search_active_cars' | 'none' = 'none';
  let searchedMarketCheck = false;
  let listingCount = 0;
  const write = deps.log ?? ((line: string) => {
    console.log(line);
  });
  const finish = (response: NextResponse) => {
    status = response.status;
    write(JSON.stringify(askLogRecord({
      userId,
      status,
      latencyMs: Date.now() - started,
      provider,
      marketcheck,
      listings: listingCount,
    })));
    return response;
  };

  try {
    const requireAuth = deps.requireAuth ?? requireConsumerAuth;
    let auth: { userId: string };
    try {
      auth = await requireAuth(request);
    } catch (error) {
      if (error instanceof ConsumerAuthError && error.status === 401) {
        return finish(askErrorResponse(new AskError(error.message || SIGN_IN, 401, 'unauthorized')));
      }
      if (error instanceof AskError) return finish(askErrorResponse(error));
      return finish(askErrorResponse(new AskError(UNAVAILABLE, 503, 'ask_unavailable')));
    }
    userId = auth.userId;

    const declaredLength = request.headers.get('content-length');
    if (declaredLength != null) {
      const size = Number(declaredLength);
      if (!Number.isInteger(size) || size < 0) {
        return finish(askErrorResponse(new AskError('Send a message.', 400, 'invalid_request')));
      }
      if (size > ASK_BODY_MAX_BYTES) {
        return finish(askErrorResponse(new AskError('Send a smaller message.', 413, 'invalid_request')));
      }
    }

    await enforceAskLimit({
      userId: auth.userId,
      ip: discoverClientIp(request.headers),
      nowMs: deps.nowMs,
      store: deps.store,
      env: deps.env,
    });

    const dealerPromise = shopperHasDealerMembership(auth.userId, deps.dealerLookup);
    const preparedPromise = (async () => {
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        throw new AskError('Send a message.', 400, 'invalid_request');
      }
      const ask = readAskRequest(body);
      const secret = askConversationSecret(deps.env ?? process.env);
      const thread = resolveAskConversation({
        userId: auth.userId,
        presented: ask.conversationId,
        secret,
        uuid: deps.uuid,
      });
      if (!thread.ok) {
        throw thread.reason === 'mismatch'
          ? new AskError('That conversation belongs to another shopper.', 403, 'conversation_forbidden')
          : new AskError(UNAVAILABLE, 503, 'ask_unavailable');
      }
      return { ask, conversationId: thread.conversationId };
    })();
    const preparedSettled = preparedPromise.then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );

    const dealer = await dealerPromise;
    if (dealer) {
      return finish(askErrorResponse(new AskError(DEALER_COPY, 403, 'dealer_account')));
    }

    const prepared = await preparedSettled;
    if (!prepared.ok) throw prepared.error;
    const { ask, conversationId } = prepared.value;
    const nowMs = deps.nowMs ?? Date.now();
    const parsedTurn = await (deps.parse ?? ((message: string) => parseAskQuery(message, {
      env: deps.env,
      askModel: deps.askModel,
      onProvider: (next) => {
        provider = next;
      },
    })))(messageForAskParse(ask.message))
      ?? { filters: {}, explicitFields: [], confidence: 0 };
    const current = applyAskFilterGuards(stripAskUnitAmounts(ask.message, parsedTurn));
    const verifiedConversationId = verifiedPresentedConversation(ask.conversationId, conversationId);
    let carried: AskCarriedFilters | undefined;
    if (ask.previousFilters) {
      carried = sanitizeCarriedAskFilters(ask.previousFilters);
    } else if (verifiedConversationId) {
      const cached = readAskFilterCache(auth.userId, verifiedConversationId, nowMs);
      if (cached) carried = sanitizeCarriedAskFilters(cached);
    }
    const parsed = applyAskFilterGuards(mergeAskTurn({
      message: ask.message,
      current,
      prior: carried,
      requestHasLocation: (ask.lat != null && ask.lng != null) || Boolean(ask.zip),
    }));
    const answerWithoutSearch = (
      reply: string,
      filters: Record<string, string | number>,
      recommendations?: AskRecommendation[],
    ) => {
      logAppliedAskFilters({}, write);
      const payload = {
        reply,
        conversationId,
        filters,
        appliedFilters: appliedFilterChips(filters),
        listings: [] as PublicListing[],
        total: 0,
      };
      if (payloadContainsSecret(payload)) {
        return finish(askErrorResponse(new AskError(UNAVAILABLE, 503, 'ask_unavailable')));
      }
      writeAskFilterCache(auth.userId, conversationId, filters, nowMs, recommendations);
      return finish(NextResponse.json(payload));
    };

    const archetype = messageResetsAskFilters(ask.message) ? null : archetypeForMessage(ask.message);
    if (archetype && !archetype.search && !askTextNamesVehicle(ask.message)) {
      stripUnnamedVehicle(parsed);
      const remembered = publicAskFilters(parsed.filters, parsed.filters.locationText);
      return answerWithoutSearch(discoveryReply(archetype.cars), remembered, archetype.cars);
    }
    if (archetype?.search) {
      applyArchetypeFilters(
        parsed,
        archetype,
        ask.message,
        askTextNamesMakeOrModel(ask.message),
        askTextNamesVehicle(ask.message) && !askTextNamesMakeOrModel(ask.message),
        { minPrice: carried?.minPrice, maxPrice: carried?.maxPrice },
      );
      const guarded = applyAskFilterGuards(parsed);
      parsed.filters = guarded.filters;
      parsed.explicitFields = guarded.explicitFields;
    }

    // A named model is the car to search. The cached first card (year and trim
    // of a listing from the previous turn) must not replace it.
    const namedThisTurn = modelNamedInMessage(ask.message);
    const pick = archetype || namedThisTurn ? null : recommendationReference(ask.message);
    if (pick != null && !messageResetsAskFilters(ask.message)) {
      const remembered = verifiedConversationId
        ? readAskRecommendations(auth.userId, verifiedConversationId, nowMs)
        : [];
      const index = pick === 'last' ? remembered.length - 1 : pick;
      const chosen = index >= 0 ? remembered[index] : undefined;
      if (chosen) applyRecommendation(parsed, chosen);
      else if (!askHasSearchTarget(parsed.filters)) {
        return answerWithoutSearch('Which make and model should I look for?', {});
      }
    }

    if (!messageResetsAskFilters(ask.message) && !messageStatesPrice(ask.message) && carried) {
      if (carried.minPrice != null && parsed.filters.minPrice == null) {
        parsed.filters.minPrice = carried.minPrice;
        if (!parsed.explicitFields.includes('minPrice')) parsed.explicitFields.push('minPrice');
      }
      if (carried.maxPrice != null && parsed.filters.maxPrice == null) {
        parsed.filters.maxPrice = carried.maxPrice;
        if (!parsed.explicitFields.includes('maxPrice')) parsed.explicitFields.push('maxPrice');
      }
    }

    // Last write of make and model. A carried card or a parse of the old car
    // cannot be put back after this.
    applyNamedVehicle(parsed, ask.message);

    if (messageResetsAskFilters(ask.message) && !askHasSearchTarget(parsed.filters)) {
      const where = parsed.filters.locationText ?? ask.zip;
      return answerWithoutSearch(fallbackReply(0, where, {}), {}, []);
    }

    const hasFilters = parsed.explicitFields.length > 0;
    const hasPlace = Boolean(parsed.filters.locationText) || (ask.lat != null && ask.lng != null) || Boolean(ask.zip);
    if (!hasFilters && !hasPlace) {
      return finish(askErrorResponse(new AskError(UNAVAILABLE, 503, 'ask_unavailable')));
    }

    if (ask.zip && !parsed.filters.locationText && !(ask.lat != null && ask.lng != null)) {
      parsed.filters.locationText = ask.zip;
      if (!parsed.explicitFields.includes('locationText')) parsed.explicitFields.push('locationText');
    }

    const searched = await searchResolvedInventory({
      query: '',
      parseResult: parsed,
      userLocation: ask.lat != null && ask.lng != null
        ? { latitude: roundAskCoordinate(ask.lat), longitude: roundAskCoordinate(ask.lng) }
        : undefined,
      origin: deps.origin ?? new URL(request.url).origin,
      subjectHeader: null,
      subjectUserId: auth.userId,
      rows: DISCOVER_SEARCH_MAX_PAGE_SIZE,
      quiet: true,
      upstreamTimeoutMs: ASK_UPSTREAM_TIMEOUT_MS,
      geocode: async (text) => {
        const place = toMapboxPlace(text);
        if (!place) return null;
        const signal = AbortSignal.timeout(ASK_UPSTREAM_TIMEOUT_MS);
        const found = deps.geocode
          ? await deps.geocode(place)
          : await geocodeLocation(place, { signal });
        if (!found) return null;
        return {
          raw: place,
          lat: roundAskCoordinate(found.lat),
          lng: roundAskCoordinate(found.lng),
          source: found.source,
        };
      },
      resolveCanonical: deps.resolveCanonical
        ? async (filters, _context) => ({
          canonicalFilters: (await deps.resolveCanonical?.(filters))?.canonicalFilters ?? filters,
          meta: { fields: {}, facetSource: 'none', latencyMs: 0 },
        })
        : undefined,
      search: async (params) => {
        const wire = { ...params, filters: filtersForAskSearch(params.filters) };
        const sent = marketCheckFilterArgs({
          latitude: wire.latitude,
          longitude: wire.longitude,
          radiusMiles: wire.radiusMiles,
          filters: wire.filters,
        });
        marketcheck = 'search_active_cars';
        searchedMarketCheck = true;
        logAppliedAskFilters(sent, write);
        write(JSON.stringify({
          event: 'ask_marketcheck_search',
          user: askLogId(auth.userId),
          endpoint: 'search_active_cars',
          filters: sent,
        }));
        const result = await (deps.search ?? searchActiveCarsMcp)(wire);
        return {
          vehicles: result.vehicles,
          numFound: result.numFound,
          returned: result.vehicles.length,
          start: params.start ?? 0,
          rows: params.rows ?? DISCOVER_SEARCH_MAX_PAGE_SIZE,
          fromCache: false,
          latencyMs: 0,
          upstreamFailed: result.upstreamFailed,
        };
      },
    });

    if (!searched.ok) return finish(askErrorResponse(mapSearchFailure(searched)));
    if (searched.upstreamFailed) {
      return finish(askErrorResponse(new AskError(UNAVAILABLE, 503, 'ask_unavailable')));
    }

    const place = locationLabel(searched.location, ask.zip);
    const filters = publicAskFilters(searched.canonicalFilters, place ?? parsed.filters.locationText);
    const priceBounds = {
      minPrice: searched.searchFilters.minPrice ?? searched.canonicalFilters.minPrice,
      maxPrice: searched.searchFilters.maxPrice ?? searched.canonicalFilters.maxPrice,
    };
    const pricedVehicles = (priceBounds.minPrice == null && priceBounds.maxPrice == null)
      ? searched.liveVehicles
      : searched.liveVehicles.filter((vehicle) => priceInsideBudget(vehicle.price, priceBounds));
    const priceDropped = pricedVehicles.length !== searched.liveVehicles.length;
    let listings: PublicListing[];
    try {
      listings = pricedVehicles
        .map((vehicle) => publicListingFromSearchVehicle(vehicle, searched.center, {
          searchedPowertrain: searched.canonicalFilters.powertrainType,
        }))
        .filter((listing): listing is PublicListing => listing != null)
        .map(assertPublicListing);
    } catch {
      return finish(askErrorResponse(new AskError(UNAVAILABLE, 503, 'ask_unavailable')));
    }
    if (!searchedMarketCheck) {
      listings = [];
    }

    const answered = await groundedReply({
      total: searched.total,
      numFoundQuotable: searched.numFoundQuotable && !priceDropped,
      location: place,
      filters,
      unverified: searched.unverifiedFilters,
      listings,
      vehicles: pricedVehicles,
      env: deps.env,
      complete: deps.reply,
      askModel: deps.askModel,
    });
    provider = answered.provider;
    const quotedTotal = listings.length === 0
      ? 0
      : ((searched.numFoundQuotable && !priceDropped) ? searched.total : listings.length);
    const allowedCounts = new Set<number>();
    if (listings.length > 0) allowedCounts.add(quotedTotal);
    let reply = replyForArchetype(archetype, answered.text);
    // The lifestyle sentence is fixed copy ("no charger"). Check the listing
    // sentence, which is the part that names cars, years, and prices.
    if (!replyGroundedInListings(listingReply(archetype, reply), listings, allowedCounts, place, statedBudget(filters))) {
      reply = replyForArchetype(
        archetype,
        fallbackReply(quotedTotal, place, filters, searched.unverifiedFilters, listings),
      );
    }
    listingCount = listings.length;

    const payload = {
      reply,
      conversationId,
      filters,
      appliedFilters: appliedFilterChips(filters),
      listings,
      total: priceDropped ? quotedTotal : searched.total,
    };
    if (payloadContainsSecret(payload)) {
      return finish(askErrorResponse(new AskError(UNAVAILABLE, 503, 'ask_unavailable')));
    }
    const listed = distinctDisplayedModels(listings).map((car) => ({
      make: car.make,
      model: car.model,
      ...(car.year != null ? { year: car.year } : {}),
      ...(car.trim ? { trim: car.trim } : {}),
    }));
    writeAskFilterCache(
      auth.userId,
      conversationId,
      filters,
      nowMs,
      messageResetsAskFilters(ask.message) ? [] : (listed.length > 0 ? listed : undefined),
    );
    return finish(NextResponse.json(payload));
  } catch (error) {
    if (error instanceof AskError) return finish(askErrorResponse(error));
    return finish(askErrorResponse(new AskError(UNAVAILABLE, 503, 'ask_unavailable')));
  }
}

function replyForArchetype(archetype: AskArchetype | null, text: string): string {
  if (!archetype?.advice) return text;
  if (text.startsWith('No matching cars')) {
    return `${archetype.advice} I don't see a matching hybrid in the cars that came back.`;
  }
  return `${archetype.advice} ${text}`;
}

function listingReply(archetype: AskArchetype | null, text: string): string {
  const advice = archetype?.advice;
  if (advice && text.startsWith(advice)) return text.slice(advice.length).trim();
  return text;
}

function mapSearchFailure(failure: InventorySearchFailure): AskError {
  if (failure.code === 'LOCATION_REQUIRED') {
    return new AskError('Add a city, ZIP, or your location.', 400, 'invalid_request');
  }
  return new AskError(UNAVAILABLE, 503, 'ask_unavailable');
}
