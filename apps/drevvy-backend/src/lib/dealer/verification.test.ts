import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { NextResponse } from 'next/server';

import { dealerHomePath } from './dealer-home';
import { dealerDeskWithoutRooftop } from './session';
import { errorStatus } from './mock';
import {
  approvalDecision,
  dealerBookingLink,
  DEALER_VERIFICATION_BOOKING_URL,
  decodeReviewCursor,
  encodeReviewCursor,
  messagingBlockForStatus,
  pageAfter,
  pendingKeysetFilter,
  nextSelfServeVerification,
  verificationForSignup,
} from './verification';
import { handleListPendingDealers, handleReviewDecision } from './verification-review';
import type { VerificationDb } from './verification-store';

const HERE = dirname(fileURLToPath(import.meta.url));
const MIGRATION = join(HERE, '../../../../../supabase/migrations/20261215120000_dealer_verification.sql');
const USER = '11111111-1111-4111-8111-111111111111';
const ADMIN = '22222222-2222-4222-8222-222222222222';

test('only a verified dealer can message shoppers', () => {
  assert.equal(messagingBlockForStatus('verified'), null);
  assert.equal(messagingBlockForStatus('pending'), 'verification_required');
  assert.equal(messagingBlockForStatus('rejected'), 'verification_required');
  assert.equal(messagingBlockForStatus('unknown'), 'verification_required');
  assert.equal(messagingBlockForStatus('unavailable'), 'verification_unavailable');
  assert.equal(errorStatus('verification_required'), 403);
  assert.equal(errorStatus('verification_unavailable'), 503);
  assert.equal(dealerDeskWithoutRooftop('pending'), true);
  assert.equal(dealerDeskWithoutRooftop('rejected'), true);
  assert.equal(dealerDeskWithoutRooftop('verified'), false);
  assert.equal(dealerHomePath({ verificationStatus: 'pending', rooftops: [] }), '/dealer/welcome');
  assert.equal(dealerHomePath({ platformAdmin: true, rooftops: [], verificationStatus: 'pending' }), '/dealer/global');
  assert.equal(verificationForSignup('website').status, 'verified');
  assert.equal(verificationForSignup('alias').method, 'alias_match');
  assert.equal(verificationForSignup('qa').method, 'qa');
  assert.equal(verificationForSignup('none').status, 'pending');
  assert.equal(verificationForSignup('website', 'comcast.net').status, 'pending');
  assert.equal(verificationForSignup('website', 'rockhillgmc.com').status, 'verified');
  assert.deepEqual(nextSelfServeVerification({ current: 'rejected', requested: 'verified', emailDomain: 'rockhillgmc.com' }), {
    action: 'leave',
    status: 'rejected',
  });
});

test('the booking link stays unset and falls back, and approve needs the video call or a note', () => {
  assert.equal(DEALER_VERIFICATION_BOOKING_URL, null);
  assert.equal(dealerBookingLink(null), null);
  assert.equal(dealerBookingLink(''), null);
  assert.equal(dealerBookingLink('http://meet.example/call'), null);
  assert.equal(dealerBookingLink('https://meet.example/call'), 'https://meet.example/call');
  assert.equal(approvalDecision({ videoCallDone: false, override: false, note: null }).ok, false);
  const override = approvalDecision({ videoCallDone: false, override: true, note: 'Met them in person at the store.' });
  assert.equal(override.ok, true);
  if (override.ok) assert.equal(override.action, 'approved_override');
  assert.equal(approvalDecision({ videoCallDone: false, override: true, note: 'no' }).ok, false);
  const done = approvalDecision({ videoCallDone: true, override: false, note: null });
  assert.equal(done.ok, true);
  if (done.ok) assert.equal(done.action, 'approved');
});

