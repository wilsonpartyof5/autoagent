/**
 * QA rooftops and @qa.drevvy.com mailboxes never place a live dealer
 * email, text, or call. The check is exact on the mailbox host:
 * `notqa.drevvy.com` is not the QA domain.
 */

import { QA_DEALERSHIP_KEY, QA_EMAIL_DOMAIN, mailboxDomain } from './work-email';

export type QaOutreachReason = 'qa_recipient' | 'qa_dealership' | 'qa_dealer_id';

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

export function suppressedQaOutreach(
  channel: 'email' | 'sms' | 'call',
  input: QaOutreachInput,
): { error: 'qa_outreach_suppressed'; suppressed: true } | null {
  const decision = qaDealerOutreachDecision(input);
  if (!decision.block) return null;
  logQaDealerOutreachSuppressed(channel, decision.reason);
  return { error: 'qa_outreach_suppressed', suppressed: true };
}
