import { NextResponse } from 'next/server';

import { privateNoStore } from '@/lib/http/private-no-store';
import { takeDurableLimits, DurableRateLimitUnavailable, type DurableWindow } from '@/lib/shopper/durable-rate-limit';
import { discoverClientIp } from '@/lib/public-discover/client-ip';

import { emailDomain, plainMailbox } from './work-email';
import { normalizeDealershipWebsite } from './website-domain';
import { verificationForSignup } from './verification';
import {
  acceptWindows,
  canInviteRole,
  decideJoinWindows,
  hashInviteToken,
  hashRateLimitIp,
  inviteLink,
  inviteMailbox,
  inviteRole,
  inviteWindows,
  INVITE_TTL_MS,
  joinWindows,
  newInviteToken,
  sameMailbox,
  samePerson,
  type InviteRole,
} from './team-invites';

export type OpenInvite = {
  id: string;
  dealershipId: string;
  dealershipName: string | null;
  email: string;
  role: InviteRole;
  expiresAt: string;
  tokenHash: string;
  invitedBy: string | null;
};

export type JoinRequestRow = {
  id: string;
  dealershipId: string;
  userId: string;
  email: string | null;
  emailDomain: string;
  createdAt: string;
};

export type TeamActor = {
  userId: string;
  email: string;
  rooftops: ReadonlyArray<{ id: string; name?: string; role: string }>;
};

export type TeamStore = {
  insertInvite(row: {
    dealershipId: string;
    email: string;
    role: InviteRole;
    tokenHash: string;
    invitedBy: string;
    expiresAt: string;
  }): Promise<'inserted' | 'unavailable'>;
  listRooftopInvites(dealershipId: string, nowIso: string): Promise<OpenInvite[] | 'unavailable'>;
  revokeInvite(id: string, dealershipId: string, nowIso: string): Promise<'revoked' | 'missing' | 'unavailable'>;
  findByHash(tokenHash: string, nowIso: string): Promise<OpenInvite | null | 'unavailable'>;
  listForEmail(email: string, nowIso: string): Promise<OpenInvite[] | 'unavailable'>;
  acceptInvite(invite: OpenInvite, userId: string, nowIso: string, email: string): Promise<'accepted' | 'missing' | 'unavailable'>;
  findDealershipByDomain(domain: string): Promise<{ id: string; name: string; website: string | null } | null | 'unavailable'>;
  isMember(userId: string, dealershipId: string): Promise<boolean | 'unavailable'>;
  requestJoin(row: { dealershipId: string; userId: string; emailDomain: string }): Promise<'requested' | 'duplicate' | 'unavailable'>;
  listJoinRequests(dealershipId: string): Promise<JoinRequestRow[] | 'unavailable'>;
  decideJoin(input: {
    id: string;
    dealershipId: string;
    actorId: string;
    status: 'approved' | 'denied';
    nowIso: string;
  }): Promise<{ userId: string; emailDomain: string } | 'missing' | 'forbidden' | 'unavailable'>;
  grantMember(userId: string, dealershipId: string, role: InviteRole): Promise<'granted' | 'already' | 'unavailable'>;
  recordVerification(input: {
    userId: string;
    status: 'pending' | 'verified';
    method: 'domain_match' | 'unmatched';
    emailDomain: string;
    matchedDealershipId: string | null;
  }): Promise<'pending' | 'verified' | 'rejected' | 'unavailable'>;
  websiteDomain(dealershipId: string): Promise<string | null | 'unavailable'>;
  emailForUser(userId: string): Promise<string | null | 'unavailable'>;
  /** True when this plus-stripped mailbox is rejected, including a stored key whose auth email later changed. */
  rejectedMailbox(email: string): Promise<boolean | 'unavailable'>;
};

export type TeamDeps = {
  actor: TeamActor;
  store: TeamStore;
  origin: string;
  nowMs?: number;
  limit?: (windows: readonly DurableWindow[]) => Promise<'ok' | 'limited' | 'unavailable'>;
  ipHash?: string;
};

