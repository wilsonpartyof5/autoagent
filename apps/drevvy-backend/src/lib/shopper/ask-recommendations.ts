/**
 * Needs that do not name a vehicle. The lists are catalog data, not a model guess.
 * Order is stable so "the second one" means the same car on every turn.
 */

import type { ParseOpenAIResult } from '@/lib/query/parse-inventory-query';
import { messageStatesPrice } from '@/lib/query/deterministic-parse';
import { joinSearchValues } from '@/lib/query/vehicle-lexicon';

export type AskRecommendation = {
  make: string;
  model: string;
  year?: number;
  trim?: string;
};

export type AskArchetypeId =
  | 'family'
  | 'teen'
  | 'advice'
  | 'towing'
  | 'snow'
  | 'tall'
  | 'camping'
  | 'retiree'
  | 'mpg';

export type AskArchetype = {
  id: AskArchetypeId;
  /** Family stays a recommendation until the shopper picks one. Every other need searches. */
  search: boolean;
  cars: AskRecommendation[];
  drivetrain?: 'AWD' | '4WD' | 'FWD' | 'RWD';
  powertrainType?: 'HEV' | 'BEV' | 'PHEV';
  /** Number-free sentence. Listing prices and counts are added from the search. */
  advice?: string;
};

/** Family haulers with a strong safety record in the shopper catalog. */
const FAMILY_SAFE: AskRecommendation[] = [
  { make: 'Honda', model: 'Odyssey' },
  { make: 'Toyota', model: 'Highlander' },
  { make: 'Kia', model: 'Telluride' },
];

/** Smaller, affordable sedans and compact crossovers. Not the family haulers. */
const TEEN_FIRST: AskRecommendation[] = [
  { make: 'Honda', model: 'Civic' },
  { make: 'Toyota', model: 'Corolla' },
  { make: 'Mazda', model: 'Mazda3' },
  { make: 'Honda', model: 'HR-V' },
  { make: 'Toyota', model: 'Corolla Cross' },
  { make: 'Hyundai', model: 'Elantra' },
];

/** Full-size and midsize trucks, plus body-on-frame SUVs that can pull. */
const TOWING: AskRecommendation[] = [
  { make: 'Ford', model: 'F-150' },
  { make: 'Chevrolet', model: 'Silverado 1500' },
  { make: 'RAM', model: '1500' },
  { make: 'Toyota', model: 'Tundra' },
  { make: 'Toyota', model: 'Tacoma' },
  { make: 'Toyota', model: '4Runner' },
  { make: 'Chevrolet', model: 'Tahoe' },
  { make: 'Ford', model: 'Expedition' },
];

const SNOW: AskRecommendation[] = [
  { make: 'Subaru', model: 'Outback' },
  { make: 'Subaru', model: 'Forester' },
  { make: 'Subaru', model: 'Crosstrek' },
  { make: 'Toyota', model: 'RAV4' },
  { make: 'Honda', model: 'CR-V' },
  { make: 'Mazda', model: 'CX-5' },
];

const TALL: AskRecommendation[] = [
  { make: 'Subaru', model: 'Outback' },
  { make: 'Volkswagen', model: 'Atlas' },
  { make: 'Toyota', model: 'Highlander' },
  { make: 'Chevrolet', model: 'Tahoe' },
  { make: 'Honda', model: 'Accord' },
];

const CAMPING: AskRecommendation[] = [
  { make: 'Toyota', model: '4Runner' },
  { make: 'Jeep', model: 'Wrangler' },
  { make: 'Ford', model: 'Bronco' },
  { make: 'Subaru', model: 'Outback' },
  { make: 'Toyota', model: 'Tacoma' },
];

const RETIREE: AskRecommendation[] = [
  { make: 'Toyota', model: 'Camry' },
  { make: 'Honda', model: 'CR-V' },
  { make: 'Toyota', model: 'RAV4' },
  { make: 'Subaru', model: 'Forester' },
  { make: 'Lexus', model: 'RX' },
];

const EFFICIENT: AskRecommendation[] = [
  { make: 'Toyota', model: 'Prius' },
  { make: 'Toyota', model: 'Corolla' },
  { make: 'Honda', model: 'Civic' },
  { make: 'Hyundai', model: 'Elantra' },
  { make: 'Toyota', model: 'Camry' },
  { make: 'Honda', model: 'Insight' },
];

