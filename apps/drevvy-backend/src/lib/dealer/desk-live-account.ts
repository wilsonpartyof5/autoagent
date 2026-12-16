import { createAdminClient } from '@/lib/supabase/admin';

import {
  LIVE_TEAM_ROSTER_CAP,
  liveRooftopDetails,
  liveTeamRoster,
  type LiveRooftopDetail,
  type RosterMembership,
  type StoredRooftopProfile,
  type TeamMemberRow,
} from './desk-pages';
import { dealerDisplayName, isLiveDealerSession, type DealerSession } from './session';
import { createAuthDirectory } from './team-invites-store';

const LOOKUP_BATCH = 100;
const MEMBERSHIP_ROW_LIMIT = 1000;

type QueryResult = { data: unknown; error: { message: string } | null };

type Filter = {
  select: (columns: string) => Filter;
  in: (column: string, values: readonly string[]) => Filter;
  limit: (count: number) => Promise<QueryResult>;
};

type DeskDb = { from: (table: string) => Filter };

export type LiveRosterLoad =
  | { status: 'skipped' }
  | { status: 'unavailable' }
  | { status: 'ready'; people: TeamMemberRow[]; truncated: boolean };

export type LiveRooftopLoad =
  | { status: 'skipped' }
  | { status: 'unavailable'; rows: LiveRooftopDetail[] }
  | { status: 'ready'; rows: LiveRooftopDetail[] };

type AccountDeps = {
  db?: DeskDb;
  emailForUser?: (userId: string) => Promise<string | null | 'unavailable'>;
};

/**
 * Coworkers on the signed-in person's rooftops.
 * Authenticated select on user_dealerships is only that person's own row,
 * so this read uses the service role and then drops every other rooftop id.
 * Names come from auth emails. The rows returned here do not include emails.
 */
export async function loadLiveTeamRoster(
  session: DealerSession | null,
  deps: AccountDeps = {},
): Promise<LiveRosterLoad> {
  if (!isLiveDealerSession(session) || session.rooftops.length === 0) {
    return { status: 'skipped' };
  }

  const db = openDb(deps.db);
  if (!db) {
    logFailure('dealer_team_roster_failed', 'admin client unavailable');
    return { status: 'unavailable' };
  }

  const allowed = new Map(session.rooftops.map((rooftop) => [rooftop.id, rooftop.name]));
  let listed: { userId: string; dealershipId: string; role: string | null }[];
  let hitRowLimit: boolean;
  try {
    const page = await listMemberships(db, [...allowed.keys()]);
    listed = page.rows;
    hitRowLimit = page.hitRowLimit;
  } catch (error) {
    logFailure('dealer_team_roster_failed', errorText(error));
    return { status: 'unavailable' };
  }

  const order = new Map(session.rooftops.map((rooftop, index) => [rooftop.id, index]));
  const scoped = listed
    .filter((row) => allowed.has(row.dealershipId))
    .sort((a, b) => (order.get(a.dealershipId) ?? 0) - (order.get(b.dealershipId) ?? 0) || a.userId.localeCompare(b.userId));
  const userIds = [...new Set(scoped.map((row) => row.userId))].sort();
  const truncated = hitRowLimit || userIds.length > LIVE_TEAM_ROSTER_CAP;
  const visible = new Set(userIds.slice(0, LIVE_TEAM_ROSTER_CAP));
  visible.add(session.userId);

  const emails = await rosterEmails(session, [...visible], deps.emailForUser);
  const memberships: RosterMembership[] = [];
  for (const row of scoped) {
    if (!visible.has(row.userId)) continue;
    memberships.push({
      userId: row.userId,
      displayName: row.userId === session.userId
        ? session.displayName
        : nameFromEmail(emails.get(row.userId) ?? null),
      dealershipId: row.dealershipId,
      dealershipName: allowed.get(row.dealershipId) ?? 'Rooftop',
      role: row.role ?? 'salesperson',
    });
  }

  if (!memberships.some((row) => row.userId === session.userId)) {
    for (const rooftop of session.rooftops) {
      memberships.push({
        userId: session.userId,
        displayName: session.displayName,
        dealershipId: rooftop.id,
        dealershipName: rooftop.name,
        role: rooftop.role,
      });
    }
  }

  return {
    status: 'ready',
    truncated,
    people: liveTeamRoster(memberships, { userId: session.userId, displayName: session.displayName }),
  };
}

/**
 * Website and ZIP already stored on dealerships.
 * Hours, doc fees, and an inventory count are not columns on that table.
 */
