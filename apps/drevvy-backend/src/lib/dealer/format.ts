import type {
  AnalyticsRange,
  Conversation,
  ConversationStage,
  InboxFilter,
  InboxItem,
  ReplyTemplate,
  SlaChip,
} from './types';

export const STAGE_LABEL: Record<ConversationStage, string> = {
  new_request: 'New request',
  in_conversation: 'In conversation',
  numbers_shared: 'Numbers shared',
  closed: 'Closed',
  car_sold: 'Car sold',
  no_reply: 'No reply',
};

export const STAGE_PATH: ConversationStage[] = [
  'new_request',
  'in_conversation',
  'numbers_shared',
];

export const STAGE_ENDS: ConversationStage[] = [
  'closed',
  'car_sold',
  'no_reply',
];

export const FILTER_LABEL: Record<InboxFilter, string> = {
  needs_reply: 'Needs reply',
  in_chat: 'In chat',
  all: 'All',
  all_open: 'All open',
  closed: 'Closed',
};

export const RANGE_LABEL: Record<AnalyticsRange, string> = {
  '7d': '7 days',
  '30d': '30 days',
  '90d': '90 days',
};

export const SHARE_NUMBERS_DISCLAIMER =
  'Informational itemized out-the-door for this shopper. Not a binding offer.';

export const CLOSE_FEE_CENTS = 30_000;

export const CLOSE_FEE_COPY = '$300 when the shopper confirms a purchase';

export const MARK_SOLD_CONFIRM =
  'Mark this car sold on the desk? That does not charge the dealer. The $300 fee is due only when the shopper confirms the purchase. Nothing is charged now. Stripe is not connected.';

const MAX_CENTS = 200_000_000;

export function isOpenStage(stage: ConversationStage): boolean {
  return (
    stage === 'new_request' ||
    stage === 'in_conversation' ||
    stage === 'numbers_shared'
  );
}

export function isInboxFilter(value: string): value is InboxFilter {
  return (
    value === 'needs_reply' ||
    value === 'in_chat' ||
    value === 'all' ||
    value === 'all_open' ||
    value === 'closed'
  );
}

export function isAnalyticsRange(value: string): value is AnalyticsRange {
  return value === '7d' || value === '30d' || value === '90d';
}

export function isConversationStage(value: string): value is ConversationStage {
  return value in STAGE_LABEL;
}

export function bestPriceOpener(input: {
  shopperFirstName: string;
  stockNumber: string;
  vehicleTitle: string;
  advertisedPriceCents: number;
}): string {
  return [
    'Get Best Price',
    `${input.shopperFirstName} asked about stock #${input.stockNumber}, a ${input.vehicleTitle}.`,
    `Advertised price ${formatMoney(input.advertisedPriceCents)}.`,
    'Reply in this chat. Drevvy is the messaging middleman — chat is for transparency and answering questions. No text, email, or call.',
  ].join('\n');
}

export function vehicleTitle(vehicle: Conversation['vehicle']): string {
  return `${vehicle.year} ${vehicle.make} ${vehicle.model} ${vehicle.trim}`;
}

export function formatMoney(cents: number): string {
  const negative = cents < 0;
  const absolute = Math.abs(cents);
  const dollars = Math.trunc(absolute / 100);
  const remainder = absolute % 100;
  const grouped = dollars.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const sign = negative ? '-' : '';
  if (remainder === 0) return `${sign}$${grouped}`;
  return `${sign}$${grouped}.${remainder.toString().padStart(2, '0')}`;
}

export function dollarsToCents(input: string): number | null {
  const trimmed = input.trim().replace(/[$,\s]/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(trimmed)) return null;
  const [dollars, fraction = ''] = trimmed.split('.');
  const cents = Number(dollars) * 100 + Number(fraction.padEnd(2, '0'));
  if (!Number.isSafeInteger(cents) || cents < 100 || cents > MAX_CENTS) {
    return null;
  }
  return cents;
}

export function validCents(value: number): boolean {
  return Number.isInteger(value) && value >= 100 && value <= MAX_CENTS;
}

export function pricesDiffer(
  advertisedPriceCents: number,
  statedPriceCents: number | null
): boolean {
  return statedPriceCents != null && statedPriceCents !== advertisedPriceCents;
}

const STAMP_MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

