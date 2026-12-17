import { z } from 'zod';

import {
  ASK_DRIVETRAINS,
  ASK_FILTER_TEXT,
  ASK_FUELS,
  ASK_POWERTRAINS,
  ASK_RADIUS_MAX,
  ASK_RADIUS_MIN,
  ASK_SEAT_MAX,
  ASK_SEAT_MIN,
} from '@/lib/shopper/ask-filter-bounds';
import { catalogMakeName, isCatalogModelName, splitSearchValues } from '@/lib/query/vehicle-lexicon';
import { toMapboxPlace } from '@/lib/query/parse-inventory-query';

import {
  DISCOVER_BODY_TYPES,
  DISCOVER_SEARCH_DEFAULT_PAGE_SIZE,
  DISCOVER_SEARCH_DEFAULT_RADIUS_MILES,
  DISCOVER_SEARCH_MAX_PAGE,
  DISCOVER_SEARCH_MAX_PAGE_SIZE,
  DISCOVER_SEARCH_MAX_RADIUS_MILES,
  DISCOVER_SEARCH_MIN_RADIUS_MILES,
  LISTING_ID_PATTERN,
} from './constants';
import { DiscoverApiError } from './errors';

const MAX_YEAR = new Date().getFullYear() + 1;
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 .'-]{0,59}$/;

const optionalName = (max: number) =>
  z.string().trim().min(1).max(max).regex(NAME_PATTERN).optional();

const yearNumber = z.number().int().min(1990).max(MAX_YEAR).optional();
const priceNumber = z.number().int().min(0).max(500_000).optional();

/**
 * A single name keeps the Discover pattern. A comma list is the same
 * catalog check Ask uses before it searches "Honda,Toyota" in one call.
 */
function searchName(kind: 'make' | 'model', max: number) {
  return z.string().trim().min(1).max(80).superRefine((value, ctx) => {
    const parts = splitSearchValues(value);
    if (parts.length === 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Invalid' });
      return;
    }
    if (parts.length === 1) {
      const one = parts[0] ?? '';
      if (one.length > max || !NAME_PATTERN.test(one)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Invalid' });
      }
      return;
    }
    const known = kind === 'make'
      ? (part: string) => catalogMakeName(part) != null
      : (part: string) => isCatalogModelName(part);
    if (parts.some((part) => part.length > max || !known(part))) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Invalid' });
    }
  }).optional();
}

function disagree(left: unknown, right: unknown): boolean {
  return left != null && right != null && left !== right;
}

export const discoverFiltersSchema = z
  .object({
    make: searchName('make', 40),
    model: searchName('model', 60),
    trim: optionalName(60),
    year: yearNumber,
    year_min: yearNumber,
    year_max: yearNumber,
    minYear: yearNumber,
    maxYear: yearNumber,
    price_min: priceNumber,
    price_max: priceNumber,
    minPrice: priceNumber,
    maxPrice: priceNumber,
    miles_max: z.number().int().min(0).max(400_000).optional(),
    maxMiles: z.number().int().min(0).max(400_000).optional(),
    condition: z.enum(['new', 'used', 'certified']).optional(),
    body_type: z.enum(DISCOVER_BODY_TYPES).optional(),
    bodyType: z.enum(DISCOVER_BODY_TYPES).optional(),
    exteriorColor: z.string().trim().regex(ASK_FILTER_TEXT).optional(),
    drivetrain: z.enum(ASK_DRIVETRAINS).optional(),
    seatingCapacity: z.number().int().min(ASK_SEAT_MIN).max(ASK_SEAT_MAX).optional(),
    /** With seatingCapacity, that count is a minimum ("7+"). */
    seatingAtLeast: z.union([z.literal(1), z.literal(true)]).optional(),
    thirdRow: z.union([z.literal(1), z.literal(true)]).optional(),
    radiusMiles: z.number().int().min(ASK_RADIUS_MIN).max(ASK_RADIUS_MAX).optional(),
    powertrainType: z.enum(ASK_POWERTRAINS).optional(),
    fuelType: z.enum(ASK_FUELS).optional(),
    location: z.string().trim().min(1).max(80).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const minYear = value.year_min ?? value.minYear;
    const maxYear = value.year_max ?? value.maxYear;
    if (value.year != null && (minYear != null || maxYear != null)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'year cannot be combined with year_min or year_max',
        path: ['year'],
      });
    }
    if (disagree(value.year_min, value.minYear)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'year_min does not match minYear',
        path: ['minYear'],
      });
    }
    if (disagree(value.year_max, value.maxYear)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'year_max does not match maxYear',
        path: ['maxYear'],
      });
    }
    if (minYear != null && maxYear != null && minYear > maxYear) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'year_min must be <= year_max',
        path: ['year_min'],
      });
    }
    const minPrice = value.price_min ?? value.minPrice;
    const maxPrice = value.price_max ?? value.maxPrice;
    if (disagree(value.price_min, value.minPrice)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'price_min does not match minPrice',
        path: ['minPrice'],
      });
    }
    if (disagree(value.price_max, value.maxPrice)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'price_max does not match maxPrice',
        path: ['maxPrice'],
      });
    }
    if (minPrice != null && maxPrice != null && minPrice > maxPrice) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'price_min must be <= price_max',
        path: ['price_min'],
      });
    }
    if (disagree(value.miles_max, value.maxMiles)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'miles_max does not match maxMiles',
        path: ['maxMiles'],
      });
    }
    if (disagree(value.body_type, value.bodyType)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'body_type does not match bodyType',
        path: ['bodyType'],
      });
    }
    if (value.location != null && !toMapboxPlace(value.location)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'location is not a place',
        path: ['location'],
      });
    }
  });

