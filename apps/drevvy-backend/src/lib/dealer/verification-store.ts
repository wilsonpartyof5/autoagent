import { createAdminClient } from '@/lib/supabase/admin';

import {
  missingVerificationRelation,
  pageAfter,
  pendingKeysetFilter,
  type ReviewCursor,
  type VerificationMethod,
  type VerificationState,
} from './verification';

export type VerificationRecord = {
  userId: string;
  status: 'pending' | 'verified' | 'rejected';
  method: VerificationMethod;
  emailDomain: string | null;
  videoCallDone: boolean;
  videoCallDoneAt: string | null;
  videoCallMarkedBy: string | null;
  approvedBy: string | null;
  approvedAt: string | null;
  approvalNote: string | null;
  createdAt: string;
};

export type PendingReviewRow = VerificationRecord & {
  email: string | null;
};

type QueryResult = { data: unknown; error: { message: string } | null };

type Filter = {
  eq: (column: string, value: string) => Filter & PromiseLike<QueryResult>;
  in: (column: string, values: readonly string[]) => PromiseLike<QueryResult>;
  or: (filters: string) => Filter & PromiseLike<QueryResult>;
  order: (column: string, options: { ascending: boolean }) => Filter;
  limit: (count: number) => Filter & PromiseLike<QueryResult>;
  maybeSingle: () => PromiseLike<QueryResult>;
};

export type VerificationDb = {
  from: (table: string) => {
    select: (columns: string) => Filter;
    insert: (row: Record<string, unknown>) => PromiseLike<QueryResult>;
    update: (row: Record<string, unknown>) => {
      eq: (column: string, value: string) => PromiseLike<QueryResult>;
    };
  };
};

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

function statusOf(value: unknown): VerificationRecord['status'] | null {
  return value === 'pending' || value === 'verified' || value === 'rejected' ? value : null;
}

function methodOf(value: unknown): VerificationMethod {
  if (value === 'domain_match' || value === 'alias_match' || value === 'qa' || value === 'grandfathered' || value === 'unmatched') {
    return value;
  }
  return 'unmatched';
}

function recordFrom(row: unknown): VerificationRecord | null {
  if (!row || typeof row !== 'object') return null;
  const record = row as Record<string, unknown>;
  const userId = text(record.user_id);
  const status = statusOf(record.status);
  const createdAt = text(record.created_at);
  if (!userId || !status || !createdAt) return null;
  return {
    userId,
    status,
    method: methodOf(record.method),
    emailDomain: text(record.email_domain),
    videoCallDone: record.video_call_done === true,
    videoCallDoneAt: text(record.video_call_done_at),
    videoCallMarkedBy: text(record.video_call_marked_by),
    approvedBy: text(record.approved_by),
    approvedAt: text(record.approved_at),
    approvalNote: text(record.approval_note),
    createdAt,
  };
}

export async function readVerificationState(userId: string, db: VerificationDb): Promise<VerificationState> {
  const result = await db
    .from('dealer_verifications')
    .select('status')
    .eq('user_id', userId)
    .maybeSingle();
  if (result.error) {
    if (missingVerificationRelation(result.error.message)) return 'unavailable';
    return 'unavailable';
  }
  const status = statusOf(result.data && typeof result.data === 'object'
    ? (result.data as { status?: unknown }).status
    : null);
  return status ?? 'unknown';
}

export async function readDealerVerification(userId: string): Promise<VerificationState> {
  if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    return 'unavailable';
  }
  try {
    return await readVerificationState(userId, createAdminClient() as unknown as VerificationDb);
  } catch {
    return 'unavailable';
  }
}

const REVIEW_COLUMNS = 'user_id, status, method, email_domain, video_call_done, video_call_done_at, video_call_marked_by, approved_by, approved_at, approval_note, created_at';

