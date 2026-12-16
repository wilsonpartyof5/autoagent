import { NextResponse } from 'next/server';

import { isAllowlistedAdmin } from '@/lib/admin/access';
import { privateNoStore } from '@/lib/http/private-no-store';
import { createAdminClient } from '@/lib/supabase/admin';
import { createClient } from '@/lib/supabase/server';

import {
  approvalDecision,
  DEALER_OVERRIDE_NOTE_REQUIRED,
  DEALER_VIDEO_CALL_REQUIRED,
  decodeReviewCursor,
  reviewLimit,
} from './verification';
import { mailboxKey } from './work-email';
import {
  decideVerification,
  listPendingVerifications,
  markVideoCallDone,
  type PendingReviewRow,
  type VerificationDb,
} from './verification-store';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type ReviewAdmin = { userId: string; email: string };

export type ReviewDeps = {
  identify: () => Promise<ReviewAdmin | NextResponse>;
  db: VerificationDb;
  now?: () => string;
  mailboxKeyForUser?: (userId: string) => Promise<string | null | 'unavailable'>;
  /**
   * True when this plus-stripped mailbox is already rejected.
   * Approve fails closed when this is missing, true, or unavailable.
   */
  rejectedMailbox?: (email: string) => Promise<boolean | 'unavailable'>;
};

function json(body: Record<string, unknown>, status: number): NextResponse {
  return privateNoStore(NextResponse.json(body, { status }));
}

export function publicReviewRow(row: PendingReviewRow) {
  return {
    userId: row.userId,
    email: row.email,
    emailDomain: row.emailDomain,
    status: row.status,
    method: row.method,
    videoCallDone: row.videoCallDone,
    videoCallDoneAt: row.videoCallDoneAt,
    videoCallMarkedBy: row.videoCallMarkedBy,
    createdAt: row.createdAt,
  };
}

export async function handleListPendingDealers(request: Request, deps: ReviewDeps): Promise<NextResponse> {
  const admin = await deps.identify();
  if (admin instanceof NextResponse) return admin;
  const url = new URL(request.url);
  const cursor = decodeReviewCursor(url.searchParams.get('cursor'));
  if (url.searchParams.get('cursor') && !cursor) {
    return json({ error: 'invalid_cursor' }, 400);
  }
  const limit = reviewLimit(url.searchParams.get('limit'));
  try {
    const page = await listPendingVerifications(deps.db, cursor, limit);
    if (page === 'unavailable') {
      return json({ error: 'verification_unavailable', message: 'The review list is not available yet.' }, 503);
    }
    return json({
      dealers: page.items.map(publicReviewRow),
      nextCursor: page.nextCursor,
    }, 200);
  } catch {
    return json({ error: 'verification_unavailable', message: 'The review list is not available yet.' }, 503);
  }
}

