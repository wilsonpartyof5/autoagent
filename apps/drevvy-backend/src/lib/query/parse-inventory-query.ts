/**
 * Shared helpers for natural-language query parsing and geocoding.
 *
 * Extracted from /api/query/parse so that the chat-search endpoint
 * can reuse the same OpenAI extraction logic and geocoding without
 * duplicating code.
 *
 * Exported:
 *   types    – ParsedFilters, LocationData, ApiCompatibleFilters, ParseOpenAIResult, NormalizeResult
 *   functions – parseQueryWithOpenAI, validateAndNormalize, geocodeLocation
 */

import type OpenAI from 'openai';

import {
  completeShopperText,
  createShopperOpenAIClient,
  shopperOpenAIModel,
} from './shopper-openai';
import { interpretSeating } from './seating';
import { canonicalModelName, catalogMakeName, joinSearchValues, splitSearchValues } from './vehicle-lexicon';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface ParsedFilters {
  minPrice?: number;
  maxPrice?: number;
  make?: string;
  model?: string;
  year?: number;
  minYear?: number;
  maxYear?: number;
  condition?: 'new' | 'used' | 'certified';
  maxMiles?: number;
  bodyType?: string;
  exteriorColor?: string;
  interiorColor?: string;
  trim?: string;
  drivetrain?: string;
  fuelType?: string;
  seatingCapacity?: number;
  /** 7 or 8 seats. MarketCheck is sent the integer 7. */
  thirdRow?: boolean;
  /** seatingCapacity is a minimum ("7+"), not an exact count. */
  seatingAtLeast?: boolean;
  /** Extra accepted counts when the set is not exactly 7 and 8. */
  seatingAllowed?: number[];
  /** Shopper radius in miles. Omitted means the search default. */
  radiusMiles?: number;
  powertrainType?: string;
  locationText?: string;
}

export interface LocationData {
  raw: string;
  lat: number;
  lng: number;
  source: 'geocode';
}

export interface ApiCompatibleFilters {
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
  seatingCapacity?: number;
  thirdRow?: boolean;
  seatingAtLeast?: boolean;
  seatingAllowed?: number[];
  radiusMiles?: number;
  drivetrain?: string;
  powertrainType?: string;
  trim?: string;
  fuelType?: string;
}

export interface ParseOpenAIResult {
  filters: ParsedFilters;
  explicitFields: string[];
  confidence: number;
}

export interface NormalizeResult {
  filters: ParsedFilters;
  apiCompatibleFilters: ApiCompatibleFilters;
  parsedFields: string[];
}

// ---------------------------------------------------------------------------
// Internal normalization helpers
// ---------------------------------------------------------------------------

// Normalize broad color intent to MarketCheck base_ext_color casing (title-case).
// MarketCheck accepts: Black, White, Silver, Gray, Red, Blue, Green, Brown,
// Beige, Orange, Yellow, Purple, Gold, Tan.
function normalizeColor(color: string): string {
  const normalized = color.toLowerCase().trim();
  const colorMap: Record<string, string> = {
    red: 'Red', crimson: 'Red', scarlet: 'Red', maroon: 'Red', burgundy: 'Red',
    blue: 'Blue', navy: 'Blue', azure: 'Blue', royal: 'Blue',
    black: 'Black', 'jet black': 'Black', obsidian: 'Black',
    white: 'White', 'pearl white': 'White',
    silver: 'Silver', 'metallic silver': 'Silver',
    gray: 'Gray', grey: 'Gray', charcoal: 'Gray',
    green: 'Green', emerald: 'Green',
    yellow: 'Yellow', gold: 'Gold',
    orange: 'Orange',
    brown: 'Brown', tan: 'Tan', beige: 'Beige',
    purple: 'Purple',
  };
  if (colorMap[normalized]) return colorMap[normalized];
  // Title-case fallback for an exact paint name such as "Oxford White".
  return normalized.charAt(0).toUpperCase() + normalized.slice(1);
}

/** Broad colors become MarketCheck base names. Exact paints stay title-cased. */
export function canonicalExteriorColor(color: string): string {
  return normalizeColor(color);
}

const DRIVETRAIN_VALUES = new Set(['AWD', '4WD', 'FWD', 'RWD']);

/** Shopper wording to the drivetrain string MarketCheck searches. */
export function canonicalDrivetrain(value: string): 'AWD' | '4WD' | 'FWD' | 'RWD' | undefined {
  const text = value.toLowerCase().replace(/[_]+/g, ' ').trim();
  if (/\bawd\b|all[\s-]?wheel/.test(text)) return 'AWD';
  if (/\b4\s?wd\b|\b4x4\b|four[\s-]?wheel/.test(text)) return '4WD';
  if (/\bfwd\b|front[\s-]?wheel/.test(text)) return 'FWD';
  if (/\brwd\b|rear[\s-]?wheel/.test(text)) return 'RWD';
  const upper = value.trim().toUpperCase();
  if (DRIVETRAIN_VALUES.has(upper)) return upper as 'AWD' | '4WD' | 'FWD' | 'RWD';
  return undefined;
}

