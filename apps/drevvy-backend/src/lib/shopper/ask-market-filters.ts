/**
 * Filters Ask actually sends to MarketCheck.
 * See-all uses this same function so a handoff searches the same cars.
 */

import { DISCOVER_BODY_TYPES } from '@/lib/public-discover/constants';
import { discoverFiltersSchema, type DiscoverFiltersInput } from '@/lib/public-discover/schema';
import type { LiveSearchFilters } from '@/lib/marketcheck/mcp-adapter';
import { toMapboxPlace } from '@/lib/query/parse-inventory-query';
import { interpretSeating } from '@/lib/query/seating';
import { catalogMakeName, isCatalogModelName, joinSearchValues, splitSearchValues } from '@/lib/query/vehicle-lexicon';

import {
  ASK_FILTER_TEXT,
  isAskDrivetrain,
  isAskFuel,
  isAskPowertrain,
} from './ask-filter-bounds';

function acceptedNameList(value: string | undefined, known: (part: string) => boolean): string | undefined {
  if (!value || !value.includes(',')) return undefined;
  const parts = splitSearchValues(value);
  if (parts.length < 2 || parts.some((part) => !known(part))) return undefined;
  return joinSearchValues(parts);
}

/** Discover schema, then comma lists Ask already accepted. One bad field is dropped. */
export function discoverSafeFilters(filters: LiveSearchFilters | undefined): LiveSearchFilters {
  if (!filters) return {};
  const makeList = acceptedNameList(filters.make, (part) => catalogMakeName(part) != null);
  const modelList = acceptedNameList(filters.model, isCatalogModelName);
  const candidate: Record<string, unknown> = {};
  if (filters.make && !filters.make.includes(',')) candidate.make = filters.make;
  if (filters.model && !filters.model.includes(',')) candidate.model = filters.model;
  if (filters.trim) candidate.trim = filters.trim;
  if (filters.year != null) candidate.year = filters.year;
  if (filters.year == null && filters.minYear != null) candidate.year_min = filters.minYear;
  if (filters.year == null && filters.maxYear != null) candidate.year_max = filters.maxYear;
  if (filters.minPrice != null) candidate.price_min = filters.minPrice;
  if (filters.maxPrice != null) candidate.price_max = filters.maxPrice;
  if (filters.maxMiles != null) candidate.miles_max = filters.maxMiles;
  if (filters.condition) candidate.condition = filters.condition;
  if (filters.bodyType && (DISCOVER_BODY_TYPES as readonly string[]).includes(filters.bodyType)) {
    candidate.body_type = filters.bodyType;
  }
  const kept: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(candidate)) {
    const one = discoverFiltersSchema.safeParse({ [key]: value });
    if (one.success) kept[key] = value;
  }
  let parsed = discoverFiltersSchema.safeParse(kept);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const key = issue.path[0];
      if (typeof key === 'string') delete kept[key];
    }
    parsed = discoverFiltersSchema.safeParse(kept);
  }
  if (!parsed.success) return {};
  const safe = liveFiltersFromDiscover(parsed.data);
  if (makeList) safe.make = makeList;
  if (modelList) safe.model = modelList;
  return safe;
}

function liveFiltersFromDiscover(input: DiscoverFiltersInput): LiveSearchFilters {
  const filters: LiveSearchFilters = {};
  if (input.make) filters.make = input.make;
  if (input.model) filters.model = input.model;
  if (input.trim) filters.trim = input.trim;
  if (input.year != null) filters.year = input.year;
  if (input.year_min != null) filters.minYear = input.year_min;
  if (input.year_max != null) filters.maxYear = input.year_max;
  if (input.price_min != null) filters.minPrice = input.price_min;
  if (input.price_max != null) filters.maxPrice = input.price_max;
  if (input.miles_max != null) filters.maxMiles = input.miles_max;
  if (input.condition) filters.condition = input.condition;
  if (input.body_type) filters.bodyType = input.body_type;
  return filters;
}

function firstNumber(left: number | undefined, right: number | undefined): number | undefined {
  return left ?? right;
}

function canonicalList(value: string | undefined): string | undefined {
  if (!value) return undefined;
  if (!value.includes(',')) return value;
  return joinSearchValues(splitSearchValues(value));
}