export async function listPendingVerifications(
  db: VerificationDb,
  cursor: ReviewCursor | null,
  limit: number,
): Promise<{ items: PendingReviewRow[]; nextCursor: string | null } | 'unavailable'> {
  let filter = db
    .from('dealer_verifications')
    .select(REVIEW_COLUMNS)
    .eq('status', 'pending') as Filter;
  const keyset = pendingKeysetFilter(cursor);
  if (keyset) filter = filter.or(keyset);
  const listed = await filter.order('created_at', { ascending: true }).order('user_id', { ascending: true }).limit(limit + 1);
  if (listed.error) {
    if (missingVerificationRelation(listed.error.message)) return 'unavailable';
    return 'unavailable';
  }
  const rows = (Array.isArray(listed.data) ? listed.data : []).flatMap((row) => {
    const record = recordFrom(row);
    return record ? [record] : [];
  });
  const page = pageAfter(rows, limit);
  const emails = await emailsFor(db, page.items.map((row) => row.userId));
  return {
    items: page.items.map((row) => ({ ...row, email: emails.get(row.userId) ?? null })),
    nextCursor: page.nextCursor,
  };
}

async function emailsFor(db: VerificationDb, userIds: string[]): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  if (userIds.length === 0) return found;
  const result = await db.from('profiles').select('id, email').in('id', userIds);
  if (result.error || !Array.isArray(result.data)) return found;
  for (const row of result.data) {
    if (!row || typeof row !== 'object') continue;
    const record = row as { id?: unknown; email?: unknown };
    if (typeof record.id === 'string' && typeof record.email === 'string') {
      found.set(record.id, record.email);
    }
  }
  return found;
}

export async function markVideoCallDone(
  db: VerificationDb,
  userId: string,
  actorId: string,
  now: string,
): Promise<'updated' | 'missing' | 'unavailable'> {
  const current = await readVerificationState(userId, db);
  if (current === 'unavailable') return 'unavailable';
  if (current === 'unknown') return 'missing';
  const saved = await db.from('dealer_verifications').update({
    video_call_done: true,
    video_call_done_at: now,
    video_call_marked_by: actorId,
    updated_at: now,
  }).eq('user_id', userId);
  if (saved.error) return missingVerificationRelation(saved.error.message) ? 'unavailable' : 'unavailable';
  const event = await db.from('dealer_verification_events').insert({
    subject_user_id: userId,
    action: 'video_call_done',
    actor_user_id: actorId,
    note: null,
  });
  if (event.error && !missingVerificationRelation(event.error.message)) return 'unavailable';
  return 'updated';
}

export async function decideVerification(
  db: VerificationDb,
  input: {
    userId: string;
    actorId: string;
    status: 'verified' | 'rejected';
    action: 'approved' | 'approved_override' | 'rejected';
    note: string | null;
    now: string;
    mailboxKey?: string | null;
  },
): Promise<'updated' | 'missing' | 'unavailable'> {
  const current = await readVerificationState(input.userId, db);
  if (current === 'unavailable') return 'unavailable';
  if (current === 'unknown') return 'missing';
  const patch: Record<string, unknown> = {
    status: input.status,
    updated_at: input.now,
  };
  if (input.status === 'verified') {
    patch.approved_by = input.actorId;
    patch.approved_at = input.now;
    patch.approval_note = input.note;
  } else {
    const keyed = await db
      .from('dealer_verifications')
      .select('mailbox_key')
      .eq('user_id', input.userId)
      .maybeSingle();
    if (keyed.error) return 'unavailable';
    const currentKey = text(
      keyed.data && typeof keyed.data === 'object'
        ? (keyed.data as { mailbox_key?: unknown }).mailbox_key
        : null,
    );
    patch.rejected_by = input.actorId;
    patch.rejected_at = input.now;
    patch.approval_note = input.note;
    if (!currentKey) {
      if (!input.mailboxKey) return 'unavailable';
      patch.mailbox_key = input.mailboxKey;
    }
  }
  const saved = await db.from('dealer_verifications').update(patch).eq('user_id', input.userId);
  if (saved.error) return 'unavailable';
  const event = await db.from('dealer_verification_events').insert({
    subject_user_id: input.userId,
    action: input.action,
    actor_user_id: input.actorId,
    note: input.note,
  });
  if (event.error && !missingVerificationRelation(event.error.message)) return 'unavailable';
  return 'updated';
}