export const discoverSearchSchema = z
  .object({
    latitude: z.number().finite().gte(-90).lte(90),
    longitude: z.number().finite().gte(-180).lte(180),
    radius_miles: z
      .number()
      .int()
      .min(DISCOVER_SEARCH_MIN_RADIUS_MILES)
      .max(DISCOVER_SEARCH_MAX_RADIUS_MILES)
      .optional()
      .default(DISCOVER_SEARCH_DEFAULT_RADIUS_MILES),
    page: z.number().int().min(1).max(DISCOVER_SEARCH_MAX_PAGE).optional().default(1),
    page_size: z
      .number()
      .int()
      .min(1)
      .max(DISCOVER_SEARCH_MAX_PAGE_SIZE)
      .optional()
      .default(DISCOVER_SEARCH_DEFAULT_PAGE_SIZE),
    filters: discoverFiltersSchema.optional().default({}),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (Math.abs(value.latitude) < 0.01 && Math.abs(value.longitude) < 0.01) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'A real latitude and longitude are required. (0, 0) is not a search area.',
        path: ['latitude'],
      });
    }
  });

export type DiscoverSearchInput = z.infer<typeof discoverSearchSchema>;
export type DiscoverFiltersInput = z.infer<typeof discoverFiltersSchema>;

function issuePath(issue: z.ZodIssue): string {
  return issue.path.map(String).join('.');
}

/**
 * A location hint Discover cannot place is ignored. Latitude and longitude
 * still search. Every other unknown filter key stays a strict 400.
 */
const POWERTRAIN_ALIASES = new Map<string, string>([
  ['hybrid', 'HEV'],
  ['hev', 'HEV'],
  ['plug-in hybrid', 'PHEV'],
  ['plugin hybrid', 'PHEV'],
  ['plug in hybrid', 'PHEV'],
  ['phev', 'PHEV'],
  ['electric', 'BEV'],
  ['ev', 'BEV'],
  ['bev', 'BEV'],
  ['mhev', 'MHEV'],
  ['fcev', 'FCEV'],
  ['erev', 'EREV'],
  ['gas', 'Combustion'],
  ['gasoline', 'Combustion'],
  ['combustion', 'Combustion'],
]);

/**
 * Known values of known keys. Unknown keys stay a strict 400.
 * "Hybrid" is a powertrain, not a fuelType. "cpo" is certified. "Truck" is Pickup.
 */
