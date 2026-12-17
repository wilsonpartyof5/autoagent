/**
 * MarketCheck MCP `seating_capacity` is an integer. The tool schema has no
 * min-seats or range argument, and it rejects the string "7,8".
 * A multi-value request sends the minimum. The listing filter enforces the
 * rest and keeps rows that omit seat data.
 */

import { ASK_SEAT_MAX, ASK_SEAT_MIN } from '@/lib/shopper/ask-filter-bounds';

export type SeatingIntent = {
  /** Integer passed as MarketCheck seating_capacity. */
  minimum: number;
  /** Known counts that match. Ignored when atLeast is set. */
  allowed: number[];
  /** "7+" keeps this many seats or more. */
  atLeast: boolean;
  /** 7 or 8 seats, including a third row. */
  thirdRow: boolean;
};

const THIRD_ROW = /\b(?:third|3rd)\s+rows?\b|\bthree[\s-]rows?\b/i;
const PAIR = /\b(\d{1,2})\s*(?:or|and|,)\s*(\d{1,2})\s*[- ]?(?:seaters?|seats|passengers?)\b/i;
const PLUS = /\b(\d{1,2})\s*\+(?!\d)/;
const EXACT_PATTERNS = [
  /\b(\d{1,2})\s*[- ]?(?:seaters?|seats|passengers?)\b/i,
  /\bseats?\s+(\d{1,2})\b/i,
  /\bfits\s+(\d{1,2})\b/i,
];

export function seatInteger(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isInteger(value)) {
    return value >= ASK_SEAT_MIN && value <= ASK_SEAT_MAX ? value : undefined;
  }
  if (typeof value === 'string' && /^\d{1,2}$/.test(value.trim())) {
    return seatInteger(Number(value.trim()));
  }
  return undefined;
}

function uniqueSorted(counts: number[]): number[] {
  return [...new Set(counts)].sort((left, right) => left - right);
}

function thirdRowIntent(): SeatingIntent {
  return { minimum: 7, allowed: [7, 8], atLeast: false, thirdRow: true };
}

function intentFromCounts(counts: number[], atLeast: boolean): SeatingIntent | undefined {
  const allowed = uniqueSorted(
    counts
      .map((count) => seatInteger(count))
      .filter((count): count is number => count != null),
  );
  if (allowed.length === 0 || allowed.length !== counts.length) return undefined;
  if (atLeast) {
    const minimum = allowed[0] ?? 0;
    return { minimum, allowed: [minimum], atLeast: true, thirdRow: false };
  }
  if (allowed.length === 2 && allowed[0] === 7 && allowed[1] === 8) return thirdRowIntent();
  const minimum = allowed[0];
  if (minimum == null) return undefined;
  return { minimum, allowed, atLeast: false, thirdRow: false };
}

/** Seat words in a shopper message: "7 or 8 seats", "7+", "third row", "8-passenger". */
export function seatingFromText(text: string): SeatingIntent | undefined {
  if (THIRD_ROW.test(text)) return thirdRowIntent();
  const pair = PAIR.exec(text);
  if (pair) {
    const intent = intentFromCounts([Number(pair[1]), Number(pair[2])], false);
    if (intent) return intent;
  }
  const plus = PLUS.exec(text);
  if (plus) {
    const intent = intentFromCounts([Number(plus[1])], true);
    if (intent) return intent;
  }
  for (const pattern of EXACT_PATTERNS) {
    const match = pattern.exec(text);
    if (!match?.[1]) continue;
    const intent = intentFromCounts([Number(match[1])], false);
    if (intent) return intent;
  }
  return undefined;
}

function seatingFromUnknown(value: unknown): SeatingIntent | undefined {
  if (value == null || value === '') return undefined;
  if (Array.isArray(value)) {
    const counts: number[] = [];
    for (const item of value) {
      const seat = seatInteger(item);
      if (seat == null) return undefined;
      counts.push(seat);
    }
    return intentFromCounts(counts, false);
  }
  if (typeof value === 'number') {
    const seat = seatInteger(value);
    return seat == null ? undefined : intentFromCounts([seat], false);
  }
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  const plus = /^(\d{1,2})\s*\+$/.exec(text);
  if (plus) return intentFromCounts([Number(plus[1])], true);
  const phrase = seatingFromText(text);
  if (phrase) return phrase;
  const only = seatInteger(text);
  if (only != null) return intentFromCounts([only], false);
  const parts = text
    .replace(/\b(?:seaters?|seats|passengers?)\b/gi, '')
    .split(/\s*(?:,|&|\bor\b|\band\b)\s*/i)
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length < 2) return undefined;
  const counts: number[] = [];
  for (const part of parts) {
    const seat = seatInteger(part);
    if (seat == null) return undefined;
    counts.push(seat);
  }
  return intentFromCounts(counts, false);
}

function affirmative(value: unknown): boolean {
  return value === true || value === 1 || value === '1' || value === 'true';
}

/**
 * Map a filter value to the integer MarketCheck accepts.
 * "7,8", [7, 8], "7 or 8 seats", and a third row become minimum 7.
 * "7+" becomes minimum 7 with atLeast. A value that is not a seat count
 * returns undefined so the caller omits the argument.
 */
export function interpretSeating(input: {
  seatingCapacity?: unknown;
  thirdRow?: unknown;
  seatingAtLeast?: unknown;
  seatingAllowed?: unknown;
}): SeatingIntent | undefined {
  if (affirmative(input.thirdRow) || (typeof input.thirdRow === 'string' && seatingFromText(input.thirdRow)?.thirdRow)) {
    return thirdRowIntent();
  }
  const parsed = seatingFromUnknown(input.seatingCapacity);
  const allowed = Array.isArray(input.seatingAllowed) ? seatingFromUnknown(input.seatingAllowed) : undefined;
  if (affirmative(input.seatingAtLeast) || parsed?.atLeast) {
    const minimum = parsed?.minimum ?? allowed?.minimum;
    if (minimum == null) return undefined;
    return { minimum, allowed: [minimum], atLeast: true, thirdRow: false };
  }
  if (parsed?.thirdRow || allowed?.thirdRow) return thirdRowIntent();
  if (allowed && allowed.allowed.length > 1) return allowed;
  return parsed ?? allowed;
}
