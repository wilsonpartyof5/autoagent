import { DEALER_ROLES, DEMO_GROUP, DEMO_ROOFTOPS, DEMO_TEAM, TERMS_VERSION } from './demo-org';
import { dealerRoleLabel, mapCanonicalDealerRole } from './roles';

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
  name: string;
  role: string;
  rooftops: string;
  status: string;
};

export function teamMembers(session: DeskAccount): TeamMemberRow[] {
  if (session?.source === 'live') {
    const names = session.rooftops.map((rooftop) => rooftop.name);
    return [{
      name: session.displayName,
      role: roleLabel(session.role),
      rooftops: names.length > 0 ? names.join(', ') : 'No rooftop yet',
      status: 'Signed in',
    }];
  }
  return DEMO_TEAM.map((person) => ({
    name: person.name,
    role: person.role,
    rooftops: person.rooftops,
    status: person.status,
  }));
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
