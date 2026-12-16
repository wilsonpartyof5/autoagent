/**
 * Real rooftop invites and same-domain join requests.
 * Nothing is emailed from here. The owner copies a link, or the invitee
 * signs in with a code and sees the invite in the desk.
 * Approve on a join request is what adds the membership.
 */

import { createHash, randomBytes } from 'node:crypto';

import type { DurableWindow } from '@/lib/shopper/durable-rate-limit';

import { INVITE_ROLES, type InviteRole } from './team-invite-roles';
import { registrableDomainOfWebsite } from './website-domain';
import { isBlockedPersonalEmail, mailboxKey, plainMailbox } from './work-email';

export { INVITE_ROLES, type InviteRole };

export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

export function inviteRole(value: unknown): InviteRole | null {
  return INVITE_ROLES.find((role) => role === value) ?? null;
}

export function canInviteRole(role: string | null | undefined): boolean {
  const normalized = (role ?? '').trim().toLowerCase();
  return normalized === 'owner' || normalized === 'gm';
}

export function newInviteToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashInviteToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function inviteMailbox(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const mailbox = plainMailbox(value);
  if (!mailbox || isBlockedPersonalEmail(mailbox)) return null;
  return mailbox;
}

export function sameMailbox(left: string | null | undefined, right: string | null | undefined): boolean {
  const a = plainMailbox(left);
  const b = plainMailbox(right);
  return Boolean(a && b && a === b);
}

/** Same person, including a +tag on either address. The stored address keeps the tag. */
export function samePerson(left: string | null | undefined, right: string | null | undefined): boolean {
  const a = mailboxKey(left);
  const b = mailboxKey(right);
  return Boolean(a && b && a === b);
}

const EXACT_HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** Canonical website strings for an exact registrable-domain lookup. No leading wildcard. */
export function exactDealershipWebsiteUrls(domain: string): readonly string[] | null {
  const host = domain.trim().toLowerCase();
  if (!EXACT_HOST.test(host)) return null;
  return [`https://${host}`, `http://${host}`, `https://www.${host}`, `http://www.${host}`];
}

export function pickDealershipByDomain<T extends { id: string; website: string | null }>(
  rows: readonly T[],
  domain: string,
): T | null {
  const host = domain.trim().toLowerCase();
  const matches = rows.filter((row) => registrableDomainOfWebsite(row.website) === host);
  matches.sort((left, right) => left.id.localeCompare(right.id));
  return matches[0] ?? null;
}

export function inviteLink(origin: string, token: string): string {
  const base = origin.replace(/\/$/, '');
  return `${base}/dealer/invite/${token}`;
}

export function inviteWindows(input: { ipHash: string; userId: string; dealershipId: string }): DurableWindow[] {
  return [
    { bucket: `dealer-invite:ip:${input.ipHash}`, windowMs: HOUR_MS, limit: 20 },
    { bucket: `dealer-invite:user:${input.userId}`, windowMs: HOUR_MS, limit: 20 },
    { bucket: `dealer-invite:roof:${input.dealershipId}`, windowMs: HOUR_MS, limit: 50 },
  ];
}

export function joinWindows(input: { ipHash: string; userId: string; dealershipId: string }): DurableWindow[] {
  return [
    { bucket: `dealer-join:ip:${input.ipHash}`, windowMs: HOUR_MS, limit: 10 },
    { bucket: `dealer-join:user:${input.userId}`, windowMs: HOUR_MS, limit: 5 },
    { bucket: `dealer-join:roof:${input.dealershipId}`, windowMs: HOUR_MS, limit: 30 },
  ];
}

export function decideJoinWindows(input: { ipHash: string; userId: string; dealershipId: string }): DurableWindow[] {
  return [
    { bucket: `dealer-join-decide:ip:${input.ipHash}`, windowMs: HOUR_MS, limit: 30 },
    { bucket: `dealer-join-decide:user:${input.userId}`, windowMs: HOUR_MS, limit: 30 },
    { bucket: `dealer-join-decide:roof:${input.dealershipId}`, windowMs: HOUR_MS, limit: 60 },
  ];
}

export function acceptWindows(input: { ipHash: string; userId: string }): DurableWindow[] {
  return [
    { bucket: `dealer-accept:ip:${input.ipHash}`, windowMs: HOUR_MS, limit: 20 },
    { bucket: `dealer-accept:user:${input.userId}`, windowMs: HOUR_MS, limit: 20 },
  ];
}

export function hashRateLimitIp(ip: string): string {
  return createHash('sha256').update(ip).digest('hex').slice(0, 32);
}
