/**
 * Deterministic shopper-ask parse.
 *
 * Safety net for the OpenAI parse. It fills fields the model omitted and
 * covers a missing key or a failed call. It does not call a network API.
 * City and ZIP text is geocoded later by geocodeLocation.
 */

import type { ParsedFilters, ParseOpenAIResult } from './parse-inventory-query';
import {
  canonicalBodyType,
  canonicalDrivetrain,
  canonicalExteriorColor,
  parseQueryWithOpenAI,
  scrubShopperMessage,
  toMapboxPlace,
} from './parse-inventory-query';
import { seatingFromText } from './seating';
import { logParserFallback } from './shopper-openai';
import {
  joinSearchValues,
  matchVehicle,
  sameCatalogMake,
  sameCatalogModel,
} from './vehicle-lexicon';
import {
  ASK_PARSE_MAX_TOKENS,
  callAskModel,
  type AskModelContext,
  type AskModelResult,
} from '../shopper/ask-model';

const STATE_ABBR: Record<string, string> = {
  alabama: 'AL',
  alaska: 'AK',
  arizona: 'AZ',
  arkansas: 'AR',
  california: 'CA',
  colorado: 'CO',
  connecticut: 'CT',
  delaware: 'DE',
  'district of columbia': 'DC',
  florida: 'FL',
  georgia: 'GA',
  hawaii: 'HI',
  idaho: 'ID',
  illinois: 'IL',
  indiana: 'IN',
  iowa: 'IA',
  kansas: 'KS',
  kentucky: 'KY',
  louisiana: 'LA',
  maine: 'ME',
  maryland: 'MD',
  massachusetts: 'MA',
  michigan: 'MI',
  minnesota: 'MN',
  mississippi: 'MS',
  missouri: 'MO',
  montana: 'MT',
  nebraska: 'NE',
  nevada: 'NV',
  'new hampshire': 'NH',
  'new jersey': 'NJ',
  'new mexico': 'NM',
  'new york': 'NY',
  'north carolina': 'NC',
  'north dakota': 'ND',
  ohio: 'OH',
  oklahoma: 'OK',
  oregon: 'OR',
  pennsylvania: 'PA',
  'rhode island': 'RI',
  'south carolina': 'SC',
  'south dakota': 'SD',
  tennessee: 'TN',
  texas: 'TX',
  utah: 'UT',
  vermont: 'VT',
  virginia: 'VA',
  washington: 'WA',
  'west virginia': 'WV',
  wisconsin: 'WI',
  wyoming: 'WY',
  al: 'AL',
  ak: 'AK',
  az: 'AZ',
  ar: 'AR',
  ca: 'CA',
  co: 'CO',
  ct: 'CT',
  de: 'DE',
  dc: 'DC',
  fl: 'FL',
  ga: 'GA',
  hi: 'HI',
  id: 'ID',
  il: 'IL',
  in: 'IN',
  ia: 'IA',
  ks: 'KS',
  ky: 'KY',
  la: 'LA',
  me: 'ME',
  md: 'MD',
  ma: 'MA',
  mi: 'MI',
  mn: 'MN',
  ms: 'MS',
  mo: 'MO',
  mt: 'MT',
  ne: 'NE',
  nv: 'NV',
  nh: 'NH',
  nj: 'NJ',
  nm: 'NM',
  ny: 'NY',
  nc: 'NC',
  nd: 'ND',
  oh: 'OH',
  ok: 'OK',
  or: 'OR',
  pa: 'PA',
  ri: 'RI',
  sc: 'SC',
  sd: 'SD',
  tn: 'TN',
  tx: 'TX',
  ut: 'UT',
  vt: 'VT',
  va: 'VA',
  wa: 'WA',
  wv: 'WV',
  wi: 'WI',
  wy: 'WY',
};

const STATE_ALTERNATION = Object.keys(STATE_ABBR)
  .sort((left, right) => right.length - left.length)
  .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  .join('|');

const CITY_STATE = new RegExp(
  `\\b(?:in|near)\\s+([a-z][a-z.'-]*(?:\\s+[a-z][a-z.'-]*){0,3})\\s*,?\\s+(${STATE_ALTERNATION})\\b`,
  'i',
);