/** Ask camelCase and Discover snake_case become one LiveSearchFilters object. */
export function liveFiltersFromDiscoverInput(input: DiscoverFiltersInput): LiveSearchFilters {
  const filters: LiveSearchFilters = {};
  const make = canonicalList(input.make);
  const model = canonicalList(input.model);
  if (make) filters.make = make;
  if (model) filters.model = model;
  if (input.trim) filters.trim = input.trim;
  if (input.year != null) filters.year = input.year;
  const minYear = firstNumber(input.year_min, input.minYear);
  const maxYear = firstNumber(input.year_max, input.maxYear);
  if (input.year == null && minYear != null) filters.minYear = minYear;
  if (input.year == null && maxYear != null) filters.maxYear = maxYear;
  const minPrice = firstNumber(input.price_min, input.minPrice);
  const maxPrice = firstNumber(input.price_max, input.maxPrice);
  if (minPrice != null) filters.minPrice = minPrice;
  if (maxPrice != null) filters.maxPrice = maxPrice;
  const maxMiles = firstNumber(input.miles_max, input.maxMiles);
  if (maxMiles != null) filters.maxMiles = maxMiles;
  if (input.condition) filters.condition = input.condition;
  const body = input.body_type ?? input.bodyType;
  if (body) filters.bodyType = body;
  if (input.exteriorColor) filters.exteriorColor = input.exteriorColor;
  if (input.drivetrain) filters.drivetrain = input.drivetrain;
  if (input.seatingCapacity != null) filters.seatingCapacity = input.seatingCapacity;
  if (input.thirdRow === 1 || input.thirdRow === true) filters.thirdRow = true;
  if (input.seatingAtLeast === 1 || input.seatingAtLeast === true) filters.seatingAtLeast = true;
  if (input.powertrainType) filters.powertrainType = input.powertrainType;
  if (input.fuelType) filters.fuelType = input.fuelType;
  return filters;
}

/**
 * The filter object Ask passes to search_active_cars.
 * Invalid values are omitted here; See-all rejects them before this runs.
 */
export function filtersForAskSearch(filters: LiveSearchFilters | undefined): LiveSearchFilters {
  const safe = discoverSafeFilters(filters);
  const powertrain = filters?.powertrainType;
  if (powertrain && isAskPowertrain(powertrain)) safe.powertrainType = powertrain;
  const fuel = filters?.fuelType;
  if (fuel && isAskFuel(fuel)) safe.fuelType = fuel;
  const color = filters?.exteriorColor;
  if (typeof color === 'string' && ASK_FILTER_TEXT.test(color)) safe.exteriorColor = color;
  const drive = filters?.drivetrain;
  if (drive && isAskDrivetrain(drive)) safe.drivetrain = drive;
  const seating = interpretSeating(filters ?? {});
  if (seating?.thirdRow) {
    safe.thirdRow = true;
  } else if (seating?.atLeast) {
    safe.seatingCapacity = seating.minimum;
    safe.seatingAtLeast = true;
  } else if (seating) {
    safe.seatingCapacity = seating.minimum;
    if (seating.allowed.length > 1) safe.seatingAllowed = seating.allowed;
  }
  // Exact year is a year_range of that year. The shipped shop app reads
  // minYear/maxYear and drops a lone `year`, which made See-all broader.
  if (safe.year != null) {
    safe.minYear = safe.year;
    safe.maxYear = safe.year;
    delete safe.year;
  }
  return safe;
}

export type AppliedFilterChip = { key: string; label: string };

const CHIP_POWERTRAIN: Record<string, string> = {
  HEV: 'Hybrid',
  MHEV: 'Hybrid',
  PHEV: 'Plug-in Hybrid',
  BEV: 'Electric',
  FCEV: 'Hydrogen',
  EREV: 'Extended-range electric',
  Combustion: 'Gas',
};

function chipMoney(value: number): string {
  return `$${Math.round(value).toLocaleString('en-US')}`;
}