test('the review list is keyset paged and a non-admin gets 403', async () => {
  const first = { createdAt: '2026-12-15T00:00:00.000Z', userId: USER };
  const second = { createdAt: '2026-12-15T00:00:01.000Z', userId: ADMIN };
  const page = pageAfter([first, second], 1);
  assert.equal(page.items.length, 1);
  assert.equal(page.nextCursor, encodeReviewCursor(first));
  assert.deepEqual(decodeReviewCursor(page.nextCursor), first);
  const precise = '2026-12-15T00:00:00.123456+00:00';
  const preciseCursor = encodeReviewCursor({ createdAt: precise, userId: USER });
  assert.equal(decodeReviewCursor(preciseCursor)?.createdAt, precise);
  assert.notEqual(decodeReviewCursor(preciseCursor)?.createdAt, new Date(precise).toISOString());
  assert.match(pendingKeysetFilter({ createdAt: precise, userId: USER }) ?? '', /2026-12-15T00:00:00\.123456\+00:00/);
  assert.equal(decodeReviewCursor(encodeReviewCursor({ createdAt: '2026-12-15T00:00:00.1234567Z', userId: USER })), null);
  assert.equal(decodeReviewCursor('not-a-cursor'), null);
  const filter = pendingKeysetFilter(first);
  assert.match(filter ?? '', /created_at\.gt\."2026-12-15T00:00:00.000Z"/);
  assert.equal((filter ?? '').includes('@'), false);

  const denied = NextResponse.json({ error: 'forbidden' }, { status: 403 });
  const response = await handleListPendingDealers(new Request('https://admin.drevvy.com/api/dealer/v1/verification/review'), {
    identify: async () => denied,
    db: unusedDb(),
  });
  assert.equal(response.status, 403);

  const db = memoryReviewDb();
  const opened = await handleListPendingDealers(new Request('https://admin.drevvy.com/api/dealer/v1/verification/review?limit=1'), {
    identify: async () => ({ userId: ADMIN, email: 'admin@drevvy.com' }),
    db: db.db,
  });
  const body = await opened.json() as { dealers: Array<{ userId: string }>; nextCursor: string | null };
  assert.equal(opened.status, 200);
  assert.equal(body.dealers.length, 1);
  assert.equal(body.nextCursor === null, false);

  const blocked = await handleReviewDecision(new Request('https://admin.drevvy.com/api/dealer/v1/verification/review/user', {
    method: 'POST',
    body: JSON.stringify({ action: 'approve' }),
  }), USER, {
    identify: async () => ({ userId: ADMIN, email: 'admin@drevvy.com' }),
    db: db.db,
    now: () => '2026-12-15T01:00:00.000Z',
  });
  assert.equal(blocked.status, 409);

  const approved = await handleReviewDecision(new Request('https://admin.drevvy.com/api/dealer/v1/verification/review/user', {
    method: 'POST',
    body: JSON.stringify({ action: 'approve', override: true, note: 'Known the owner for years.' }),
  }), USER, {
    identify: async () => ({ userId: ADMIN, email: 'admin@drevvy.com' }),
    db: db.db,
    now: () => '2026-12-15T01:00:00.000Z',
    mailboxKeyForUser: async () => 'gm@rockhillgmc.com',
    rejectedMailbox: async () => false,
  });
  const approvedBody = await approved.json() as { action?: string; approvedBy?: string };
  assert.equal(approved.status, 200);
  assert.equal(approvedBody.action, 'approved_override');
  assert.equal(approvedBody.approvedBy, ADMIN);
  assert.equal(db.events.some((event) => event.action === 'approved_override' && event.actor_user_id === ADMIN), true);
  assert.equal(messagingBlockForStatus('verified'), null);

  for (const file of [
    '../../app/api/dealer/v1/verification/review/route.ts',
    '../../app/api/dealer/v1/verification/review/[userId]/route.ts',
  ]) {
    const source = readFileSync(join(HERE, file), 'utf8');
    assert.ok(source.indexOf('identifyReviewAdmin') < source.indexOf('createAdminClient'), file);
  }
});