const NEAR_ZIP = /\bnear\s+(\d{5})(?:-\d{4})?\b/i;

const OF_CITY = new RegExp(
  `\\b(?:within|inside)\\s+\\d{1,3}\\s*(?:miles|mi)\\s+of\\s+([a-z][a-z.'-]*(?:\\s+[a-z][a-z.'-]*){0,3})\\s*,?\\s+(${STATE_ALTERNATION})\\b`,
  'i',
);

const OF_ZIP = /\b(?:within|inside)\s+\d{1,3}\s*(?:miles|mi)\s+of\s+(\d{5})(?:-\d{4})?\b/i;

/** "Show me all colors" drops a carried exterior color. It is not a color name. */
export function messageClearsExteriorColor(message: string): boolean {
  return /\b(?:any|all|every|no|whatever)\s+colou?rs?\b/i.test(message)
    || /\b(?:no|without)\s+(?:a\s+)?colou?r\s+(?:filter|preference)\b/i.test(message);
}

function parseColor(text: string): string | undefined {
  if (messageClearsExteriorColor(text)) return undefined;
  const match = /\b(white|black|red|blue|silver|gr[ae]y|green|brown|beige|orange|yellow|purple|gold|tan)\b/i.exec(text);
  if (!match?.[1]) return undefined;
  return canonicalExteriorColor(match[1]);
}

function parseDrivetrain(text: string): string | undefined {
  if (/\ball[\s-]?wheel(?:\s+drive)?\b|\bawd\b/i.test(text)) return 'AWD';
  if (/\b4\s?wd\b|\b4x4\b|\bfour[\s-]?wheel(?:\s+drive)?\b/i.test(text)) return '4WD';
  if (/\bfront[\s-]?wheel(?:\s+drive)?\b|\bfwd\b/i.test(text)) return 'FWD';
  if (/\brear[\s-]?wheel(?:\s+drive)?\b|\brwd\b/i.test(text)) return 'RWD';
  return undefined;
}

function parseRadius(text: string): number | undefined {
  const patterns = [
    /\b(?:within|inside)\s+(\d{1,3})\s*(?:miles|mi)\b/i,
    /\b(\d{1,3})\s*[- ]?mile\s+radius\b/i,
    /\bradius(?:\s+of)?\s+(\d{1,3})\s*(?:miles|mi)?\b/i,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (!match?.[1]) continue;
    const miles = Number(match[1]);
    if (miles >= 1 && miles <= 100) return miles;
  }
  return undefined;
}

function titleCase(value: string): string {
  return value
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(' ');
}

function moneyAmount(raw: string, kilo: string | undefined): number | undefined {
  let amount = Number(raw.replace(/,/g, ''));
  if (!Number.isFinite(amount) || amount <= 0) return undefined;
  if (kilo) amount *= 1000;
  amount = Math.round(amount);
  if (amount <= 0 || amount > 500_000) return undefined;
  return amount;
}

function parseMiles(text: string): { maxMiles?: number; masked: string } {
  const pattern = /\b(?:under|below|less than|at most|up to|max(?:imum)?)\s+\$?\s*(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)(\s*[kK])?\s*(?:miles|mi)\b/gi;
  let maxMiles: number | undefined;
  const masked = text.replace(pattern, (full, raw: string, kilo?: string) => {
    if (maxMiles == null) {
      const amount = moneyAmount(raw, kilo);
      if (amount != null && amount <= 400_000) maxMiles = amount;
    }
    return ' '.repeat(full.length);
  });
  return { maxMiles, masked };
}

