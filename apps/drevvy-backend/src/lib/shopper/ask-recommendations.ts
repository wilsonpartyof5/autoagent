/**
 * Needs that do not name a vehicle. The list is catalog data, not a model guess.
 * Order is stable so "the second one" means the same car on every turn.
 */

export type AskRecommendation = {
  make: string;
  model: string;
  year?: number;
  trim?: string;
};

/** Family haulers with a strong safety record in the shopper catalog. */
const FAMILY_SAFE: AskRecommendation[] = [
  { make: 'Honda', model: 'Odyssey' },
  { make: 'Toyota', model: 'Highlander' },
  { make: 'Kia', model: 'Telluride' },
];

const FAMILY_NEED = /\b(?:moms?|mothers?|dads?|fathers?|parents?|famil(?:y|ies)|kids?|children|child|toddlers?|bab(?:y|ies)|carpools?|safest|safety|safe)\b/i;

export function messageNeedsVehicleHelp(message: string): boolean {
  return FAMILY_NEED.test(message);
}

export function recommendationsForNeed(message: string): AskRecommendation[] {
  if (!messageNeedsVehicleHelp(message)) return [];
  return FAMILY_SAFE.map((car) => ({ ...car }));
}

const LIST_PICK = /\b(?:the\s+)?(first|1st|second|2nd|third|3rd)\s+(?:one|option|vehicle|car)\b/i;

/**
 * Index into the recommendation list. Null when the message is not pointing
 * at one. "third row" and "the white ones" are not pointers.
 */
export function recommendationReference(message: string): number | null {
  const listed = LIST_PICK.exec(message);
  if (listed?.[1]) {
    const word = listed[1].toLowerCase();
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

export function discoveryReply(cars: AskRecommendation[]): string {
  const list = cars.map((car, index) => `${index + 1}. ${recommendationLabel(car)}`).join(', ');
  return `These fit a family that wants a safe car: ${list}. Tell me which one and I will look up real listings near you.`;
}