test('rejection stores the plus-stripped mailbox and does not reject without it', async () => {
  const db = memoryReviewDb();
  const rejected = await handleReviewDecision(new Request('https://admin.drevvy.com/api/dealer/v1/verification/review/user', {
    method: 'POST',
    body: JSON.stringify({ action: 'reject', note: 'Not this rooftop.' }),
  }), USER, {
    identify: async () => ({ userId: ADMIN, email: 'admin@drevvy.com' }),
    db: db.db,
    now: () => '2026-12-15T02:00:00.000Z',
    mailboxKeyForUser: async () => 'owner@rockhillgmc.com',
  });
  assert.equal(rejected.status, 200);
  const row = db.rows.find((item) => item.user_id === USER);
  assert.equal(row?.status, 'rejected');
  assert.equal(row?.mailbox_key, 'owner@rockhillgmc.com');

  const again = await handleReviewDecision(new Request('https://admin.drevvy.com/api/dealer/v1/verification/review/user', {
    method: 'POST',
    body: JSON.stringify({ action: 'reject', note: 'Email changed after the first rejection.' }),
  }), USER, {
    identify: async () => ({ userId: ADMIN, email: 'admin@drevvy.com' }),
    db: db.db,
    now: () => '2026-12-15T03:00:00.000Z',
    mailboxKeyForUser: async () => 'newowner@rockhillgmc.com',
  });
  assert.equal(again.status, 200);
  assert.equal(db.rows.find((item) => item.user_id === USER)?.mailbox_key, 'owner@rockhillgmc.com');

  const closed = memoryReviewDb();
  const blocked = await handleReviewDecision(new Request('https://admin.drevvy.com/api/dealer/v1/verification/review/user', {
    method: 'POST',
    body: JSON.stringify({ action: 'reject' }),
  }), USER, {
    identify: async () => ({ userId: ADMIN, email: 'admin@drevvy.com' }),
    db: closed.db,
    now: () => '2026-12-15T02:00:00.000Z',
    mailboxKeyForUser: async () => 'unavailable',
  });
  assert.equal(blocked.status, 503);
  assert.equal(closed.rows.find((item) => item.user_id === USER)?.status, 'pending');

  const held = memoryReviewDb();
  held.rows.find((item) => item.user_id === USER)!.video_call_done = true;
  const refused = await handleReviewDecision(new Request('https://admin.drevvy.com/api/dealer/v1/verification/review/user', {
    method: 'POST',
    body: JSON.stringify({ action: 'approve' }),
  }), USER, {
    identify: async () => ({ userId: ADMIN, email: 'admin@drevvy.com' }),
    db: held.db,
    now: () => '2026-12-15T04:00:00.000Z',
    mailboxKeyForUser: async () => 'owner+desk@rockhillgmc.com',
    rejectedMailbox: async () => true,
  });
  assert.equal(refused.status, 503);
  assert.equal(held.rows.find((item) => item.user_id === USER)?.status, 'pending');

  const down = memoryReviewDb();
  down.rows.find((item) => item.user_id === USER)!.video_call_done = true;
  const unavailable = await handleReviewDecision(new Request('https://admin.drevvy.com/api/dealer/v1/verification/review/user', {
    method: 'POST',
    body: JSON.stringify({ action: 'approve' }),
  }), USER, {
    identify: async () => ({ userId: ADMIN, email: 'admin@drevvy.com' }),
    db: down.db,
    now: () => '2026-12-15T04:00:00.000Z',
    mailboxKeyForUser: async () => 'owner@rockhillgmc.com',
    rejectedMailbox: async () => 'unavailable',
  });
  assert.equal(unavailable.status, 503);
  assert.equal(down.rows.find((item) => item.user_id === USER)?.status, 'pending');
  const reviewRoute = readFileSync(join(HERE, '../../app/api/dealer/v1/verification/review/[userId]/route.ts'), 'utf8');
  assert.match(reviewRoute, /rejectedMailbox: \(email\) => team\.rejectedMailbox\(email\)/);
  const review = readFileSync(join(HERE, 'verification-review.ts'), 'utf8');
  assert.match(review, /mailboxKey\(found\.data\.user\?\.email\)/);
});