function parsePrices(text: string): { minPrice?: number; maxPrice?: number } {
  const between = /\bbetween\s+\$?\s*(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)(\s*[kK])?\s+and\s+\$?\s*(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)(\s*[kK])?\b/i.exec(text);
  if (between) {
    const low = moneyAmount(between[1] ?? '', between[2]);
    const high = moneyAmount(between[3] ?? '', between[4]);
    if (low != null && high != null) {
      return low <= high
        ? { minPrice: low, maxPrice: high }
        : { minPrice: high, maxPrice: low };
    }
  }
  const pattern = /(?:\b(under|below|less than|over|above|more than|at least|no less than|minimum|min|starting at|from)\s+)?\$?\s*(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)(\s*[kK])?\b/gi;
  let minPrice: number | undefined;
  let maxPrice: number | undefined;
  for (const match of text.matchAll(pattern)) {
    const direction = match[1]?.toLowerCase();
    const raw = match[2] ?? '';
    const kilo = match[3];
    const index = match.index ?? 0;
    const prefix = text.slice(Math.max(0, index - 16), index);
    const suffix = text.slice(index + (match[0]?.length ?? 0), index + (match[0]?.length ?? 0) + 12);
    if (/^\d{5}$/.test(raw) && /(?:\bnear|\bin)\s+$/i.test(prefix)) continue;
    // lb/miles/mpg/hp/seats/ft/inches are measurements, never a budget.
    if (/^\s*(?:lbs?|pounds?|miles?|mi|mpg|hp|seats?|ft|feet|foot|inches|inch)\b/i.test(suffix)) continue;
    const hasMoneyMark = Boolean(kilo) || raw.includes(',') || (match[0] ?? '').includes('$');
    if (!hasMoneyMark && !direction) continue;
    const amount = moneyAmount(raw, kilo);
    if (amount == null) continue;
    if (amount >= 1900 && amount <= 2035 && !kilo && !(match[0] ?? '').includes('$')) continue;
    const isMin = direction === 'over' || direction === 'above' || direction === 'more than'
      || direction === 'at least' || direction === 'no less than' || direction === 'minimum'
      || direction === 'min' || direction === 'starting at' || direction === 'from';
    if (isMin) {
      if (minPrice == null) minPrice = amount;
    } else if (maxPrice == null) {
      maxPrice = amount;
    }
  }
  return { minPrice, maxPrice };
}

function parseYears(text: string): { year?: number; minYear?: number; maxYear?: number } {
  const range = text.match(/\b((?:19|20)\d{2})\s*(?:[-–]|to)\s*((?:19|20)\d{2})\b/i);
  if (range) {
    let minYear = Number(range[1]);
    let maxYear = Number(range[2]);
    if (minYear > maxYear) [minYear, maxYear] = [maxYear, minYear];
    return { minYear, maxYear };
  }
  const plus = text.match(/\b((?:19|20)\d{2})\s*\+/);
  if (plus) return { minYear: Number(plus[1]) };
  const orNewer = text.match(/\b((?:19|20)\d{2})\s+or\s+(?:newer|later)\b/i);
  if (orNewer) return { minYear: Number(orNewer[1]) };
  const newerThan = text.match(/\b(?:newer|later)\s+than\s+((?:19|20)\d{2})\b/i);
  if (newerThan) return { minYear: Number(newerThan[1]) + 1 };
  const olderThan = text.match(/\b(?:older|earlier)\s+than\s+((?:19|20)\d{2})\b/i);
  if (olderThan) return { maxYear: Number(olderThan[1]) - 1 };
  const orOlder = text.match(/\b((?:19|20)\d{2})\s+or\s+(?:older|earlier)\b/i);
  if (orOlder) return { maxYear: Number(orOlder[1]) };
  const exact = text.match(/\b((?:19|20)\d{2})\b/);
  if (exact) return { year: Number(exact[1]) };
  return {};
}

function parseBody(text: string): string | undefined {
  if (/\bcargo\s+vans?\b/i.test(text)) return 'Cargo Van';
  if (/\bpassenger\s+vans?\b/i.test(text)) return 'Passenger Van';
  if (/\bmini[\s-]?vans?\b/i.test(text)) return 'Minivan';
  if (/\bconvertibles?\b|\bcabriolets?\b|\broadsters?\b/i.test(text)) return 'Convertible';
  if (/\bcoupes?\b/i.test(text)) return 'Coupe';
  if (/\bsedans?\b/i.test(text)) return 'Sedan';
  if (/\bwagons?\b/i.test(text)) return 'Wagon';
  if (/\bsport\s+utilit(?:y|ies)\b|\b(?:suvs?|crossovers?|cuvs?)\b/i.test(text)) return 'SUV';
  if (/\bpick[\s-]?ups?(?:\s+trucks?)?\b|\btrucks?\b/i.test(text)) return 'Pickup';
  if (/\bvans?\b/i.test(text)) return 'Minivan';
  return undefined;
}

