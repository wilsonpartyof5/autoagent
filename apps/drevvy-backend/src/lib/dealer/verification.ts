import { isBlockedEmailDomain } from './work-email';

/**
 * Who may message a shopper, and how an admin finishes verification.
 * The booking link is a checked-in constant. It stays null until the owner
 * pastes a scheduling URL. It is not an environment variable.
 *
 * Approve requires the video call, unless the admin sets override and writes
 * a note. Domain matches, aliases, the QA rooftop, and grandfathered
 * memberships are already verified and do not need the call.
 */

export const DEALER_VERIFICATION_BOOKING_URL: string | null = null;

export const DEALER_VERIFICATION_REQUIRED =
  'Book a quick video call to get verified, then you can message shoppers.';
export const DEALER_VERIFICATION_UNAVAILABLE =
  'Messaging is paused until dealership verification is available.';
export const DEALER_VIDEO_CALL_REQUIRED =
  'Mark the video call done before approving, or approve with an override note.';
export const DEALER_OVERRIDE_NOTE_REQUIRED =
  'An override needs a short note saying why this dealership is approved without the video call.';

export const REVIEW_PAGE_SIZE = 50;
export const REVIEW_PAGE_MAX = 100;

export type VerificationState = 'pending' | 'verified' | 'rejected' | 'unknown' | 'unavailable';

export type VerificationMethod = 'domain_match' | 'alias_match' | 'qa' | 'grandfathered' | 'unmatched';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Full timestamp text. Date#toISOString drops microseconds and repeats keyset pages. */
const REVIEW_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;

export function messagingBlockForStatus(
  status: VerificationState,
): 'verification_required' | 'verification_unavailable' | null {
  if (status === 'verified') return null;
  if (status === 'unavailable') return 'verification_unavailable';
  return 'verification_required';
}

export function verificationForSignup(
  match: 'website' | 'alias' | 'qa' | 'none',
  emailDomain?: string | null,
): {
  status: 'verified' | 'pending';
  method: 'domain_match' | 'alias_match' | 'qa' | 'unmatched';
} {
  const consumer = isBlockedEmailDomain(emailDomain);
  if (match === 'website') return { status: consumer ? 'pending' : 'verified', method: 'domain_match' };
  if (match === 'alias') return { status: consumer ? 'pending' : 'verified', method: 'alias_match' };
  if (match === 'qa') return { status: consumer ? 'pending' : 'verified', method: 'qa' };
  return { status: 'pending', method: 'unmatched' };
}

export type SelfServeVerificationStatus = 'pending' | 'verified' | 'rejected';

/**
 * Self-serve and invite writes. A rejection stays rejected; only the
 * platform-admin decision path may leave it. A consumer or ISP domain is
 * never written as verified. An existing verified row is not downgraded.
 */
export function nextSelfServeVerification(input: {
  current: string | null | undefined;
  requested: 'pending' | 'verified';
  emailDomain?: string | null;
}): { action: 'leave'; status: SelfServeVerificationStatus } | { action: 'insert' | 'update'; status: 'pending' | 'verified' } {
  const requested = input.requested === 'verified' && isBlockedEmailDomain(input.emailDomain)
    ? 'pending'
    : input.requested;
  if (input.current === 'rejected') return { action: 'leave', status: 'rejected' };
  if (input.current === 'verified') return { action: 'leave', status: 'verified' };
  if (input.current === 'pending' && requested !== 'verified') return { action: 'leave', status: 'pending' };
  if (!input.current) return { action: 'insert', status: requested };
  return { action: 'update', status: requested };
}

/**
 * A https booking link is shown. Null, blank, and any other value use the
 * email fallback. This does not read the environment.
 */
export function dealerBookingLink(value: string | null | undefined = DEALER_VERIFICATION_BOOKING_URL): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed.startsWith('https://') || trimmed.length > 500) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'https:' || !url.hostname) return null;
    return url.toString();
  } catch {
    return null;
  }
}

export type ApprovalDecision =
  | { ok: true; action: 'approved' | 'approved_override'; note: string | null }
  | { ok: false; error: 'video_call_required' | 'override_note_required' };

export function approvalDecision(input: {
  videoCallDone: boolean;
  override: boolean;
  note: string | null | undefined;
}): ApprovalDecision {
  const note = (input.note ?? '').trim();
  if (input.videoCallDone) {
    return { ok: true, action: 'approved', note: note.length > 0 ? note.slice(0, 500) : null };
  }
  if (!input.override) return { ok: false, error: 'video_call_required' };
  if (note.length < 3 || note.length > 500) return { ok: false, error: 'override_note_required' };
  return { ok: true, action: 'approved_override', note };
}

export type ReviewCursor = { createdAt: string; userId: string };

export function encodeReviewCursor(cursor: ReviewCursor): string {
  return Buffer.from(`${cursor.createdAt}|${cursor.userId}`, 'utf8').toString('base64url');
}

export function decodeReviewCursor(raw: string | null | undefined): ReviewCursor | null {
  if (!raw || raw.length > 400) return null;
  let decoded: string;
  try {
    decoded = Buffer.from(raw, 'base64url').toString('utf8');
  } catch {
    return null;
  }
  const split = decoded.lastIndexOf('|');
  if (split <= 0) return null;
  const createdAt = decoded.slice(0, split);
  const userId = decoded.slice(split + 1);
  if (!UUID.test(userId) || !REVIEW_TIMESTAMP.test(createdAt)) return null;
  if (!Number.isFinite(Date.parse(createdAt))) return null;
  return { createdAt, userId };
}

export function reviewLimit(raw: string | null | undefined): number {
  const parsed = Number(raw);
  if (!Number.isInteger(parsed)) return REVIEW_PAGE_SIZE;
  return Math.min(REVIEW_PAGE_MAX, Math.max(1, parsed));
}

/** PostgREST or-filter. Values are an ISO timestamp and a uuid, not caller text. */
export function pendingKeysetFilter(cursor: ReviewCursor | null): string | null {
  if (!cursor) return null;
  const createdAt = cursor.createdAt;
  const userId = cursor.userId;
  return `created_at.gt."${createdAt}",and(created_at.eq."${createdAt}",user_id.gt."${userId}")`;
}

export function pageAfter<T extends { createdAt: string; userId: string }>(
  rows: readonly T[],
  limit: number,
): { items: T[]; nextCursor: string | null } {
  const items = rows.slice(0, limit);
  const last = rows.length > limit ? items[items.length - 1] : null;
  return {
    items: [...items],
    nextCursor: last ? encodeReviewCursor({ createdAt: last.createdAt, userId: last.userId }) : null,
  };
}

export function missingVerificationRelation(message: string | null | undefined): boolean {
  return /does not exist|schema cache|could not find the table|dealer_verifications/i.test(message ?? '')
    && /does not exist|schema cache|could not find the table/i.test(message ?? '');
}