// Brands that MarketCheck stores as all-caps (case-insensitive lookup)
const ALL_CAPS_MAKES = new Set(['gmc', 'bmw', 'fiat', 'kia', 'ram', 'vw']);

// Verified against MarketCheck facets — maps colloquial/abbreviated inputs to
// the exact make string the API accepts.
const MAKE_ALIASES: Record<string, string> = {
  chevy: 'Chevrolet',
  chevrolet: 'Chevrolet',
  vw: 'Volkswagen',
  volkswagen: 'Volkswagen',
  mercedes: 'Mercedes-Benz',
  benz: 'Mercedes-Benz',
  merc: 'Mercedes-Benz',
  'mercedes-benz': 'Mercedes-Benz',
  bimmer: 'BMW',
  beemer: 'BMW',
  infinity: 'INFINITI',
  volkswagon: 'Volkswagen',
  landrover: 'Land Rover',
  'land rover': 'Land Rover',
  caddy: 'Cadillac',
  infiniti: 'INFINITI',
  // MarketCheck requires hyphen: "Rolls Royce" returns 0, "Rolls-Royce" returns 71
  'rolls royce': 'Rolls-Royce',
  'rolls-royce': 'Rolls-Royce',
  rolls: 'Rolls-Royce',
  // "Alfa" alone returns 0; needs full brand name
  alfa: 'Alfa Romeo',
  'alfa romeo': 'Alfa Romeo',
};

function normalizeOneMake(make: string): string {
  const lower = make.toLowerCase().trim();
  if (MAKE_ALIASES[lower]) return MAKE_ALIASES[lower];
  if (ALL_CAPS_MAKES.has(lower)) return lower.toUpperCase();
  return make.split(' ').map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(' ');
}

function normalizeMake(make: string): string {
  const parts = splitSearchValues(make);
  if (parts.length > 1) return joinSearchValues(parts.map(normalizeOneMake));
  return normalizeOneMake(make);
}

/** A single make whose spelling is already the MarketCheck search value. */
export function isExactMarketCheckMake(value: string): boolean {
  if (!value || value.includes(',')) return false;
  if (!catalogMakeName(value)) return false;
  return normalizeOneMake(value) === value;
}

// Ford F-series: "F150" → "F-150", "F250" → "F-250", etc.
const FORD_F_SERIES = /^[Ff](150|250|350|450|550|650|750)$/;

// BMW trim-level numbers → series name (e.g. "330i" → "3 Series").
// Verified: BMW '330i' returns 0, '3 Series' returns 286.
const BMW_TRIM_TO_SERIES: Record<string, string> = {
  // 2 Series
  '220i': '2 Series', '228i': '2 Series', '230i': '2 Series', '240i': '2 Series',
  // 3 Series
  '316i': '3 Series', '318i': '3 Series', '320i': '3 Series', '323i': '3 Series',
  '325i': '3 Series', '328i': '3 Series', '330i': '3 Series', '335i': '3 Series', '340i': '3 Series',
  // 4 Series
  '420i': '4 Series', '428i': '4 Series', '430i': '4 Series', '435i': '4 Series', '440i': '4 Series',
  // 5 Series
  '520i': '5 Series', '523i': '5 Series', '525i': '5 Series', '528i': '5 Series',
  '530i': '5 Series', '535i': '5 Series', '540i': '5 Series', '545i': '5 Series', '550i': '5 Series',
  // 6 Series
  '630i': '6 Series', '640i': '6 Series', '645ci': '6 Series', '650i': '6 Series',
  // 7 Series
  '730i': '7 Series', '740i': '7 Series', '745i': '7 Series', '750i': '7 Series', '760i': '7 Series',
  // 8 Series
  '840i': '8 Series', '850i': '8 Series',
};

// Model aliases for models that users commonly abbreviate or hyphenate differently
// than the MarketCheck canonical form. Verified against live API — all lowercase keys.
const MODEL_ALIASES: Record<string, string> = {
  // Honda — hyphen is required; "CRV" returns 0, "CR-V" returns 1304
  'crv': 'CR-V', 'cr v': 'CR-V',
  'hrv': 'HR-V', 'hr v': 'HR-V',
  'crz': 'CR-Z', 'cr z': 'CR-Z',
  // Jeep — hyphen returns 0, space returns 643
  'grand-cherokee': 'Grand Cherokee',
  'grand cherokee l': 'Grand Cherokee L',
  // Toyota
  'rav 4': 'RAV4',
  '4 runner': '4Runner',
  // Mercedes-Benz
  'c class': 'C-Class', 'e class': 'E-Class', 's class': 'S-Class',
  'g class': 'G-Class', 'a class': 'A-Class',
};