function json(body: Record<string, unknown>, status: number): NextResponse {
  return privateNoStore(NextResponse.json(body, { status }));
}

function rooftopRole(actor: TeamActor, dealershipId: string): string | null {
  return actor.rooftops.find((row) => row.id === dealershipId)?.role ?? null;
}

async function gate(
  deps: TeamDeps,
  windows: readonly DurableWindow[],
): Promise<NextResponse | null> {
  const limit = deps.limit ?? defaultLimit;
  const result = await limit(windows);
  if (result === 'limited') return json({ error: 'rate_limited' }, 429);
  if (result === 'unavailable') return json({ error: 'unavailable' }, 503);
  return null;
}

async function defaultLimit(windows: readonly DurableWindow[]): Promise<'ok' | 'limited' | 'unavailable'> {
  try {
    const blocked = await takeDurableLimits({ windows, nowMs: Date.now() });
    return blocked ? 'limited' : 'ok';
  } catch (error) {
    if (error instanceof DurableRateLimitUnavailable) return 'unavailable';
    return 'unavailable';
  }
}

export function teamIpHash(request: Request): string {
  return hashRateLimitIp(discoverClientIp(request.headers));
}

export async function handleCreateInvite(request: Request, deps: TeamDeps): Promise<NextResponse> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'invalid_body' }, 400);
  }
  const record = body && typeof body === 'object' ? body as { email?: unknown; role?: unknown; dealershipId?: unknown } : {};
  const email = inviteMailbox(record.email);
  const role = inviteRole(record.role);
  const dealershipId = typeof record.dealershipId === 'string' ? record.dealershipId : '';
  if (!email || !role || !dealershipId) return json({ error: 'invalid_body' }, 400);
  if (samePerson(email, deps.actor.email)) return json({ error: 'self_invite' }, 400);
  if (!canInviteRole(rooftopRole(deps.actor, dealershipId))) {
    return json({ error: 'forbidden' }, 403);
  }
  const nowMs = deps.nowMs ?? Date.now();
  const blocked = await gate(deps, inviteWindows({
    ipHash: deps.ipHash ?? 'unknown',
    userId: deps.actor.userId,
    dealershipId,
  }));
  if (blocked) return blocked;
  const token = newInviteToken();
  const saved = await deps.store.insertInvite({
    dealershipId,
    email,
    role,
    tokenHash: hashInviteToken(token),
    invitedBy: deps.actor.userId,
    expiresAt: new Date(nowMs + INVITE_TTL_MS).toISOString(),
  });
  if (saved === 'unavailable') {
    return json({ error: 'team_unavailable', message: 'Invites are not available yet.' }, 503);
  }
  return json({
    ok: true,
    link: inviteLink(deps.origin, token),
    expiresAt: new Date(nowMs + INVITE_TTL_MS).toISOString(),
  }, 200);
}

export async function handleListInvites(dealershipId: string, deps: TeamDeps): Promise<NextResponse> {
  if (!canInviteRole(rooftopRole(deps.actor, dealershipId))) return json({ error: 'forbidden' }, 403);
  const nowIso = new Date(deps.nowMs ?? Date.now()).toISOString();
  const rows = await deps.store.listRooftopInvites(dealershipId, nowIso);
  if (rows === 'unavailable') return json({ error: 'team_unavailable' }, 503);
  const joins = await deps.store.listJoinRequests(dealershipId);
  if (joins === 'unavailable') return json({ error: 'team_unavailable' }, 503);
  return json({
    invites: rows.map(publicInvite),
    joinRequests: joins.map((row) => ({
      id: row.id,
      email: row.email,
      emailDomain: row.emailDomain,
      createdAt: row.createdAt,
    })),
  }, 200);
}

export async function handleRevokeInvite(id: string, dealershipId: string, deps: TeamDeps): Promise<NextResponse> {
  if (!canInviteRole(rooftopRole(deps.actor, dealershipId))) return json({ error: 'forbidden' }, 403);
  const saved = await deps.store.revokeInvite(id, dealershipId, new Date(deps.nowMs ?? Date.now()).toISOString());
  if (saved === 'unavailable') return json({ error: 'team_unavailable' }, 503);
  if (saved === 'missing') return json({ error: 'not_found' }, 404);
  return json({ ok: true }, 200);
}