const FAMILY_NEED = /\b(?:moms?|mothers?|dads?|fathers?|parents?|famil(?:y|ies)|kids?|children|child|toddlers?|bab(?:y|ies)|carpools?|safest|safety|safe)\b/i;

function cars(list: AskRecommendation[]): AskRecommendation[] {
  return list.map((car) => ({ ...car }));
}

const TEEN: AskArchetype = { id: 'teen', search: true, cars: TEEN_FIRST };
const ADVICE: AskArchetype = {
  id: 'advice',
  search: true,
  cars: [],
  powertrainType: 'HEV',
  advice: 'A hybrid fits an apartment with no charger, because it does not need a plug.',
};
const TOW: AskArchetype = { id: 'towing', search: true, cars: TOWING };
const WINTER: AskArchetype = { id: 'snow', search: true, cars: SNOW, drivetrain: 'AWD' };
const HEIGHT: AskArchetype = { id: 'tall', search: true, cars: TALL };
const CAMP: AskArchetype = { id: 'camping', search: true, cars: CAMPING };
const EASY_ENTRY: AskArchetype = { id: 'retiree', search: true, cars: RETIREE };
const MPG: AskArchetype = { id: 'mpg', search: true, cars: EFFICIENT, powertrainType: 'HEV' };
const FAMILY: AskArchetype = { id: 'family', search: false, cars: FAMILY_SAFE };

function isTeen(message: string): boolean {
  if (/\b(?:teen(?:ager)?s?|16[\s-]?year[\s-]?old|new driver)\b/i.test(message)) return true;
  return /\bfirst car\b/i.test(message) && !/\b(?:the|that)\s+first\s+car\b/i.test(message);
}