function normalizeModel(model: string, make?: string): string {
  const parts = splitSearchValues(model);
  if (parts.length > 1) {
    const makes = make ? splitSearchValues(make) : [];
    return joinSearchValues(parts.map((part, index) => {
      const partMake = makes[index] ?? (makes.length === 1 ? makes[0] : undefined);
      return normalizeOneModel(part, partMake);
    }));
  }
  return normalizeOneModel(model, make && !make.includes(',') ? make : undefined);
}

function normalizeOneModel(model: string, make?: string): string {
  const trimmed = model.trim();
  const lower = trimmed.toLowerCase();

  if (MODEL_ALIASES[lower]) return MODEL_ALIASES[lower];
  const catalog = canonicalModelName(trimmed, make);
  if (catalog) return catalog;

  // BMW: map trim numbers to series (e.g. "330i" → "3 Series")
  if (make && make.toUpperCase() === 'BMW' && BMW_TRIM_TO_SERIES[lower]) {
    return BMW_TRIM_TO_SERIES[lower];
  }

  // Ford F-series without hyphen (e.g. "F150" → "F-150")
  if (FORD_F_SERIES.test(trimmed)) {
    return `F-${trimmed.slice(1)}`;
  }

  if (/^[A-Z0-9][A-Z0-9-]{1,6}$/.test(trimmed)) return trimmed;

  return trimmed.split(' ').map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(' ');
}

/** MarketCheck body_type. "Truck" and "Pickup Truck" match nothing; "Pickup" does. */
export function canonicalBodyType(bodyType: string): string {
  return normalizeBodyType(bodyType);
}

function normalizeBodyType(bodyType: string): string {
  const normalized = bodyType.toUpperCase().trim().replace(/\s+/g, ' ');
  // All values verified against MarketCheck facets API near Charlotte.
  // Invalid values that return 0: "Van", "Truck", "Pickup Truck", "Sports Car",
  // "Crossover", "Station Wagon", "Roadster".
  const bodyTypeMap: Record<string, string> = {
    // SUV family
    SUV: 'SUV', SUVS: 'SUV',
    CROSSOVER: 'SUV', CUV: 'SUV',
    'SPORT UTILITY': 'SUV', 'SPORTS UTILITY': 'SUV', 'SPORT UTILITY VEHICLE': 'SUV',
    // Sedans / coupes / hatches
    SEDAN: 'Sedan', COUPE: 'Coupe',
    '2 DOOR': 'Coupe', '2-DOOR': 'Coupe',
    HATCHBACK: 'Hatchback',
    WAGON: 'Wagon', 'STATION WAGON': 'Wagon',
    // Convertibles — "Roadster" and "Cabriolet" return 0, map to Convertible
    CONVERTIBLE: 'Convertible',
    ROADSTER: 'Convertible', CABRIOLET: 'Convertible',
    SPIDER: 'Convertible', SPYDER: 'Convertible',
    // Sports Car is not a MarketCheck value — closest is Coupe
    'SPORTS CAR': 'Coupe', 'SPORT CAR': 'Coupe',
    // Trucks — "Truck" and "Pickup Truck" return 0, only "Pickup" works
    TRUCK: 'Pickup', TRUCKS: 'Pickup',
    PICKUP: 'Pickup', PICKUPS: 'Pickup',
    'PICK UP': 'Pickup', 'PICK-UP': 'Pickup',
    'PICKUP TRUCK': 'Pickup', 'PICKUP TRUCKS': 'Pickup',
    'PICK UP TRUCK': 'Pickup', 'PICK UP TRUCKS': 'Pickup',
    'PICK-UP TRUCK': 'Pickup', 'PICK-UP TRUCKS': 'Pickup',
    // Van family — "Van" returns 0; use specific MarketCheck variants
    VAN: 'Minivan', MINIVAN: 'Minivan', 'MINI VAN': 'Minivan',
    'CARGO VAN': 'Cargo Van',
    'PASSENGER VAN': 'Passenger Van',
  };
  return bodyTypeMap[normalized] ?? bodyType;
}

const CANONICAL_BODY_TYPES = new Set([
  'SUV', 'Sedan', 'Coupe', 'Hatchback', 'Wagon', 'Convertible',
  'Pickup', 'Minivan', 'Cargo Van', 'Passenger Van',
]);

