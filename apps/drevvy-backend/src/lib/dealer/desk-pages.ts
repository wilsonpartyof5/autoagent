import { DEALER_ROLES, DEMO_GROUP, DEMO_ROOFTOPS, DEMO_TEAM, TERMS_VERSION } from './demo-org';
import { dealerRoleLabel, highestDealerRole, mapCanonicalDealerRole } from './roles';

/** Live memberships never fall through to the invite-walkthrough fixtures. */
export type DeskMode = 'live' | 'demo';

export type DeskAccount = {
  source: 'live' | 'demo';
  displayName: string;
  role: string;
  rooftops: ReadonlyArray<{ id: string; name: string; role: string }>;
} | null;

export function deskMode(session: { source: 'live' | 'demo' } | null): DeskMode {
  return session?.source === 'live' ? 'live' : 'demo';
}

export function roleLabel(role: string): string {
  const demo = DEALER_ROLES.find((item) => item.id === role)?.label;
  if (demo) return demo;
  return dealerRoleLabel(mapCanonicalDealerRole(role));
}

export type TeamMemberRow = {
  key: string;
  name: string;
  role: string;
  rooftops: string;
  status: string;
};

/** Auth lookups for one Team page. Past this, the page says the list stopped. */
export const LIVE_TEAM_ROSTER_CAP = 200;

export const LIVE_TEAM_READY =
  'People on your rooftops. Names come from each work email. Email addresses are not listed here.';

export const LIVE_TEAM_UNAVAILABLE =
  'The rest of the team could not be loaded. This list is only you.';

export const LIVE_TEAM_EMPTY =
  'No rooftop is on this account yet, so this list is only you.';

export const LIVE_TEAM_TRUNCATED =
  `This list stops at ${LIVE_TEAM_ROSTER_CAP} people. Names come from each work email. Email addresses are not listed here.`;

export const LIVE_ROOFTOP_STORED_GAP =
  'Hours and doc fees are not stored. Inventory is not connected on this page.';

export const LIVE_ROOFTOP_LOAD_GAP =
  'Website and ZIP could not be loaded. Hours and doc fees are not stored. Inventory is not connected on this page.';

export const LIVE_SETTINGS_NAME =
  'Signed in with your work email. A custom name is not stored, so this field is not saved.';

export const LIVE_SETTINGS_NOTIFICATIONS =
  'Not saved. Notification preferences are not stored on the account.';

export function teamMembers(session: DeskAccount): TeamMemberRow[] {
  if (session?.source === 'live') {
    const names = session.rooftops.map((rooftop) => rooftop.name);
    return [{
      key: 'self',
      name: session.displayName,
      role: roleLabel(session.role),
      rooftops: names.length > 0 ? names.join(', ') : 'No rooftop yet',
      status: 'Signed in',
    }];
  }
  return DEMO_TEAM.map((person) => ({
    key: person.name,
    name: person.name,
    role: person.role,
    rooftops: person.rooftops,
    status: person.status,
  }));
}

export type RosterMembership = {
  userId: string;
  displayName: string;
  dealershipId: string;
  dealershipName: string;
  role: string;
};

/**
 * One row per person on the viewer's rooftops.
 * Display names are already derived. This does not accept email addresses.
 */
export function liveTeamRoster(
  memberships: readonly RosterMembership[],
  viewer: { userId: string; displayName: string },
): TeamMemberRow[] {
  const grouped = new Map<string, RosterMembership[]>();
  for (const row of memberships) {
    const list = grouped.get(row.userId) ?? [];
    list.push(row);
    grouped.set(row.userId, list);
  }

  const people: TeamMemberRow[] = [];
  for (const [userId, rows] of grouped) {
    const role = roleLabel(highestDealerRole(rows.map((row) => mapCanonicalDealerRole(row.role))));
    const rooftopNames: string[] = [];
    for (const row of rows) {
      if (!rooftopNames.includes(row.dealershipName)) rooftopNames.push(row.dealershipName);
    }
    const isViewer = userId === viewer.userId;
    people.push({
      key: userId,
      name: isViewer ? viewer.displayName : (rows[0]?.displayName || 'Teammate'),
      role,
      rooftops: rooftopNames.length > 0 ? rooftopNames.join(', ') : 'No rooftop yet',
      status: isViewer ? 'Signed in' : 'On the account',
    });
  }

  people.sort((a, b) => {
    if (a.key === viewer.userId) return -1;
    if (b.key === viewer.userId) return 1;
    return a.name.localeCompare(b.name) || a.key.localeCompare(b.key);
  });
  return people;
}

export function demoInviteRooftops(): Array<{ id: string; name: string }> {
  return DEMO_ROOFTOPS.map((rooftop) => ({ id: rooftop.id, name: rooftop.name }));
}

export type LiveRooftopRow = {
  id: string;
  name: string;
  role: string;
};

export type DemoRooftopRow = {
  id: string;
  name: string;
  city: string;
  hours: string;
  docFee: string;
  vehicles: number;
  terms: string;
};

export function liveRooftops(session: DeskAccount): LiveRooftopRow[] {
  if (session?.source !== 'live') return [];
  return session.rooftops.map((rooftop) => ({
    id: rooftop.id,
    name: rooftop.name,
    role: roleLabel(rooftop.role),
  }));
}

export type LiveRooftopDetail = LiveRooftopRow & {
  website: string | null;
  zip: string | null;
};

export type StoredRooftopProfile = {
  id: string;
  websiteUrl: string | null;
  zip: string | null;
};

/** Session rooftops only. Stored website and ZIP attach when that rooftop id matches. */
export function liveRooftopDetails(
  session: DeskAccount,
  stored: readonly StoredRooftopProfile[],
): LiveRooftopDetail[] {
  const byId = new Map(stored.map((row) => [row.id, row]));
  return liveRooftops(session).map((rooftop) => {
    const extra = byId.get(rooftop.id);
    return {
      ...rooftop,
      website: blankToNull(extra?.websiteUrl),
      zip: blankToNull(extra?.zip),
    };
  });
}

function blankToNull(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed.length > 0 ? trimmed : null;
}

export function demoRooftopTable(): { groupName: string; rows: DemoRooftopRow[] } {
  return {
    groupName: DEMO_GROUP.name,
    rows: DEMO_ROOFTOPS.map((rooftop) => ({
      id: rooftop.id,
      name: rooftop.name,
      city: rooftop.city,
      hours: rooftop.hours,
      docFee: rooftop.docFee,
      vehicles: rooftop.vehicles,
      terms: TERMS_VERSION,
    })),
  };
}

/**
 * The Visa 4242 placeholder is the demo walkthrough only.
 * A live snapshot never shows it, even if a caller still attaches the object.
 */
export function showsPlaceholderCard(billing: {
  source: 'live' | 'mock';
  paymentMethod: { placeholder?: boolean } | null;
}): boolean {
  return billing.source !== 'live' && billing.paymentMethod != null;
}

export function resolveGlassRooftops(
  rooftops: ReadonlyArray<{ id: string; name: string }> | undefined,
  allowDemoFixtures: boolean,
): Array<{ id: string; name: string }> {
  if (rooftops && rooftops.length > 0) {
    return rooftops.map((rooftop) => ({ id: rooftop.id, name: rooftop.name }));
  }
  if (!allowDemoFixtures) return [];
  return DEMO_ROOFTOPS.map((rooftop) => ({ id: rooftop.id, name: rooftop.name }));
}