export async function handleMyInvites(deps: TeamDeps): Promise<NextResponse> {
  const nowIso = new Date(deps.nowMs ?? Date.now()).toISOString();
  const rows = await deps.store.listForEmail(deps.actor.email, nowIso);
  if (rows === 'unavailable') return json({ error: 'team_unavailable' }, 503);
  return json({
    invites: rows.filter((row) => sameMailbox(row.email, deps.actor.email)).map(publicInvite),
  }, 200);
}

export async function handleAcceptInvite(request: Request, deps: TeamDeps): Promise<NextResponse> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'invalid_body' }, 400);
  }
  const record = body && typeof body === 'object' ? body as { token?: unknown; inviteId?: unknown } : {};
  const nowIso = new Date(deps.nowMs ?? Date.now()).toISOString();
  const blocked = await gate(deps, acceptWindows({
    ipHash: deps.ipHash ?? 'unknown',
    userId: deps.actor.userId,
  }));
  if (blocked) return blocked;
  const invite = await inviteFromBody(record, deps, nowIso);
  if (invite === 'unavailable') return json({ error: 'team_unavailable' }, 503);
  if (!invite || !sameMailbox(invite.email, deps.actor.email)) return json({ error: 'not_found' }, 404);
  if (invite.invitedBy && invite.invitedBy === deps.actor.userId) return json({ error: 'not_found' }, 404);
  if (invite.invitedBy) {
    const inviterEmail = await deps.store.emailForUser(invite.invitedBy);
    if (inviterEmail === 'unavailable') return json({ error: 'team_unavailable' }, 503);
    if (inviterEmail && samePerson(inviterEmail, deps.actor.email)) return json({ error: 'not_found' }, 404);
  }
  const mailbox = plainMailbox(deps.actor.email);
  if (!mailbox) return json({ error: 'not_found' }, 404);
  const accepted = await deps.store.acceptInvite(invite, deps.actor.userId, nowIso, mailbox);
  if (accepted === 'missing') return json({ error: 'not_found' }, 404);
  if (accepted === 'unavailable') return json({ error: 'team_unavailable' }, 503);
  const domain = emailDomain(deps.actor.email);
  const website = await deps.store.websiteDomain(invite.dealershipId);
  const matched = website !== 'unavailable' && Boolean(domain) && website === domain;
  const signup = verificationForSignup(matched ? 'website' : 'none', domain);
  const held = await deps.store.rejectedMailbox(mailbox);
  if (held === 'unavailable') return json({ error: 'team_unavailable' }, 503);
  const recorded = await deps.store.recordVerification({
    userId: deps.actor.userId,
    status: held ? 'pending' : signup.status,
    method: signup.method === 'domain_match' ? 'domain_match' : 'unmatched',
    emailDomain: domain ?? '',
    matchedDealershipId: matched ? invite.dealershipId : null,
  });
  return json({
    ok: true,
    redirectTo: recorded === 'verified' ? '/dealer/inbox' : '/dealer/welcome',
  }, 200);
}