function coerceDiscoverFilterValues(filters: Record<string, unknown>): void {
  const power = filters.powertrainType;
  if (typeof power === 'string') {
    const mapped = POWERTRAIN_ALIASES.get(power.trim().toLowerCase());
    if (mapped) filters.powertrainType = mapped;
  }
  const fuel = filters.fuelType;
  if (typeof fuel === 'string') {
    const key = fuel.trim().toLowerCase();
    if (key === 'hybrid' || key === 'hev') {
      delete filters.fuelType;
      if (filters.powertrainType == null) filters.powertrainType = 'HEV';
    } else if (key === 'plug-in hybrid' || key === 'plugin hybrid' || key === 'phev') {
      delete filters.fuelType;
      if (filters.powertrainType == null) filters.powertrainType = 'PHEV';
    } else if (key === 'electric' || key === 'ev' || key === 'bev') {
      delete filters.fuelType;
      if (filters.powertrainType == null) filters.powertrainType = 'BEV';
    } else if (key === 'unleaded' || key === 'gas' || key === 'gasoline') {
      delete filters.fuelType;
    } else if (key === 'diesel') {
      filters.fuelType = 'Diesel';
    }
  }
  const condition = filters.condition;
  if (typeof condition === 'string') {
    const key = condition.trim().toLowerCase();
    if (key === 'cpo' || key === 'pre-owned' || key === 'preowned') filters.condition = 'certified';
  }
  for (const key of ['bodyType', 'body_type'] as const) {
    const body = filters[key];
    if (typeof body !== 'string') continue;
    const normalized = body.trim().toLowerCase();
    if (normalized === 'truck' || normalized === 'pickup truck' || normalized === 'pick-up') {
      filters[key] = 'Pickup';
    } else if (normalized === 'van' || normalized === 'mini van' || normalized === 'minivan') {
      filters[key] = 'Minivan';
    }
  }
}

function coerceDiscoverSearchBody(body: unknown): unknown {
  if (body == null || typeof body !== 'object' || Array.isArray(body)) return body;
  const record = { ...(body as Record<string, unknown>) };
  const filters = record.filters;
  if (filters == null || typeof filters !== 'object' || Array.isArray(filters)) return record;
  const next = { ...(filters as Record<string, unknown>) };
  coerceDiscoverFilterValues(next);
  record.filters = next;
  return record;
}

function withoutUnresolvableLocation(body: unknown): unknown {
  if (body == null || typeof body !== 'object' || Array.isArray(body)) return body;
  const record = body as Record<string, unknown>;
  const filters = record.filters;
  if (filters == null || typeof filters !== 'object' || Array.isArray(filters)) return body;
  const filterRecord = { ...(filters as Record<string, unknown>) };
  if (typeof filterRecord.location !== 'string') return body;
  if (toMapboxPlace(filterRecord.location)) return body;
  delete filterRecord.location;
  return { ...record, filters: filterRecord };
}

export function parseDiscoverSearchBody(body: unknown): DiscoverSearchInput {
  const parsed = discoverSearchSchema.safeParse(withoutUnresolvableLocation(coerceDiscoverSearchBody(body)));
  if (parsed.success) return parsed.data;

  const issue = parsed.error.issues[0];
  const path = issue ? issuePath(issue) : '';
  const message = issue?.message ?? 'Invalid search request';

  if (path.startsWith('filters')) {
    throw new DiscoverApiError('INVALID_FILTERS', message);
  }
  if (path === 'page' || path === 'page_size') {
    throw new DiscoverApiError('INVALID_PAGINATION', message);
  }
  if (
    path === 'latitude' ||
    path === 'longitude' ||
    path === 'radius_miles' ||
    message.toLowerCase().includes('latitude') ||
    message.toLowerCase().includes('longitude')
  ) {
    throw new DiscoverApiError('INVALID_LOCATION', message);
  }
  throw new DiscoverApiError('INVALID_REQUEST', message);
}

export function parseListingId(raw: string | undefined): string {
  const id = raw?.trim() ?? '';
  if (!LISTING_ID_PATTERN.test(id)) {
    throw new DiscoverApiError('INVALID_ID', 'Invalid listing ID');
  }
  return id;
}

export function parseJsonBody(raw: unknown): unknown {
  if (raw === null || raw === undefined) {
    throw new DiscoverApiError('INVALID_REQUEST', 'JSON body is required');
  }
  return raw;
}