function parseFuel(text: string): { powertrainType?: string; fuelType?: string } {
  if (/\bplug[\s-]?in\s+hybrids?\b|\bphevs?\b/i.test(text)) return { powertrainType: 'PHEV' };
  if (/\bhybrids?\b/i.test(text)) return { powertrainType: 'HEV' };
  if (/\belectric\b|\bevs?\b|\bbevs?\b|\ball[\s-]?electric\b/i.test(text)) return { powertrainType: 'BEV' };
  if (/\bdiesels?\b/i.test(text)) return { fuelType: 'Diesel' };
  return {};
}

function parseCondition(text: string): ParsedFilters['condition'] | undefined {
  if (/\b(?:certified|cpo)\b/i.test(text) || /pre[-\s]?owned/i.test(text)) return 'certified';
  if (/\bused\b(?!\s+to\b)/i.test(text)) return 'used';
  if (/\bnew\b(?!\s+(?:york|jersey|mexico|hampshire|orleans|england|zealand)\b)/i.test(text)) return 'new';
  return undefined;
}

function parseLocation(text: string): string | undefined {
  const ofCity = OF_CITY.exec(text);
  if (ofCity?.[1] && ofCity[2]) {
    const abbr = STATE_ABBR[ofCity[2].toLowerCase()];
    if (abbr) return `${titleCase(ofCity[1])}, ${abbr}`;
  }
  const ofZip = OF_ZIP.exec(text);
  if (ofZip?.[1]) return ofZip[1];
  const city = CITY_STATE.exec(text);
  if (city?.[1] && city[2]) {
    const abbr = STATE_ABBR[city[2].toLowerCase()];
    if (abbr) return `${titleCase(city[1])}, ${abbr}`;
  }
  const zip = NEAR_ZIP.exec(text);
  if (zip?.[1]) return zip[1];
  return undefined;
}

function putFilter(filters: ParsedFilters, explicitFields: string[], key: keyof ParsedFilters, value: string | number | undefined) {
  if (value == null || value === '') return;
  filters[key] = value as never;
  explicitFields.push(key);
}

export function deterministicParse(message: string): ParseOpenAIResult {
  const text = message.trim();
  const filters: ParsedFilters = {};
  const explicitFields: string[] = [];

  const vehicle = matchVehicle(text);
  if (vehicle) {
    putFilter(filters, explicitFields, 'make', vehicle.make);
    putFilter(filters, explicitFields, 'model', vehicle.model);
    putFilter(filters, explicitFields, 'trim', vehicle.trim);
    putFilter(filters, explicitFields, 'bodyType', vehicle.bodyType);
  }

  const body = parseBody(text);
  if (body) {
    filters.bodyType = body;
    if (!explicitFields.includes('bodyType')) explicitFields.push('bodyType');
  }

  const condition = parseCondition(text);
  putFilter(filters, explicitFields, 'condition', condition);

  const fuel = parseFuel(text);
  putFilter(filters, explicitFields, 'powertrainType', fuel.powertrainType);
  putFilter(filters, explicitFields, 'fuelType', fuel.fuelType);

  const drive = canonicalDrivetrain(parseDrivetrain(text) ?? '');
  putFilter(filters, explicitFields, 'drivetrain', drive);

  putFilter(filters, explicitFields, 'exteriorColor', parseColor(text));

  const seating = seatingFromText(text);
  if (seating?.thirdRow) {
    filters.thirdRow = true;
    explicitFields.push('thirdRow');
  } else if (seating?.atLeast) {
    putFilter(filters, explicitFields, 'seatingCapacity', seating.minimum);
    filters.seatingAtLeast = true;
    explicitFields.push('seatingAtLeast');
  } else if (seating) {
    putFilter(filters, explicitFields, 'seatingCapacity', seating.minimum);
    if (seating.allowed.length > 1) filters.seatingAllowed = seating.allowed;
  }

  putFilter(filters, explicitFields, 'radiusMiles', parseRadius(text));

  const years = parseYears(text);
  putFilter(filters, explicitFields, 'year', years.year);
  putFilter(filters, explicitFields, 'minYear', years.minYear);
  putFilter(filters, explicitFields, 'maxYear', years.maxYear);

  const miles = parseMiles(text);
  putFilter(filters, explicitFields, 'maxMiles', miles.maxMiles);

  const prices = parsePrices(miles.masked);
  putFilter(filters, explicitFields, 'minPrice', prices.minPrice);
  putFilter(filters, explicitFields, 'maxPrice', prices.maxPrice);

  putFilter(filters, explicitFields, 'locationText', parseLocation(text));

  const confidence = explicitFields.length > 0
    ? Math.min(0.9, 0.4 + explicitFields.length * 0.1)
    : 0;
  return { filters, explicitFields, confidence };
}