export async function handleJoinRequest(request: Request, deps: TeamDeps): Promise<NextResponse> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'invalid_body' }, 400);
  }
  const websiteRaw = body && typeof body === 'object' ? (body as { website?: unknown }).website : null;
  const website = normalizeDealershipWebsite(typeof websiteRaw === 'string' ? websiteRaw : null);
  const domain = emailDomain(deps.actor.email);
  if (!website || !domain || website.registrableDomain !== domain) {
    return json({ error: 'domain_mismatch', message: 'Use the website that matches your work email.' }, 400);
  }
  const dealership = await deps.store.findDealershipByDomain(domain);
  if (dealership === 'unavailable') return json({ error: 'team_unavailable' }, 503);
  if (!dealership) return json({ error: 'not_found', message: 'That dealership is not on Drevvy yet.' }, 404);
  const member = await deps.store.isMember(deps.actor.userId, dealership.id);
  if (member === 'unavailable') return json({ error: 'team_unavailable' }, 503);
  if (member) return json({ error: 'already_member' }, 409);
  const blocked = await gate(deps, joinWindows({
    ipHash: deps.ipHash ?? 'unknown',
    userId: deps.actor.userId,
    dealershipId: dealership.id,
  }));
  if (blocked) return blocked;
  const saved = await deps.store.requestJoin({
    dealershipId: dealership.id,
    userId: deps.actor.userId,
    emailDomain: domain,
  });
  if (saved === 'unavailable') return json({ error: 'team_unavailable' }, 503);
  return json({ ok: true, status: saved === 'duplicate' ? 'pending' : 'requested' }, 200);
}

export async function handleDecideJoin(request: Request, id: string, deps: TeamDeps): Promise<NextResponse> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'invalid_body' }, 400);
  }
  const action = body && typeof body === 'object' ? (body as { action?: unknown; dealershipId?: unknown }) : {};
  const dealershipId = typeof action.dealershipId === 'string' ? action.dealershipId : '';
  const decision = action.action === 'approve' ? 'approved' : action.action === 'deny' ? 'denied' : null;
  if (!decision || !dealershipId) return json({ error: 'invalid_body' }, 400);
  if (!canInviteRole(rooftopRole(deps.actor, dealershipId))) return json({ error: 'forbidden' }, 403);
  const blocked = await gate(deps, decideJoinWindows({
    ipHash: deps.ipHash ?? 'unknown',
    userId: deps.actor.userId,
    dealershipId,
  }));
  if (blocked) return blocked;
  const nowIso = new Date(deps.nowMs ?? Date.now()).toISOString();
  const saved = await deps.store.decideJoin({
    id,
    dealershipId,
    actorId: deps.actor.userId,
    status: decision,
    nowIso,
  });
  if (saved === 'unavailable') return json({ error: 'team_unavailable' }, 503);
  if (saved === 'missing') return json({ error: 'not_found' }, 404);
  if (saved === 'forbidden') return json({ error: 'forbidden' }, 403);
  if (decision === 'approved') {
    const granted = await deps.store.grantMember(saved.userId, dealershipId, 'salesperson');
    if (granted === 'unavailable') return json({ error: 'team_unavailable' }, 503);
    const requester = await deps.store.emailForUser(saved.userId);
    if (requester === 'unavailable') return json({ error: 'team_unavailable' }, 503);
    const held = requester ? await deps.store.rejectedMailbox(requester) : false;
    if (held === 'unavailable') return json({ error: 'team_unavailable' }, 503);
    const signup = verificationForSignup('website', saved.emailDomain);
    await deps.store.recordVerification({
      userId: saved.userId,
      status: held ? 'pending' : signup.status,
      method: signup.method === 'domain_match' ? 'domain_match' : 'unmatched',
      emailDomain: saved.emailDomain,
      matchedDealershipId: dealershipId,
    });
  }
  return json({ ok: true, status: decision }, 200);
}

function publicInvite(row: OpenInvite) {
  return {
    id: row.id,
    dealershipId: row.dealershipId,
    dealershipName: row.dealershipName,
    email: row.email,
    role: row.role,
    expiresAt: row.expiresAt,
  };
}

async function inviteFromBody(
  record: { token?: unknown; inviteId?: unknown },
  deps: TeamDeps,
  nowIso: string,
): Promise<OpenInvite | null | 'unavailable'> {
  if (typeof record.token === 'string' && record.token.length >= 20 && record.token.length <= 200) {
    return deps.store.findByHash(hashInviteToken(record.token), nowIso);
  }
  if (typeof record.inviteId === 'string') {
    const rows = await deps.store.listForEmail(deps.actor.email, nowIso);
    if (rows === 'unavailable') return 'unavailable';
    return rows.find((row) => row.id === record.inviteId) ?? null;
  }
  return null;
}