/** Human labels for the filters a turn actually searched. Not a search payload. */
export function appliedFilterChips(
  filters: Record<string, string | number | boolean | undefined> | undefined,
): AppliedFilterChip[] {
  if (!filters) return [];
  const chips: AppliedFilterChip[] = [];
  const push = (key: string, label: string | undefined) => {
    const text = label?.trim();
    if (text) chips.push({ key, label: text });
  };
  const text = (key: string) => (typeof filters[key] === 'string' ? String(filters[key]) : undefined);
  const num = (key: string) => (typeof filters[key] === 'number' && Number.isFinite(filters[key] as number)
    ? filters[key] as number
    : undefined);
  push('condition', text('condition') ? text('condition')!.charAt(0).toUpperCase() + text('condition')!.slice(1) : undefined);
  const year = num('year');
  const minYear = year ?? num('minYear');
  const maxYear = year ?? num('maxYear');
  if (minYear != null && maxYear != null && minYear === maxYear) push('year', String(minYear));
  else if (minYear != null && maxYear != null) push('year', `${minYear}–${maxYear}`);
  else if (minYear != null) push('year', `${minYear}+`);
  else if (maxYear != null) push('year', `${maxYear} or older`);
  push('make', text('make')?.replace(/,/g, ', '));
  push('model', text('model')?.replace(/,/g, ', '));
  push('trim', text('trim'));
  push('bodyType', text('bodyType') ?? text('body_type'));
  push('exteriorColor', text('exteriorColor'));
  push('drivetrain', text('drivetrain'));
  const power = text('powertrainType');
  push('powertrainType', power ? (CHIP_POWERTRAIN[power] ?? power) : undefined);
  if (text('fuelType') === 'Diesel') push('fuelType', 'Diesel');
  const minPrice = num('minPrice');
  const maxPrice = num('maxPrice');
  if (minPrice != null && minPrice > 0 && maxPrice != null) push('price', `${chipMoney(minPrice)}–${chipMoney(maxPrice)}`);
  else if (minPrice != null && minPrice > 0) push('price', `${chipMoney(minPrice)}+`);
  else if (maxPrice != null) push('price', `Under ${chipMoney(maxPrice)}`);
  const miles = num('maxMiles');
  if (miles != null) push('maxMiles', `Under ${miles.toLocaleString('en-US')} miles`);
  if (filters.thirdRow === 1 || filters.thirdRow === true) push('thirdRow', 'Third row');
  else if (num('seatingCapacity') != null) {
    const seats = num('seatingCapacity')!;
    const atLeast = filters.seatingAtLeast === 1 || filters.seatingAtLeast === true;
    push('seatingCapacity', atLeast ? `${seats}+ seats` : `${seats} seats`);
  }
  const radius = num('radiusMiles');
  if (radius != null) push('radiusMiles', `Within ${radius} mi`);
  return chips;
}

/**
 * Filters Ask may hand to Discover. interiorColor and locationText are not
 * in the strict schema; a location Discover cannot place is omitted.
 */
export function clientDiscoverFilters(
  filters: Record<string, string | number>,
): Record<string, string | number> {
  const input: Record<string, unknown> = { ...filters };
  const locationText = input.locationText;
  delete input.locationText;
  delete input.interiorColor;
  if (typeof locationText === 'string' && typeof input.location !== 'string') {
    const place = toMapboxPlace(locationText);
    if (place) input.location = place.slice(0, 80);
  }
  if (typeof input.location === 'string') {
    const place = toMapboxPlace(input.location);
    if (!place) delete input.location;
    else input.location = place.slice(0, 80);
  }
  let candidate: Record<string, unknown> = { ...input };
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const parsed = discoverFiltersSchema.safeParse(candidate);
    if (parsed.success) {
      const out: Record<string, string | number> = {};
      for (const [key, value] of Object.entries(parsed.data)) {
        if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
        else if (typeof value === 'string' && value.trim()) out[key] = value.trim();
        else if (value === true) out[key] = 1;
      }
      return out;
    }
    let removed = false;
    for (const issue of parsed.error.issues) {
      const key = issue.path[0];
      if (typeof key === 'string' && key in candidate) {
        delete candidate[key];
        removed = true;
      }
    }
    if (!removed) break;
  }
  return {};
}

/** Radius from the Ask filter when the handoff sent one, otherwise the request radius. */
export function discoverSearchPlan(input: {
  filters: DiscoverFiltersInput;
  radiusMiles: number;
}): { filters: LiveSearchFilters; radiusMiles: number } {
  return {
    filters: filtersForAskSearch(liveFiltersFromDiscoverInput(input.filters)),
    radiusMiles: input.filters.radiusMiles ?? input.radiusMiles,
  };
}