test('verification migration locks the tables down and backfills current members', () => {
  const sql = readFileSync(MIGRATION, 'utf8');
  assert.match(sql, /enable row level security/);
  assert.match(sql, /force row level security/);
  assert.match(sql, /revoke all on table public\.dealer_verifications from public, anon, authenticated/);
  assert.match(sql, /revoke all on table public\.dealer_verification_events from public, anon, authenticated/);
  assert.match(sql, /grant select, insert, update, delete on table public\.dealer_verifications to service_role/);
  assert.match(sql, /grant select, insert on table public\.dealer_verification_events to service_role/);
  assert.match(sql, /dealer_verifications_pending_keyset_idx/);
  assert.match(sql, /where status = 'pending'/);
  assert.match(sql, /dealer_verifications_verified_gate/);
  assert.match(sql, /video_call_done/);
  assert.match(sql, /approval_note is not null/);
  assert.match(sql, /'grandfathered'/);
  assert.match(sql, /on conflict \(user_id\) do nothing/);
  assert.equal(/security definer/i.test(sql), false);
  assert.equal(sql.includes('20261110120000_drevvy_vdp_matches_rls'), false);
  const digest = createHash('sha256').update(sql).digest('hex');
  assert.equal(digest.length, 64);
});

type EventRow = { action?: string; actor_user_id?: string };

function unusedDb(): VerificationDb {
  return { from: () => { throw new Error('should not read'); } } as unknown as VerificationDb;
}

function memoryReviewDb(): {
  db: VerificationDb;
  events: EventRow[];
  rows: Array<{ user_id: string; status: string; mailbox_key: string | null; video_call_done: boolean }>;
} {
  const rows = [
    dbRow(USER, '2026-12-15T00:00:00.000Z', false),
    dbRow(ADMIN, '2026-12-15T00:00:01.000Z', false),
  ];
  const events: EventRow[] = [];
  const db = {
    from(table: string) {
      return {
        select() {
          const state = { status: '' as string, userId: '' };
          const filter = {
            eq(column: string, value: string) {
              if (column === 'status') state.status = value;
              if (column === 'user_id') state.userId = value;
              return filter;
            },
            in() {
              return Promise.resolve({ data: [], error: null });
            },
            or() {
              return filter;
            },
            order() {
              return filter;
            },
            limit(count: number) {
              const matched = rows.filter((row) => row.status === state.status).slice(0, count);
              return Promise.resolve({ data: matched, error: null });
            },
            maybeSingle() {
              return Promise.resolve({
                data: rows.find((row) => row.user_id === state.userId) ?? null,
                error: null,
              });
            },
          };
          return filter;
        },
        insert(row: EventRow) {
          if (table === 'dealer_verification_events') events.push(row);
          return Promise.resolve({ data: null, error: null });
        },
        update(patch: Record<string, unknown>) {
          return {
            eq(_column: string, value: string) {
              const row = rows.find((item) => item.user_id === value);
              if (row && patch.video_call_done === true) row.video_call_done = true;
              if (row && typeof patch.status === 'string') row.status = patch.status;
              if (row && typeof patch.mailbox_key === 'string') row.mailbox_key = patch.mailbox_key;
              return Promise.resolve({ data: null, error: null });
            },
          };
        },
      };
    },
  };
  return { db: db as unknown as VerificationDb, events, rows };
}

function dbRow(userId: string, createdAt: string, videoCallDone: boolean) {
  return {
    user_id: userId,
    status: 'pending',
    method: 'unmatched',
    email_domain: 'rockhillgmc.com',
    video_call_done: videoCallDone,
    video_call_done_at: null,
    video_call_marked_by: null,
    approved_by: null,
    approved_at: null,
    approval_note: null,
    mailbox_key: null as string | null,
    created_at: createdAt,
  };
}