/** True when the text names a make, model, or body. Price, miles, year, and color do not count. */
export function askTextNamesVehicle(message: string): boolean {
  const parsed = deterministicParse(message);
  return Boolean(parsed.filters.make || parsed.filters.model || parsed.filters.bodyType);
}

/** True when the text names a catalog make or model. A body word alone does not. */
export function askTextNamesMakeOrModel(message: string): boolean {
  const parsed = deterministicParse(message);
  return Boolean(parsed.filters.make || parsed.filters.model);
}

const UNIT_AMOUNT = /(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)(\s*[kK])?\s*(?:lbs?|pounds?|miles?|mi|mpg|hp|seats?|ft|feet|foot|inches|inch)\b/gi;
const ODOMETER_CAP = /\b(?:under|below|less than|at most|up to|max(?:imum)?)\s+\$?\s*[\d,.]+\s*(?:k\s*)?(?:miles|mi)\b/i;
const STATED_PRICE = /\$\s*\d|\d\s*[kK]\b/i;

/** A dollar sign, a "25k" figure, or a parsed floor/ceiling such as "at least 37610". */
export function messageStatesPrice(message: string): boolean {
  if (STATED_PRICE.test(message)) return true;
  const prices = parsePrices(message);
  return prices.minPrice != null || prices.maxPrice != null;
}

/** "under 60,000 miles" is an odometer cap. "commute 60 miles" is not. */
export function messageStatesOdometer(message: string): boolean {
  return ODOMETER_CAP.test(message);
}

/**
 * A model may still copy a tow rating or a commute into maxPrice or maxMiles
 * after the deterministic parse skipped it. Drop those amounts.
 */
export function stripAskUnitAmounts(message: string, parsed: ParseOpenAIResult): ParseOpenAIResult {
  const filters = { ...parsed.filters };
  const explicit = new Set(parsed.explicitFields);
  const banned = new Set<number>();
  for (const match of message.matchAll(UNIT_AMOUNT)) {
    const amount = moneyAmount(match[1] ?? '', match[2]);
    if (amount != null) banned.add(amount);
  }
  const height = /\b(\d{1,2})\s*'\s*(\d{1,2})\b/.exec(message);
  if (height) {
    const feet = Number(height[1]);
    const inches = Number(height[2]);
    banned.add(feet);
    banned.add(inches);
    if (Number.isFinite(feet) && Number.isFinite(inches)) {
      banned.add(feet * 12 + inches);
      banned.add(Number(`${height[1]}${height[2]}`));
    }
  }
  for (const key of ['minPrice', 'maxPrice'] as const) {
    const value = filters[key];
    if (typeof value === 'number' && banned.has(value)) {
      delete filters[key];
      explicit.delete(key);
    }
  }
  if (!messageStatesOdometer(message) && typeof filters.maxMiles === 'number' && banned.has(filters.maxMiles)) {
    delete filters.maxMiles;
    explicit.delete('maxMiles');
  }
  if (height && typeof filters.seatingCapacity === 'number' && banned.has(filters.seatingCapacity)) {
    delete filters.seatingCapacity;
    explicit.delete('seatingCapacity');
  }
  return { ...parsed, filters, explicitFields: [...explicit] };
}

function llmHas(filters: ParsedFilters, explicit: Set<string>, field: string): boolean {
  if (!explicit.has(field)) return false;
  const value = filters[field as keyof ParsedFilters];
  return value != null && value !== '';
}