function isNoCharger(message: string): boolean {
  const choice = /\b(?:evs?|electric|hybrids?)\b/i.test(message);
  if (!choice) return false;
  return /\b(?:no charger|without (?:a |home )?charg|can(?:not|'t) charge|apartment)\b/i.test(message);
}

function isTowing(message: string): boolean {
  return /\b(?:tow(?:ing|s)?|trailer)\b/i.test(message);
}

function isSnow(message: string): boolean {
  return /\b(?:snow|snowy|winter|mountain|mountains|icy)\b/i.test(message);
}

function isTall(message: string): boolean {
  return /\b(?:tall|headroom|legroom)\b/i.test(message) || /\b\d{1,2}\s*'\s*\d{1,2}\b/.test(message);
}

function isCamping(message: string): boolean {
  if (/\b(?:camp(?:ing|er|s)?|off[\s-]?road)\b/i.test(message)) return true;
  return /\bcargo\b/i.test(message) && !/\bcargo\s+vans?\b/i.test(message);
}

function isRetiree(message: string): boolean {
  return /\b(?:retir(?:ee|ing|ed)|easy entry|easy to get in)\b/i.test(message);
}

function isMpg(message: string): boolean {
  return /\b(?:mpg|gas mileage|fuel economy)\b/i.test(message) || /\bcommute\b/i.test(message);
}

/**
 * Most specific need wins. "Safe first car" is a teen car, not the family list.
 * Checked on the shopper's words so an OpenAI timeout still resolves it.
 */
export function archetypeForMessage(message: string): AskArchetype | null {
  const text = message.trim();
  if (!text) return null;
  if (isTeen(text)) return { ...TEEN, cars: cars(TEEN.cars) };
  if (isNoCharger(text)) return { ...ADVICE, cars: [] };
  if (isTowing(text)) return { ...TOW, cars: cars(TOW.cars) };
  if (isSnow(text)) return { ...WINTER, cars: cars(WINTER.cars) };
  if (isTall(text)) return { ...HEIGHT, cars: cars(HEIGHT.cars) };
  if (isCamping(text)) return { ...CAMP, cars: cars(CAMP.cars) };
  if (isRetiree(text)) return { ...EASY_ENTRY, cars: cars(EASY_ENTRY.cars) };
  if (isMpg(text)) return { ...MPG, cars: cars(MPG.cars) };
  if (FAMILY_NEED.test(text)) return { ...FAMILY, cars: cars(FAMILY.cars) };
  return null;
}

export function messageNeedsVehicleHelp(message: string): boolean {
  return archetypeForMessage(message)?.id === 'family';
}

export function recommendationsForNeed(message: string): AskRecommendation[] {
  return archetypeForMessage(message)?.cars.map((car) => ({ ...car })) ?? [];
}

const LIST_PICK = /\b(?:the\s+)?(first|1st|second|2nd|third|3rd)\s+(?:one|option)\b|\bthe\s+(first|1st|second|2nd|third|3rd)\s+(?:vehicle|car)\b/i;

export type AskListPick = number | 'last';

/**
 * Index into the previous list. "last" is the final row.
 * "first car" (a new driver) and "third row" are not pointers.
 */
export function recommendationReference(message: string): AskListPick | null {
  if (/\b(?:the\s+)?last\s+(?:one|option|vehicle|car)\b/i.test(message)) return 'last';
  const listed = LIST_PICK.exec(message);
  const word = (listed?.[1] ?? listed?.[2])?.toLowerCase();
  if (word) {
    if (word === 'second' || word === '2nd') return 1;
    if (word === 'third' || word === '3rd') return 2;
    return 0;
  }
  if (/\b(?:option|number|#)\s*2\b/i.test(message)) return 1;
  if (/\b(?:option|number|#)\s*3\b/i.test(message)) return 2;
  if (/\b(?:option|number|#)\s*1\b/i.test(message)) return 0;
  if (/\b(?:that|this)\s+(?:one|vehicle|car)\b/i.test(message)) return 0;
  if (/\bi like that\b/i.test(message)) return 0;
  if (/\bfind me those\b/i.test(message) || /\bthose near me\b/i.test(message)) return 0;
  return null;
}

export function recommendationLabel(car: AskRecommendation): string {
  return [car.year, car.make, car.model, car.trim].filter((part) => part != null && part !== '').join(' ');
}

export function discoveryReply(carsToShow: AskRecommendation[]): string {
  const list = carsToShow.map((car, index) => `${index + 1}. ${recommendationLabel(car)}`).join(', ');
  return `These fit a family that wants a safe car: ${list}. Tell me which one and I will look up real listings near you.`;
}

const EXPLICIT_KEYS = [
  'make', 'model', 'trim', 'year', 'minYear', 'maxYear', 'minPrice', 'maxPrice',
  'maxMiles', 'condition', 'bodyType', 'exteriorColor', 'interiorColor',
  'drivetrain', 'fuelType', 'powertrainType', 'seatingCapacity', 'seatingAtLeast', 'thirdRow',
  'radiusMiles', 'locationText',
] as const;

function resyncExplicit(parsed: ParseOpenAIResult): void {
  parsed.explicitFields = EXPLICIT_KEYS.filter((key) => {
    const value = parsed.filters[key];
    return value != null && value !== '';
  });
}

/**
 * One MarketCheck search for a lifestyle need. A named make, model, or body
 * stays. Unstated prices are removed so a tow rating cannot become a budget.
 */
export function applyArchetypeFilters(
  parsed: ParseOpenAIResult,
  archetype: AskArchetype,
  message: string,
  namesMakeOrModel: boolean,
  namesBody: boolean,
  carriedPrices?: { minPrice?: number; maxPrice?: number },
): void {
  if (!archetype.search) return;
  if (!namesMakeOrModel && !namesBody && archetype.cars.length > 0) {
    parsed.filters.make = joinSearchValues(archetype.cars.map((car) => car.make));
    parsed.filters.model = joinSearchValues(archetype.cars.map((car) => car.model));
    delete parsed.filters.trim;
    delete parsed.filters.bodyType;
  }
  if (archetype.drivetrain && !parsed.filters.drivetrain) {
    parsed.filters.drivetrain = archetype.drivetrain;
  }
  if (archetype.powertrainType) {
    parsed.filters.powertrainType = archetype.powertrainType;
    delete parsed.filters.fuelType;
  }
  if (archetype.search && !messageStatesPrice(message)) {
    // A tow rating the model copied into a price is dropped. A floor the
    // shopper already set on an earlier turn stays.
    if (carriedPrices?.minPrice == null) delete parsed.filters.minPrice;
    else parsed.filters.minPrice = carriedPrices.minPrice;
    if (carriedPrices?.maxPrice == null) delete parsed.filters.maxPrice;
    else parsed.filters.maxPrice = carriedPrices.maxPrice;
  }
  resyncExplicit(parsed);
}