/** Stable UTC label. Dealer UI uses formatLocalStamp so the viewer sees local time. */
export function formatStamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const hours = date.getUTCHours().toString().padStart(2, '0');
  const minutes = date.getUTCMinutes().toString().padStart(2, '0');
  return `${STAMP_MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}, ${hours}:${minutes} UTC`;
}

/**
 * Clock time in an IANA zone. Omit timeZone to use the runtime's local zone.
 * No zone suffix: the dealer desk shows the viewer's wall clock, not UTC.
 */
export function formatLocalStamp(iso: string, timeZone?: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone,
  }).formatToParts(date);
  const value = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value ?? '';
  const month = value('month').replace(/\./g, '');
  const day = value('day');
  const hour = value('hour');
  const minute = value('minute');
  if (!month || !day || hour === '' || minute === '') return '';
  return `${month} ${day}, ${hour}:${minute}`;
}

export function formatDuration(minutes: number): string {
  const rounded = Math.max(0, Math.round(minutes));
  if (rounded < 60) return `${rounded}m`;
  const hours = Math.round(rounded / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

export function needsReply(conversation: Conversation): boolean {
  if (!isOpenStage(conversation.stage)) return false;
  const last = conversation.messages[conversation.messages.length - 1];
  return last?.author === 'shopper' || last?.author === 'drevvy';
}

export function snippetFrom(conversation: Conversation): string {
  const last = conversation.messages[conversation.messages.length - 1];
  if (!last) return '';
  const flat = last.body.replace(/\s+/g, ' ').trim();
  if (flat.length <= 140) return flat;
  return `${flat.slice(0, 139)}…`;
}

/**
 * Minutes for the "Replied in" badge.
 * One completed shopper→dealer turn keeps the first-reply delta (`firstReplyAt` − `openedAt`).
 * Later turns use the latest dealer reply minus the most recent shopper message before it.
 */
export function latestCompletedReplyMinutes(
  conversation: Pick<Conversation, 'openedAt' | 'firstReplyAt' | 'messages'>,
): number | null {
  if (!conversation.firstReplyAt) return null;
  const opened = Date.parse(conversation.openedAt);
  const firstReply = Date.parse(conversation.firstReplyAt);
  if (!Number.isFinite(opened) || !Number.isFinite(firstReply)) return null;
  const firstMinutes = (firstReply - opened) / 60_000;

  const sorted = conversation.messages
    .map((message) => ({ ...message, at: Date.parse(message.sentAt) }))
    .filter((message) => Number.isFinite(message.at))
    .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));

  let pendingShopperAt: number | null = null;
  let countedOpening = false;
  let followUps = 0;
  let latestFollowUp: number | null = null;

  for (const message of sorted) {
    if (message.author === 'shopper') {
      pendingShopperAt = message.at;
      continue;
    }
    if (message.author !== 'salesperson') continue;
    if (pendingShopperAt != null && pendingShopperAt <= message.at) {
      followUps += 1;
      latestFollowUp = (message.at - pendingShopperAt) / 60_000;
      pendingShopperAt = null;
      continue;
    }
    if (!countedOpening) countedOpening = true;
  }

  const turns = (countedOpening ? 1 : 0) + followUps;
  if (turns <= 1 || latestFollowUp == null) return firstMinutes;
  return latestFollowUp;
}

export function slaChip(
  conversation: Pick<
    Conversation,
    'openedAt' | 'firstReplyAt' | 'replyDueAt' | 'stage' | 'messages'
  >,
  now: Date
): SlaChip {
  if (!needsReply(conversation as Conversation) && conversation.firstReplyAt) {
    const minutes = latestCompletedReplyMinutes(conversation)
      ?? (Date.parse(conversation.firstReplyAt) - Date.parse(conversation.openedAt)) / 60_000;
    return {
      label: `Replied in ${formatDuration(minutes)}`,
      tone: 'replied',
    };
  }
  if (!needsReply(conversation as Conversation)) {
    return { label: 'No reply yet', tone: 'ended' };
  }
  const deltaMinutes =
    (Date.parse(conversation.replyDueAt) - now.getTime()) / 60_000;
  if (deltaMinutes >= 0) {
    return { label: `${formatDuration(deltaMinutes)} left`, tone: 'waiting' };
  }
  return { label: `${formatDuration(-deltaMinutes)} over`, tone: 'overdue' };
}