/** "and Toyota" or "Toyotas too" adds a name. "Show me a Honda" replaces it. */
export function askMessageAddsVehicle(message: string): boolean {
  const trimmed = message.trim();
  if (/^(?:and|or|also|plus|including|include|add|what about)\b/i.test(trimmed)) {
    if (/^(?:or|and)\s+(?:newer|later|older|earlier)\b/i.test(trimmed)) return false;
    return true;
  }
  return /(?:\btoo\b|\bas well\b)\s*[.!?]*$/i.test(trimmed);
}

function expandVehicleNames(value: string): string[] {
  return value
    .split(/\s*(?:,|&|\band\b|\bor\b)\s*/i)
    .map((part) => part.trim())
    .filter(Boolean);
}

function nameMatches(field: 'make' | 'model', left: string, right: string, make?: string): boolean {
  return field === 'make' ? sameCatalogMake(left, right) : sameCatalogModel(left, right, make);
}

function sameNameList(field: 'make' | 'model', left: string[], right: string[], make?: string): boolean {
  if (left.length !== right.length || left.length === 0) return false;
  const used = new Set<number>();
  return left.every((name) => {
    const index = right.findIndex((other, item) => !used.has(item) && nameMatches(field, name, other, make));
    if (index < 0) return false;
    used.add(index);
    return true;
  });
}

function unionVehicleNames(field: 'make' | 'model', fromText: string[], fromModel: string[], make?: string): string {
  const names = [...fromText];
  for (const name of fromModel) {
    if (names.some((have) => nameMatches(field, have, name, make))) continue;
    names.push(name);
  }
  return joinSearchValues(names);
}

/**
 * OpenAI is the primary parse. Deterministic fields fill gaps and cover a
 * failed model. One make or model is replaced when the text plainly names a
 * different vehicle. A list is never trimmed: every make or model from either
 * parser stays.
 */
export function mergeAskParses(
  deterministic: ParseOpenAIResult,
  llm: ParseOpenAIResult | null,
  options?: { provider?: string },
): ParseOpenAIResult | null {
  if (!llm && deterministic.explicitFields.length === 0) return null;
  if (!llm) return deterministic;

  const filters: ParsedFilters = { ...llm.filters };
  const explicit = new Set(llm.explicitFields);
  const conflicts: string[] = [];
  for (const field of deterministic.explicitFields) {
    const key = field as keyof ParsedFilters;
    const value = deterministic.filters[key];
    if (value == null || value === '') continue;
    if (field === 'bodyType') {
      // MarketCheck searches "Pickup", not "Truck" or "cars". A model body
      // that is not that word used to block this fill and then fail the
      // Discover allowlist, so the body named in the text wins.
      filters.bodyType = canonicalBodyType(String(value));
      explicit.add('bodyType');
      continue;
    }
    if (
      field === 'exteriorColor'
      || field === 'drivetrain'
      || field === 'seatingCapacity'
      || field === 'seatingAtLeast'
      || field === 'radiusMiles'
      || field === 'thirdRow'
      || field === 'condition'
      || field === 'maxMiles'
      || field === 'year'
      || field === 'minYear'
      || field === 'maxYear'
      || field === 'fuelType'
      || field === 'powertrainType'
      || field === 'trim'
    ) {
      // The shopper's words name these. A model value does not replace them.
      filters[key] = value as never;
      explicit.add(field);
      continue;
    }
    if (field === 'make' || field === 'model') {
      const fromText = expandVehicleNames(String(value));
      const fromModel = llmHas(filters, explicit, field) ? expandVehicleNames(String(filters[key] ?? '')) : [];
      const makeForModel = field === 'model' ? String(filters.make ?? value) : undefined;
      if (fromModel.length === 0) {
        filters[key] = joinSearchValues(fromText) as never;
        explicit.add(field);
        continue;
      }
      if (sameNameList(field, fromText, fromModel, makeForModel)) {
        filters[key] = joinSearchValues(fromText) as never;
        explicit.add(field);
        continue;
      }
      // The prod failure: the text parse kept Honda, the model had Honda and
      // Toyota, and this branch used to replace the list with Honda.
      if (fromText.length > 1 || fromModel.length > 1) {
        filters[key] = unionVehicleNames(field, fromText, fromModel, makeForModel) as never;
        explicit.add(field);
        continue;
      }
      filters[key] = joinSearchValues(fromText) as never;
      explicit.add(field);
      conflicts.push(field);
      continue;
    }
    if (!llmHas(filters, explicit, field)) {
      filters[key] = value as never;
      explicit.add(field);
      continue;
    }
  }
  if (conflicts.length > 0) {
    console.warn(JSON.stringify({
      event: 'ask_parse_conflict',
      provider: options?.provider ?? 'openai',
      fields: conflicts,
    }));
  }
  if (typeof filters.bodyType === 'string' && filters.bodyType.trim()) {
    filters.bodyType = canonicalBodyType(filters.bodyType);
  }
  if (filters.seatingAtLeast === true && typeof filters.seatingCapacity === 'number') {
    delete filters.thirdRow;
    delete filters.seatingAllowed;
    explicit.delete('thirdRow');
  } else if (filters.thirdRow === true) {
    delete filters.seatingCapacity;
    delete filters.seatingAtLeast;
    delete filters.seatingAllowed;
    explicit.delete('seatingCapacity');
    explicit.delete('seatingAtLeast');
  } else if (
    Array.isArray(deterministic.filters.seatingAllowed)
    && deterministic.filters.seatingAllowed.length > 1
  ) {
    filters.seatingAllowed = [...deterministic.filters.seatingAllowed];
  } else {
    delete filters.seatingAllowed;
  }
  if (explicit.size === 0) return null;
  return {
    filters,
    explicitFields: [...explicit],
    confidence: Math.max(llm.confidence, deterministic.confidence),
  };
}