export async function loadLiveRooftopProfiles(
  session: DealerSession | null,
  deps: AccountDeps = {},
): Promise<LiveRooftopLoad> {
  if (!isLiveDealerSession(session)) return { status: 'skipped' };
  if (session.rooftops.length === 0) {
    return { status: 'ready', rows: liveRooftopDetails(session, []) };
  }

  const db = openDb(deps.db);
  if (!db) {
    logFailure('dealer_rooftop_profile_failed', 'admin client unavailable');
    return { status: 'unavailable', rows: liveRooftopDetails(session, []) };
  }

  const allowed = new Set(session.rooftops.map((rooftop) => rooftop.id));
  try {
    const profiles = await listDealershipProfiles(db, [...allowed]);
    const scoped = profiles.filter((row) => allowed.has(row.id));
    return { status: 'ready', rows: liveRooftopDetails(session, scoped) };
  } catch (error) {
    logFailure('dealer_rooftop_profile_failed', errorText(error));
    return { status: 'unavailable', rows: liveRooftopDetails(session, []) };
  }
}

function openDb(db: DeskDb | undefined): DeskDb | null {
  if (db) return db;
  try {
    return createAdminClient() as unknown as DeskDb;
  } catch {
    return null;
  }
}

async function listMemberships(
  db: DeskDb,
  dealershipIds: readonly string[],
): Promise<{ rows: Array<{ userId: string; dealershipId: string; role: string | null }>; hitRowLimit: boolean }> {
  const rows: Array<{ userId: string; dealershipId: string; role: string | null }> = [];
  let hitRowLimit = false;
  for (let index = 0; index < dealershipIds.length; index += LOOKUP_BATCH) {
    const batch = dealershipIds.slice(index, index + LOOKUP_BATCH);
    const listed = await db
      .from('user_dealerships')
      .select('user_id, dealership_id, role')
      .in('dealership_id', batch)
      .limit(MEMBERSHIP_ROW_LIMIT);
    if (listed.error) throw new Error(listed.error.message);
    const data = Array.isArray(listed.data) ? listed.data : [];
    if (data.length >= MEMBERSHIP_ROW_LIMIT) hitRowLimit = true;
    for (const row of data) {
      if (!row || typeof row !== 'object') continue;
      const record = row as { user_id?: unknown; dealership_id?: unknown; role?: unknown };
      const userId = text(record.user_id);
      const dealershipId = text(record.dealership_id);
      if (!userId || !dealershipId) continue;
      rows.push({ userId, dealershipId, role: text(record.role) });
    }
  }
  return { rows, hitRowLimit };
}

async function listDealershipProfiles(
  db: DeskDb,
  ids: readonly string[],
): Promise<StoredRooftopProfile[]> {
  const profiles: StoredRooftopProfile[] = [];
  for (let index = 0; index < ids.length; index += LOOKUP_BATCH) {
    const batch = ids.slice(index, index + LOOKUP_BATCH);
    const listed = await db
      .from('dealerships')
      .select('id, marketcheck_website_url, marketcheck_zip')
      .in('id', batch)
      .limit(batch.length);
    if (listed.error) throw new Error(listed.error.message);
    const data = Array.isArray(listed.data) ? listed.data : [];
    for (const row of data) {
      if (!row || typeof row !== 'object') continue;
      const record = row as { id?: unknown; marketcheck_website_url?: unknown; marketcheck_zip?: unknown };
      const id = text(record.id);
      if (!id) continue;
      profiles.push({
        id,
        websiteUrl: text(record.marketcheck_website_url),
        zip: text(record.marketcheck_zip),
      });
    }
  }
  return profiles;
}

async function rosterEmails(
  session: DealerSession,
  userIds: readonly string[],
  emailForUser: AccountDeps['emailForUser'],
): Promise<Map<string, string | null>> {
  const directory = emailForUser ? null : createAuthDirectory();
  const lookup = emailForUser ?? ((userId: string) => (
    directory ? directory.emailForUser(userId) : Promise.resolve('unavailable' as const)
  ));
  const emails = new Map<string, string | null>();
  await Promise.all(userIds.map(async (userId) => {
    if (userId === session.userId) {
      emails.set(userId, session.email || null);
      return;
    }
    try {
      const email = await lookup(userId);
      emails.set(userId, email && email !== 'unavailable' ? email : null);
    } catch {
      emails.set(userId, null);
    }
  }));
  return emails;
}

function nameFromEmail(email: string | null): string {
  if (!email) return 'Teammate';
  const name = dealerDisplayName(email, 'Teammate');
  return name === 'Dealer' ? 'Teammate' : name;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown';
}

function logFailure(event: string, message: string): void {
  console.error(JSON.stringify({ event, message }));
}