/** True when the string is already a verified MarketCheck body_type value. */
export function isCanonicalBodyType(value: string): boolean {
  return CANONICAL_BODY_TYPES.has(value);
}

// Maps common user-facing language to MarketCheck powertrain_type API values.
// MarketCheck valid values: BEV, HEV, MHEV, PHEV, FCEV, EREV, Combustion
function normalizePowertrainType(raw: string): string {
  const s = raw.toLowerCase().trim();
  if (s === 'bev' || s === 'electric' || s === 'ev' || s === 'all-electric' || s === 'fully electric') return 'BEV';
  if (s === 'phev' || s === 'plug-in hybrid' || s === 'plug in hybrid' || s === 'plugin hybrid') return 'PHEV';
  if (s === 'hev' || s === 'hybrid') return 'HEV';
  if (s === 'mhev' || s === 'mild hybrid' || s === 'mild-hybrid') return 'MHEV';
  if (s === 'fcev' || s === 'hydrogen' || s === 'fuel cell') return 'FCEV';
  if (s === 'erev' || s === 'extended range') return 'EREV';
  if (s === 'gas' || s === 'gasoline' || s === 'petrol' || s === 'combustion' || s === 'ice') return 'Combustion';
  return raw;
}

const CANONICAL_POWERTRAINS = new Set(['BEV', 'HEV', 'MHEV', 'PHEV', 'FCEV', 'EREV', 'Combustion']);

/** True when the string is already a MarketCheck powertrain_type code. */
export function isCanonicalPowertrain(value: string): boolean {
  return CANONICAL_POWERTRAINS.has(value);
}

