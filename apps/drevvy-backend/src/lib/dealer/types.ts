/** Dealer desk shapes. Live rows are rooftop-scoped. No shopper contact fields. */

export const CONVERSATION_STAGES = [
  'new_request',
  'in_conversation',
  'numbers_shared',
  'closed',
  'car_sold',
  'no_reply',
] as const;

export type ConversationStage = (typeof CONVERSATION_STAGES)[number];

export const INBOX_FILTERS = ['needs_reply', 'in_chat', 'all'] as const;
export const INBOX_API_FILTERS = [
  ...INBOX_FILTERS,
  'all_open',
  'closed',
] as const;

export type InboxFilter = (typeof INBOX_API_FILTERS)[number];

export const ANALYTICS_RANGES = ['7d', '30d', '90d'] as const;

export type AnalyticsRange = (typeof ANALYTICS_RANGES)[number];

export type MessageAuthor = 'drevvy' | 'shopper' | 'salesperson';

export type MessageKind = 'chat' | 'opener' | 'numbers';

export interface ThreadMessage {
  id: string;
  author: MessageAuthor;
  kind: MessageKind;
  body: string;
  sentAt: string;
}

export interface VehicleSummary {
  year: number;
  make: string;
  model: string;
  trim: string;
}

export interface Conversation {
  id: string;
  /** First name only. Never last name, phone, email, or address. */
  shopperFirstName: string;
  /** Opaque desk reference. Not a name, city, or contact. */
  shopperRef: string;
  rooftopId: string;
  stage: ConversationStage;
  vehicle: VehicleSummary;
  stockNumber: string;
  advertisedPriceCents: number;
  /** Price the salesperson typed into Share numbers. Null until then. */
  statedPriceCents: number | null;
  /** Informational written total. Not a binding offer. */
  writtenOtdCents: number | null;
  openedAt: string;
  firstReplyAt: string | null;
  /** Display deadline for the inbox timer. Not an SLA policy. */
  replyDueAt: string;
  messages: ThreadMessage[];
  otdWarningCount?: number;
  otdRemovalRecommended?: boolean;
  /** Separate from the OTD ladder. Dealer pushed come-in more than once. */
  comeInAdminFlag?: boolean;
  /** Isolated preview threads only. Live and demo seed rows omit this. */
  fixtureLabel?: string;
  /** True only after the isolated fixture book removes that test rooftop. */
  networkRemoved?: boolean;
  /**
   * IANA zone already on the vehicle snapshot.
   * Desk stamps use America/New_York when this is absent.
   */
  timeZone?: string;
}

export interface SlaChip {
  label: string;
  tone: 'waiting' | 'overdue' | 'replied' | 'ended';
}

export interface ReplyTemplate {
  id: string;
  label: string;
  text: string;
}

export interface InboxItem {
  id: string;
  shopperFirstName: string;
  shopperRef: string;
  rooftopId: Conversation['rooftopId'];
  stage: ConversationStage;
  stageLabel: string;
  vehicleTitle: string;
  stockNumber: string;
  advertisedPriceCents: number;
  statedPriceCents: number | null;
  priceDiffers: boolean;
  snippet: string;
  needsReply: boolean;
  openedAt: string;
  /** Time of the latest message, or openedAt when the thread has none. */
  lastMessageAt: string;
  /** Dealership IANA zone, or America/New_York when the rooftop has none. */
  timeZone: string;
  replyDueAt: string;
  sla: SlaChip;
  fixtureLabel?: string;
}

export interface ConversationDetail extends Conversation {
  vehicleTitle: string;
  stageLabel: string;
  priceDiffers: boolean;
  needsReply: boolean;
  snippet: string;
  sla: SlaChip;
  replyTemplates: ReplyTemplate[];
}

export interface AnalyticsSummary {
  source: 'mock' | 'live';
  range: AnalyticsRange;
  rangeLabel: string;
  replyRate: number;
  medianFirstReplyMinutes: number;
  conversationsStarted: number;
  conversationsClosed: number;
  numbersShared: number;
}

export interface CloseCharge {
  id: string;
  conversationId: string;
  shopperRef: string;
  vehicleTitle: string;
  amountCents: number;
  /** Placeholder until Stripe. Live close-fee rows stay `due`. */
  status: 'placeholder' | 'due' | 'invoiced' | 'paid' | 'void';
  closedAt: string;
}

export interface BillingSnapshot {
  source: 'mock' | 'live';
  role: string;
  dayToDay: 'free';
  closeFeeCents: number;
  closeFeeLabel: string;
  /**
   * Demo walkthrough only. Live billing leaves this null until Stripe is connected.
   * The placeholder card is never a saved payment method.
   */
  paymentMethod: {
    brand: 'Visa';
    last4: '4242';
    placeholder: true;
  } | null;
  charges: CloseCharge[];
}

export type DealerDemoError =
  | 'not_found'
  | 'empty_message'
  | 'message_too_long'
  | 'invalid_price'
  | 'conversation_closed'
  | 'forbidden'
  | 'verification_required'
  | 'verification_unavailable';

export const DEMO_ROOFTOP = {
  name: 'Demo Rooftop',
  docFeeDefaultCents: 49900,
} as const;