/**
 * OpenAI is the primary parse. Deterministic fields fill gaps. A failed or
 * missing model keeps the deterministic parse.
 */
export async function parseAskQuery(
  message: string,
  options: {
    env?: Record<string, string | undefined>;
    parseWithModel?: (message: string) => Promise<ParseOpenAIResult>;
    askModel?: <T>(
      env: Record<string, string | undefined>,
      run: (ctx: AskModelContext) => Promise<T>,
    ) => Promise<AskModelResult<T>>;
    onProvider?: (provider: 'gateway' | 'openai' | 'parser') => void;
  } = {},
): Promise<ParseOpenAIResult | null> {
  const deterministic = deterministicParse(message);
  const env = options.env ?? process.env;
  const forModel = scrubShopperMessage(message);
  if (options.parseWithModel) {
    try {
      const llm = await options.parseWithModel(forModel);
      return stripAskUnitAmounts(
        message,
        placeSafeParse(mergeAskParses(deterministic, llm, { provider: 'openai' })) ?? deterministic,
      );
    } catch {
      options.onProvider?.('parser');
      logParserFallback('parse_failed');
      return stripAskUnitAmounts(message, placeSafeParse(mergeAskParses(deterministic, null)) ?? deterministic);
    }
  }

  const askModel = options.askModel ?? callAskModel;
  const called = await askModel(env, (ctx) => parseQueryWithOpenAI(forModel, {
    signal: ctx.signal,
    maxTokens: ASK_PARSE_MAX_TOKENS,
    client: ctx.client,
    model: ctx.model,
    preserveError: true,
  }));
  if (!called.ok) {
    options.onProvider?.('parser');
    logParserFallback(called.reason === 'unavailable' ? 'llm_unavailable' : 'parse_failed');
    return stripAskUnitAmounts(message, placeSafeParse(mergeAskParses(deterministic, null)) ?? deterministic);
  }
  options.onProvider?.(called.provider);
  return stripAskUnitAmounts(
    message,
    placeSafeParse(mergeAskParses(deterministic, called.value, { provider: called.provider })) ?? deterministic,
  );
}

function placeSafeParse(parsed: ParseOpenAIResult | null): ParseOpenAIResult | null {
  if (!parsed?.filters.locationText) return parsed;
  const place = toMapboxPlace(parsed.filters.locationText);
  if (!place) {
    const explicitFields = parsed.explicitFields.filter((field) => field !== 'locationText');
    const filters = { ...parsed.filters };
    delete filters.locationText;
    return { ...parsed, filters, explicitFields };
  }
  return { ...parsed, filters: { ...parsed.filters, locationText: place } };
}
