/**
 * QA rooftops and @qa.drevvy.com mailboxes never place a live dealer
 * email, text, or call. The check is exact on the mailbox host:
 * `notqa.drevvy.com` is not the QA domain.
 */

import { QA_DEALERSHIP_KEY, QA_EMAIL_DOMAIN, mailboxDomain } from './work-email';

export type QaOutreachReason = 'qa_recipient' | 'qa_dealership' | 'qa_dealer_id' | 'qa_unverified';

export type QaOutreachDecision =
  | { block: true; reason: QaOutreachReason }
  | { block: false; reason: null };

export type QaOutreachInput = {
  recipient?: string | null;
  isQa?: boolean | null;
  onboardSource?: string | null;
  dealerId?: string | null;
};

export function qaDealerOutreachDecision(input: QaOutreachInput): QaOutreachDecision {
  if (input.isQa === true) return { block: true, reason: 'qa_dealership' };
  const source = (input.onboardSource ?? '').trim().toLowerCase();
  if (source === 'qa') return { block: true, reason: 'qa_dealership' };
  if (dealerIdMarksQa(input.dealerId)) return { block: true, reason: 'qa_dealer_id' };
  if (mailboxDomain(input.recipient) === QA_EMAIL_DOMAIN) return { block: true, reason: 'qa_recipient' };
  return { block: false, reason: null };
}

export function dealerIdMarksQa(dealerId: string | null | undefined): boolean {
  if (typeof dealerId !== 'string') return false;
  return dealerId.trim().toLowerCase() === QA_DEALERSHIP_KEY;
}

export function logQaDealerOutreachSuppressed(channel: 'email' | 'sms' | 'call', reason: QaOutreachReason): void {
  console.info(JSON.stringify({
    event: 'qa_dealer_outreach_suppressed',
    channel,
    reason,
  }));
}

export type DealershipOutreachRow = {
  isQa: boolean;
  onboardSource: string | null;
};

export type DealershipOutreachLoader = (dealerId: string) => Promise<DealershipOutreachRow | null>;

export type LiveOutreachInput = {
  recipient?: string | null;
  /** Dealership id on the resolved link. This is the only id the lookup uses. */
  linkDealerId?: string | null;
  /** Caller-supplied id. Ignored when it disagrees with linkDealerId. */
  callerDealerId?: string | null;
  callerIsQa?: boolean | null;
  callerOnboardSource?: string | null;
  loadDealership?: DealershipOutreachLoader | null;
};

const SUPPRESSED = { error: 'qa_outreach_suppressed' as const, suppressed: true as const };

/**
 * Outbound email, SMS, and calls. A resolved link is looked up in
 * dealerships. A missing row, a thrown lookup, is_qa, or onboard_source
 * qa fails closed. A caller dealerId of qa-drevvy cannot suppress that
 * link when the row is a live rooftop, and cannot un-suppress a QA row.
 */
export async function suppressedLiveOutreach(
  channel: 'email' | 'sms' | 'call',
  input: LiveOutreachInput,
): Promise<typeof SUPPRESSED | null> {
  if (mailboxDomain(input.recipient) === QA_EMAIL_DOMAIN) {
    logQaDealerOutreachSuppressed(channel, 'qa_recipient');
    return SUPPRESSED;
  }

  const linkId = cleanId(input.linkDealerId);
  if (linkId) {
    const row = await readOutreachRow(input.loadDealership, linkId);
    if (row === 'missing') {
      logQaDealerOutreachSuppressed(channel, 'qa_unverified');
      return SUPPRESSED;
    }
    if (row.isQa || sourceIsQa(row.onboardSource)) {
      logQaDealerOutreachSuppressed(channel, 'qa_dealership');
      return SUPPRESSED;
    }
    return null;
  }

  if (input.callerIsQa === true || sourceIsQa(input.callerOnboardSource)) {
    logQaDealerOutreachSuppressed(channel, 'qa_dealership');
    return SUPPRESSED;
  }
  const callerId = cleanId(input.callerDealerId);
  if (dealerIdMarksQa(callerId)) {
    logQaDealerOutreachSuppressed(channel, 'qa_dealer_id');
    return SUPPRESSED;
  }
  if (callerId) {
    const row = await readOutreachRow(input.loadDealership, callerId);
    if (row === 'missing') {
      logQaDealerOutreachSuppressed(channel, 'qa_unverified');
      return SUPPRESSED;
    }
    if (row.isQa || sourceIsQa(row.onboardSource)) {
      logQaDealerOutreachSuppressed(channel, 'qa_dealership');
      return SUPPRESSED;
    }
  }
  return null;
}

function sourceIsQa(source: string | null | undefined): boolean {
  return (source ?? '').trim().toLowerCase() === 'qa';
}

function cleanId(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed || null;
}

async function readOutreachRow(
  loader: DealershipOutreachLoader | null | undefined,
  dealerId: string,
): Promise<DealershipOutreachRow | 'missing'> {
  if (!loader) return 'missing';
  try {
    const row = await loader(dealerId);
    if (!row) return 'missing';
    return row;
  } catch {
    return 'missing';
  }
}