export async function handleReviewDecision(
  request: Request,
  userId: string,
  deps: ReviewDeps,
): Promise<NextResponse> {
  const admin = await deps.identify();
  if (admin instanceof NextResponse) return admin;
  if (!UUID.test(userId)) return json({ error: 'not_found' }, 404);
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'invalid_body' }, 400);
  }
  const action = body && typeof body === 'object' ? (body as { action?: unknown }).action : null;
  const note = body && typeof body === 'object' && typeof (body as { note?: unknown }).note === 'string'
    ? (body as { note: string }).note
    : null;
  const override = Boolean(
    body && typeof body === 'object' && (body as { override?: unknown }).override === true,
  );
  const now = deps.now ? deps.now() : new Date().toISOString();

  try {
    if (action === 'video_call') {
      const saved = await markVideoCallDone(deps.db, userId, admin.userId, now);
      if (saved === 'missing') return json({ error: 'not_found' }, 404);
      if (saved === 'unavailable') return json({ error: 'verification_unavailable' }, 503);
      return json({ ok: true, videoCallDone: true, markedBy: admin.userId, markedAt: now }, 200);
    }
    if (action === 'approve' || action === 'reject') {
      if (action === 'approve') {
        const current = await deps.db
          .from('dealer_verifications')
          .select('video_call_done')
          .eq('user_id', userId)
          .maybeSingle();
        if (current.error) return json({ error: 'verification_unavailable' }, 503);
        const row = current.data && typeof current.data === 'object' ? current.data as { video_call_done?: unknown } : null;
        if (!row) return json({ error: 'not_found' }, 404);
        const videoCallDone = row.video_call_done === true;
        const decision = approvalDecision({
          videoCallDone,
          override,
          note,
        });
        if (!decision.ok) {
          const message = decision.error === 'video_call_required'
            ? DEALER_VIDEO_CALL_REQUIRED
            : DEALER_OVERRIDE_NOTE_REQUIRED;
          return json({ error: decision.error, message }, decision.error === 'video_call_required' ? 409 : 400);
        }
        const mailbox = await mailboxKeyFor(deps, userId);
        if (mailbox === 'unavailable' || !mailbox || !deps.rejectedMailbox) {
          return json({ error: 'verification_unavailable' }, 503);
        }
        const held = await deps.rejectedMailbox(mailbox);
        if (held === 'unavailable' || held) return json({ error: 'verification_unavailable' }, 503);
        const saved = await decideVerification(deps.db, {
          userId,
          actorId: admin.userId,
          status: 'verified',
          action: decision.action,
          note: decision.note,
          now,
        });
        if (saved === 'missing') return json({ error: 'not_found' }, 404);
        if (saved === 'unavailable') return json({ error: 'verification_unavailable' }, 503);
        return json({ ok: true, status: 'verified', action: decision.action, approvedBy: admin.userId, approvedAt: now }, 200);
      }
      const key = await mailboxKeyFor(deps, userId);
      if (key === 'unavailable' || !key) return json({ error: 'verification_unavailable' }, 503);
      const saved = await decideVerification(deps.db, {
        userId,
        actorId: admin.userId,
        status: 'rejected',
        action: 'rejected',
        note: note?.trim() ? note.trim().slice(0, 500) : null,
        now,
        mailboxKey: key,
      });
      if (saved === 'missing') return json({ error: 'not_found' }, 404);
      if (saved === 'unavailable') return json({ error: 'verification_unavailable' }, 503);
      return json({ ok: true, status: 'rejected', rejectedBy: admin.userId, rejectedAt: now }, 200);
    }
    return json({ error: 'invalid_body' }, 400);
  } catch {
    return json({ error: 'verification_unavailable' }, 503);
  }
}

async function mailboxKeyFor(deps: ReviewDeps, userId: string): Promise<string | null | 'unavailable'> {
  if (deps.mailboxKeyForUser) return deps.mailboxKeyForUser(userId);
  try {
    const admin = createAdminClient();
    const found = await admin.auth.admin.getUserById(userId);
    if (found.error) return 'unavailable';
    return mailboxKey(found.data.user?.email);
  } catch {
    return 'unavailable';
  }
}

export async function identifyReviewAdmin(
  emails: string | null | undefined = process.env.ADMIN_EMAILS,
): Promise<ReviewAdmin | NextResponse> {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return json({ error: 'unauthorized' }, 401);
    if (!isAllowlistedAdmin(user.email, emails)) {
      return json({ error: 'forbidden', message: 'Platform admin access is required.' }, 403);
    }
    const admin = createAdminClient();
    const role = await admin.from('profiles').select('platform_role').eq('id', user.id).maybeSingle();
    if (role.error) return json({ error: 'unavailable' }, 503);
    const platformRole = role.data && typeof role.data === 'object'
      ? (role.data as { platform_role?: unknown }).platform_role
      : null;
    if (platformRole !== 'platform_admin') {
      return json({ error: 'forbidden', message: 'Platform admin access is required.' }, 403);
    }
    return { userId: user.id, email: user.email ?? '' };
  } catch {
    return json({ error: 'unavailable' }, 503);
  }
}