export function replyTemplates(conversation: {
  stockNumber: string;
  advertisedPriceCents: number;
}): ReplyTemplate[] {
  return [
    {
      id: 'otd',
      label: 'Share itemized OTD',
      text: 'Here’s your itemized out-the-door: vehicle, doc fee, tax, tag/title — no add-ons.',
    },
    {
      id: 'available',
      label: 'Still available',
      text: `Yes — stock #${conversation.stockNumber} is still available at this rooftop.`,
    },
    {
      id: 'answer',
      label: 'Answer question',
      text: 'Good question — here’s the answer:',
    },
    {
      id: 'fees',
      label: 'Price & fees',
      text: `Current listed price is ${formatMoney(conversation.advertisedPriceCents)}. I can share the itemized fees in this chat.`,
    },
    {
      id: 'details',
      label: 'Vehicle details',
      text: 'Here are the trims and options on this vehicle:',
    },
  ];
}

export function numbersShareBody(input: {
  advertisedPriceCents: number;
  statedPriceCents: number;
  writtenOtdCents: number | null;
  note: string;
}): string {
  const lines = [
    'Shared numbers in this chat. Informational, not a binding offer.',
    `Advertised price: ${formatMoney(input.advertisedPriceCents)}`,
    `Price I state: ${formatMoney(input.statedPriceCents)}`,
  ];
  if (input.writtenOtdCents != null) {
    lines.push(
      `Written out-the-door total: ${formatMoney(input.writtenOtdCents)}`
    );
  }
  const note = input.note.trim();
  if (note) lines.push(note);
  return lines.join('\n');
}

/** Line items that satisfy an itemized best out-the-door. Dollars, not a guess. */
export type ItemizedOtdLines = {
  vehiclePriceCents: number;
  docFeeCents: number;
  taxCents: number;
  titleCents: number;
  registrationCents: number;
};

/** Sum of the five required lines. Null when a line or the sum is outside the allowed range. */
export function itemizedTotalCents(lines: ItemizedOtdLines): number | null {
  const values = [
    lines.vehiclePriceCents,
    lines.docFeeCents,
    lines.taxCents,
    lines.titleCents,
    lines.registrationCents,
  ];
  if (values.some((value) => !validCents(value))) return null;
  const sum = values.reduce((total, value) => total + value, 0);
  if (!Number.isSafeInteger(sum) || sum > MAX_CENTS) return null;
  return sum;
}

export function itemizedOtdShareBody(lines: ItemizedOtdLines, note: string): string {
  const total = itemizedTotalCents(lines);
  const rows = [
    'Itemized out-the-door in this chat. Informational, not a binding offer.',
    `Vehicle price: ${formatMoney(lines.vehiclePriceCents)}`,
    `Doc fee: ${formatMoney(lines.docFeeCents)}`,
    `Tax: ${formatMoney(lines.taxCents)}`,
    `Title: ${formatMoney(lines.titleCents)}`,
    `Registration: ${formatMoney(lines.registrationCents)}`,
  ];
  if (total != null) rows.push(`Itemized total: ${formatMoney(total)}`);
  const extra = note.trim();
  if (extra) rows.push(extra);
  return rows.join('\n');
}

export function readItemizedLines(
  record: Record<string, unknown>,
): ItemizedOtdLines | null | 'invalid' {
  if (record.lines == null) return null;
  if (typeof record.lines !== 'object' || Array.isArray(record.lines)) return 'invalid';
  const row = record.lines as Record<string, unknown>;
  const keys = ['vehiclePriceCents', 'docFeeCents', 'taxCents', 'titleCents', 'registrationCents'] as const;
  const parsed = {} as ItemizedOtdLines;
  for (const key of keys) {
    const value = row[key];
    if (typeof value !== 'number' || !validCents(value)) return 'invalid';
    parsed[key] = value;
  }
  if (itemizedTotalCents(parsed) == null) return 'invalid';
  return parsed;
}

export function matchesInboxFilter(
  item: Pick<InboxItem, 'needsReply' | 'stage'>,
  filter: InboxFilter
): boolean {
  if (filter === 'needs_reply') return item.needsReply;
  if (filter === 'in_chat') return isOpenStage(item.stage) && !item.needsReply;
  if (filter === 'all') return true;
  if (filter === 'all_open') return isOpenStage(item.stage);
  return !isOpenStage(item.stage);
}