function clampNumber(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

// ---------------------------------------------------------------------------
// Geocoding cache (24 h TTL, shared across routes in the same serverless instance)
// ---------------------------------------------------------------------------

interface GeocodeCacheEntry {
  location: LocationData;
  timestamp: number;
}

const geocodeCache = new Map<string, GeocodeCacheEntry>();
const GEOCODE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

export function cleanupGeocodeCache(): void {
  const now = Date.now();
  for (const [key, entry] of geocodeCache.entries()) {
    if (now - entry.timestamp > GEOCODE_CACHE_TTL_MS) geocodeCache.delete(key);
  }
}

// ---------------------------------------------------------------------------
// validateAndNormalize
// ---------------------------------------------------------------------------

export function validateAndNormalize(
  filters: ParsedFilters,
  explicitFields: string[],
): NormalizeResult {
  const normalized: ParsedFilters = { ...filters };
  const apiCompatible: ApiCompatibleFilters = {};
  const parsedFields: string[] = [];
  const explicitSet = new Set(explicitFields);

  // Price
  if (explicitSet.has('minPrice') && normalized.minPrice != null) {
    normalized.minPrice = Math.max(0, normalized.minPrice);
    if (normalized.minPrice > 0) { apiCompatible.minPrice = normalized.minPrice; parsedFields.push('minPrice'); }
  } else { normalized.minPrice = undefined; }

  if (explicitSet.has('maxPrice') && normalized.maxPrice != null) {
    normalized.maxPrice = Math.max(0, normalized.maxPrice);
    if (normalized.maxPrice > 0) { apiCompatible.maxPrice = normalized.maxPrice; parsedFields.push('maxPrice'); }
  } else { normalized.maxPrice = undefined; }

  if (normalized.minPrice != null && normalized.maxPrice != null && normalized.minPrice > normalized.maxPrice) {
    [normalized.minPrice, normalized.maxPrice] = [normalized.maxPrice, normalized.minPrice];
    [apiCompatible.minPrice, apiCompatible.maxPrice] = [apiCompatible.maxPrice, apiCompatible.minPrice];
  }

  // Make / Model
  if (explicitSet.has('make') && normalized.make) {
    normalized.make = normalizeMake(normalized.make);
    apiCompatible.make = normalized.make;
    parsedFields.push('make');
  } else { normalized.make = undefined; }

  if (explicitSet.has('model') && normalized.model) {
    // Pass normalized make so BMW trim numbers can be mapped to series names
    normalized.model = normalizeModel(normalized.model, normalized.make);
    apiCompatible.model = normalized.model;
    parsedFields.push('model');
  } else { normalized.model = undefined; }

  // Year
  if (explicitSet.has('year') && normalized.year != null) {
    normalized.year = clampNumber(normalized.year, 1900, 2100);
    apiCompatible.year = normalized.year;
    parsedFields.push('year');
  } else { normalized.year = undefined; }

  if (explicitSet.has('minYear') && normalized.minYear != null) {
    normalized.minYear = clampNumber(normalized.minYear, 1900, 2100);
    apiCompatible.minYear = normalized.minYear;
    parsedFields.push('minYear');
  } else { normalized.minYear = undefined; }

  if (explicitSet.has('maxYear') && normalized.maxYear != null) {
    normalized.maxYear = clampNumber(normalized.maxYear, 1900, 2100);
    apiCompatible.maxYear = normalized.maxYear;
    parsedFields.push('maxYear');
  } else { normalized.maxYear = undefined; }

  if (normalized.minYear != null && normalized.maxYear != null && normalized.minYear > normalized.maxYear) {
    [normalized.minYear, normalized.maxYear] = [normalized.maxYear, normalized.minYear];
    [apiCompatible.minYear, apiCompatible.maxYear] = [apiCompatible.maxYear, apiCompatible.minYear];
  }

  // Condition
  if (explicitSet.has('condition') && normalized.condition && ['new', 'used', 'certified'].includes(normalized.condition)) {
    apiCompatible.condition = normalized.condition as 'new' | 'used' | 'certified';
    parsedFields.push('condition');
  } else { normalized.condition = undefined; }

  // Miles
  if (explicitSet.has('maxMiles') && normalized.maxMiles != null) {
    normalized.maxMiles = Math.max(0, normalized.maxMiles);
    if (normalized.maxMiles > 0) { apiCompatible.maxMiles = normalized.maxMiles; parsedFields.push('maxMiles'); }
  } else { normalized.maxMiles = undefined; }

  // Body type
  if (explicitSet.has('bodyType') && normalized.bodyType) {
    normalized.bodyType = normalizeBodyType(normalized.bodyType);
    apiCompatible.bodyType = normalized.bodyType;
    parsedFields.push('bodyType');
  } else { normalized.bodyType = undefined; }

  // Cosmetic / search fields
  if (explicitSet.has('exteriorColor') && normalized.exteriorColor) {
    normalized.exteriorColor = normalizeColor(normalized.exteriorColor);
    apiCompatible.exteriorColor = normalized.exteriorColor;
    parsedFields.push('exteriorColor');
  } else { normalized.exteriorColor = undefined; }

  if (explicitSet.has('interiorColor') && normalized.interiorColor) {
    normalized.interiorColor = normalizeColor(normalized.interiorColor);
    parsedFields.push('interiorColor');
  } else { normalized.interiorColor = undefined; }

  if (explicitSet.has('trim') && normalized.trim) {
    normalized.trim = normalizeModel(normalized.trim);
    apiCompatible.trim = normalized.trim;
    parsedFields.push('trim');
  } else { normalized.trim = undefined; }

  if (explicitSet.has('drivetrain') && normalized.drivetrain) {
    const drive = canonicalDrivetrain(normalized.drivetrain);
    if (drive) {
      normalized.drivetrain = drive;
      apiCompatible.drivetrain = drive;
      parsedFields.push('drivetrain');
    } else {
      normalized.drivetrain = undefined;
    }
  } else { normalized.drivetrain = undefined; }

  if (explicitSet.has('fuelType') && normalized.fuelType) {
    normalized.fuelType = normalizeModel(normalized.fuelType);
    if (normalized.fuelType.toLowerCase() === 'diesel') normalized.fuelType = 'Diesel';
    apiCompatible.fuelType = normalized.fuelType;
    parsedFields.push('fuelType');
  } else { normalized.fuelType = undefined; }

  const seatMentioned = explicitSet.has('seatingCapacity')
    || explicitSet.has('thirdRow')
    || explicitSet.has('seatingAtLeast');
  if (seatMentioned) {
    const seating = interpretSeating(normalized);
    normalized.seatingCapacity = undefined;
    normalized.thirdRow = undefined;
    normalized.seatingAtLeast = undefined;
    normalized.seatingAllowed = undefined;
    delete apiCompatible.seatingCapacity;
    delete apiCompatible.seatingAtLeast;
    delete apiCompatible.seatingAllowed;
    if (seating?.thirdRow) {
      normalized.thirdRow = true;
      apiCompatible.thirdRow = true;
      parsedFields.push('thirdRow');
    } else if (seating?.atLeast) {
      normalized.seatingCapacity = seating.minimum;
      normalized.seatingAtLeast = true;
      apiCompatible.seatingCapacity = seating.minimum;
      apiCompatible.seatingAtLeast = true;
      parsedFields.push('seatingCapacity', 'seatingAtLeast');
    } else if (seating) {
      normalized.seatingCapacity = seating.minimum;
      apiCompatible.seatingCapacity = seating.minimum;
      parsedFields.push('seatingCapacity');
      if (seating.allowed.length > 1) {
        normalized.seatingAllowed = seating.allowed;
        apiCompatible.seatingAllowed = seating.allowed;
      }
    }
  } else {
    normalized.seatingCapacity = undefined;
    normalized.thirdRow = undefined;
    normalized.seatingAtLeast = undefined;
    normalized.seatingAllowed = undefined;
  }

  if (explicitSet.has('radiusMiles') && normalized.radiusMiles != null) {
    const miles = Math.round(normalized.radiusMiles);
    if (miles >= 1 && miles <= 100) {
      normalized.radiusMiles = miles;
      apiCompatible.radiusMiles = miles;
      parsedFields.push('radiusMiles');
    } else {
      normalized.radiusMiles = undefined;
    }
  } else { normalized.radiusMiles = undefined; }

  if (explicitSet.has('powertrainType') && normalized.powertrainType) {
    normalized.powertrainType = normalizePowertrainType(normalized.powertrainType);
    apiCompatible.powertrainType = normalized.powertrainType;
    parsedFields.push('powertrainType');
  } else { normalized.powertrainType = undefined; }

  if (explicitSet.has('locationText')) parsedFields.push('locationText');

  return { filters: normalized, apiCompatibleFilters: apiCompatible, parsedFields };
}

// ---------------------------------------------------------------------------
// Shopper text sent to the model or Mapbox
// ---------------------------------------------------------------------------

const SHOPPER_EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const SHOPPER_PHONE = /(?<!\d)(?:\+?1[\s.-]?)?(?:\(\d{3}\)|\d{3})[\s.-]?\d{3}[\s.-]?\d{4}(?!\d)/g;
const SHOPPER_STREET = /\b\d{1,6}\s+(?:[A-Za-z0-9.'-]+\s+){0,5}(?:street|st|avenue|ave|road|rd|boulevard|blvd|drive|dr|lane|ln|court|ct|way|place|pl|parkway|pkwy|highway|hwy|circle|cir|terrace|ter)\b\.?/gi;

/** Emails, phone numbers, and street addresses become [redacted]. */
export function scrubShopperMessage(value: string): string {
  return value
    .replace(SHOPPER_EMAIL, '[redacted]')
    .replace(SHOPPER_PHONE, '[redacted]')
    .replace(SHOPPER_STREET, '[redacted]')
    .replace(/[^\S\n]{2,}/g, ' ')
    .trim();
}

/**
 * City, state, or ZIP for Mapbox. Street addresses, emails, and phones are removed.
 * Returns null when nothing place-like remains.
 */
export function toMapboxPlace(value: string): string | null {
  let text = value
    .replace(SHOPPER_EMAIL, ' ')
    .replace(SHOPPER_PHONE, ' ')
    .replace(SHOPPER_STREET, ' ')
    .replace(/\[redacted\]/gi, ' ');
  text = text.replace(/\s+/g, ' ').trim();
  text = text.replace(/^(?:near|in)\s+/i, '');
  text = text.replace(/^[,.\s]+|[,.\s]+$/g, '').trim();
  if (!text) return null;
  if (/^\d+\s+\S/.test(text) && !/\b\d{5}(?:-\d{4})?\b/.test(text)) return null;
  return text.slice(0, 80);
}

// ---------------------------------------------------------------------------
// geocodeLocation (Mapbox)
// ---------------------------------------------------------------------------

export async function geocodeLocation(
  locationText: string,
  options?: { signal?: AbortSignal },
): Promise<LocationData | null> {
  const normalizedText = locationText.trim().toLowerCase();

  const cached = geocodeCache.get(normalizedText);
  if (cached && Date.now() - cached.timestamp < GEOCODE_CACHE_TTL_MS) {
    return cached.location;
  }

  let cleanLocation = locationText.trim();
  if (cleanLocation.toLowerCase().startsWith('near ')) cleanLocation = cleanLocation.substring(5).trim();
  if (!cleanLocation) return null;

  try {
    const mapboxToken = process.env.MAPBOX_ACCESS_TOKEN;
    if (!mapboxToken) {
      console.warn('[parse-inventory-query] MAPBOX_ACCESS_TOKEN not set, skipping geocoding');
      return null;
    }

    const geocodeUrl = `https://api.mapbox.com/geocoding/v5/mapbox.places/${encodeURIComponent(cleanLocation)}.json?access_token=${mapboxToken}&limit=1`;
    const response = await fetch(geocodeUrl, options?.signal ? { signal: options.signal } : undefined);
    if (!response.ok) return null;

    const data = await response.json() as { features?: Array<{ center: [number, number] }> };
    if (data.features && data.features.length > 0) {
      const [lng, lat] = data.features[0].center;
      const location: LocationData = { raw: locationText, lat, lng, source: 'geocode' };
      geocodeCache.set(normalizedText, { location, timestamp: Date.now() });
      return location;
    }
    return null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// parseQueryWithOpenAI
// ---------------------------------------------------------------------------

const FILTER_FIELDS = [
  'minPrice', 'maxPrice', 'make', 'model', 'year', 'minYear', 'maxYear', 'condition', 'maxMiles',
  'bodyType', 'exteriorColor', 'interiorColor', 'trim', 'drivetrain', 'fuelType', 'seatingCapacity',
  'thirdRow', 'radiusMiles', 'powertrainType', 'locationText',
] as const;

function nullableType(type: 'string' | 'number', description: string): Record<string, unknown> {
  return { type: [type, 'null'], description };
}

function nullableStringList(description: string): Record<string, unknown> {
  return {
    type: ['array', 'null'],
    items: { type: 'string' },
    description,
  };
}

/** Strict structured-output schema. `nullable` is rejected by the current API. */
export const VEHICLE_FILTER_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  properties: {
    filters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        minPrice: nullableType('number', 'Minimum price in USD. Return null if not mentioned.'),
        maxPrice: nullableType('number', 'Maximum price in USD. Return null if not mentioned.'),
        make: nullableStringList('Every vehicle make the shopper named, in order. One make is a one-item array. Return null if not mentioned.'),
        model: nullableStringList('Every vehicle model the shopper named, in order. One model is a one-item array. Return null if not mentioned.'),
        year: nullableType('number', 'Exact year. Return null if not mentioned.'),
        minYear: nullableType('number', 'Minimum year in a range. Return null if not mentioned.'),
        maxYear: nullableType('number', 'Maximum year in a range. Return null if not mentioned.'),
        condition: {
          anyOf: [
            { type: 'string', enum: ['new', 'used', 'certified'] },
            { type: 'null' },
          ],
          description: 'Vehicle condition. Return null if not mentioned.',
        },
        maxMiles: nullableType('number', 'Maximum mileage. Return null if not mentioned.'),
        bodyType: nullableType('string', 'Body type. Use SUV, Sedan, Pickup, Coupe, Hatchback, or Minivan. A pickup or truck is Pickup. Return null if not mentioned.'),
        exteriorColor: nullableType('string', 'Exterior color. Return null if not mentioned.'),
        interiorColor: nullableType('string', 'Interior color. Return null if not mentioned.'),
        trim: nullableType('string', 'Trim level. Return null if not mentioned.'),
        drivetrain: nullableType('string', 'Drivetrain (AWD, FWD, etc.). Return null if not mentioned.'),
        fuelType: nullableType('string', 'Fuel type (electric, hybrid, diesel). Return null if not mentioned.'),
        seatingCapacity: nullableType('number', 'Exact seat count. Return null if not mentioned. Return null for a third row, "7 or 8 seats", or "7+".'),
        thirdRow: {
          anyOf: [{ type: 'boolean' }, { type: 'null' }],
          description: 'True when the shopper asked for a third row without an exact seat count. Return null otherwise.',
        },
        radiusMiles: nullableType('number', 'Search radius in miles, from "within 10 miles" or "10 mile radius". Return null if not mentioned. Do not use this for mileage.'),
        powertrainType: nullableType('string', 'Powertrain. Map electric/EV to BEV, hybrid to HEV, plug-in hybrid to PHEV, gas to Combustion. Return null if not mentioned.'),
        locationText: nullableType('string', 'Location from query (city, ZIP). Return null if not mentioned.'),
      },
      required: [...FILTER_FIELDS],
    },
    explicitFields: {
      type: 'array',
      items: { type: 'string', enum: [...FILTER_FIELDS] },
      description: 'Fields explicitly mentioned by the user. Empty array if no constraints.',
    },
  },
  required: ['filters', 'explicitFields'],
};

const SYSTEM_PROMPT = `You are a vehicle search query parser. Extract structured filter information from natural language queries about vehicle inventory.

CRITICAL: Return TWO outputs:
1. filters: All filter fields (nullable) - populate only fields explicitly mentioned, set others to null
2. explicitFields: Array of field names that the user EXPLICITLY mentioned

Rules for filters:
- Only extract information that is EXPLICITLY mentioned in the query
- Do NOT infer or assume values
- For prices: "$40k" -> 40000, "under $50000" -> maxPrice: 50000
- For years: "2023 or newer" -> minYear: 2023. "older than 2020" -> maxYear: 2019
- For condition: "new" -> "new", "used" -> "used", "certified" or "CPO" -> "certified"
- For miles: "under 50k miles" -> maxMiles: 50000. "within 10 miles" or "10 mile radius" is radiusMiles, not mileage.
- For drivetrain: "AWD" or "all-wheel drive" -> "AWD", "4WD" or "4x4" -> "4WD", "FWD" -> "FWD", "RWD" -> "RWD"
- For exteriorColor: "white" -> "White". "all colors" or "any color" means the shopper cleared the color, so return null.
- For thirdRow: "third row", "3rd row", "7 or 8 seats", or "7,8 seats" -> true and seatingCapacity null. "7-seat" is seatingCapacity 7 and thirdRow null. "7+" is seatingCapacity 7 and thirdRow null.
- For make and model: return every named value as an array, in the shopper's order. "Honda and Toyota" or "Honda or Toyota" or "Hondas, Toyotas" -> make ["Honda", "Toyota"]. "CR-V or RAV4" -> model ["CR-V", "RAV4"]. One name is a one-item array. Return null when that name is absent.
- For body types: Use SUV, Sedan, Pickup, Coupe, Hatchback, or Minivan. A pickup or truck is Pickup, never Truck.
- For seatingCapacity: Extract one exact number from "7-seat", "seats 8", "fits 6 people", "8-passenger". "7+" is that number. Do not return a list.
- For powertrainType: "electric"/"EV"/"all-electric" -> "BEV", "hybrid" -> "HEV", "plug-in hybrid"/"PHEV" -> "PHEV", "gas"/"gasoline" -> "Combustion"
- For locations: Extract from phrases like "in Rock Hill, SC", "near Charlotte", "90210"
- Return null for any field not mentioned

Rules for explicitFields:
- ONLY list field names the user EXPLICITLY mentioned
- "cars near Rock Hill" → ["locationText"]
- "under $30k" → ["maxPrice"]
- "new SUVs" → ["condition", "bodyType"]
- "7-seat hybrid" → ["seatingCapacity", "powertrainType"]
- "just show me cars" → []`;

class SchemaParseError extends Error {
  readonly code = 'schema_parse_failed';

  constructor() {
    super('schema_parse_failed');
    this.name = 'SchemaParseError';
  }
}

function namedList(field: unknown): string | undefined {
  const parts = Array.isArray(field) ? field : [field];
  const names = parts
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter(Boolean);
  if (names.length === 0) return undefined;
  return joinSearchValues(names);
}

function definedFilters(value: unknown): ParsedFilters | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const filters: ParsedFilters = {};
  for (const [key, field] of Object.entries(value as Record<string, unknown>)) {
    if (field == null || field === '') continue;
    if (key === 'make' || key === 'model') {
      const named = namedList(field);
      if (!named) continue;
      filters[key] = named;
      continue;
    }
    if (key === 'thirdRow') {
      if (field === true) filters.thirdRow = true;
      continue;
    }
    if (key === 'radiusMiles') {
      if (typeof field === 'number' && Number.isFinite(field) && field > 0) {
        filters.radiusMiles = Math.round(field);
      }
      continue;
    }
    filters[key as keyof ParsedFilters] = field as never;
  }
  return filters;
}

export async function parseQueryWithOpenAI(
  query: string,
  options?: {
    signal?: AbortSignal;
    /** Ask sets this. Chat-search omits it and the request stays uncapped. */
    maxTokens?: number;
    client?: OpenAI;
    model?: string;
    /** Ask rethrows so a 401 can try the next provider. Chat-search keeps the wrapped error. */
    preserveError?: boolean;
  },
): Promise<ParseOpenAIResult> {
  const openai = options?.client ?? createShopperOpenAIClient();
  const model = options?.model ?? shopperOpenAIModel();

  try {
    const content = await completeShopperText(openai, {
      model,
      instructions: SYSTEM_PROMPT,
      user: query,
      ...(options?.maxTokens ? { maxOutputTokens: options.maxTokens } : {}),
      schema: { name: 'vehicle_filters', schema: VEHICLE_FILTER_SCHEMA },
      signal: options?.signal,
    });
    let parsed: { filters?: unknown; explicitFields?: unknown } | null = null;
    if (content) {
      try {
        parsed = JSON.parse(content) as { filters?: unknown; explicitFields?: unknown };
      } catch {
        parsed = null;
      }
    }
    const filters = definedFilters(parsed?.filters);
    if (!filters || !Array.isArray(parsed?.explicitFields)) throw new SchemaParseError();
    const explicitFields = parsed.explicitFields.filter((field): field is string => {
      return typeof field === 'string' && FILTER_FIELDS.includes(field as typeof FILTER_FIELDS[number])
        && filters[field as keyof ParsedFilters] != null;
    });
    const confidence = explicitFields.length > 0 ? Math.min(0.95, 0.5 + explicitFields.length * 0.1) : 0.3;
    return { filters, explicitFields, confidence };
  } catch (error) {
    if (options?.preserveError) throw error;
    throw new Error('Failed to parse query with OpenAI');
  }
}
