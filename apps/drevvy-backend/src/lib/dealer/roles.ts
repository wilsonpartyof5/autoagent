/**
 * Canonical per-rooftop roles. Alpha Admin is not one of these.
 * profiles.platform_role is the only platform-admin signal.
 */

export const CANONICAL_DEALER_ROLES = [
  'owner',
  'gm',
  'gsm',
  'internet_lead',
  'internet_rep',
  'salesperson',
] as const;

export type DealerRole = (typeof CANONICAL_DEALER_ROLES)[number];

export type DealerPermission =
  | 'billing'
  | 'store_delete'
  | 'manage_roles'
  | 'view_team_performance'
  | 'manage_internet_team'
  | 'mark_sold'
  | 'assign_leads'
  | 'view_all_sales_leads'
  | 'view_all_internet_leads'
  | 'otd_quotes'
  | 'assigned_chats_only'
  | 'cross_rooftop'
  | 'group_access';

export type DealerRoleProfile = {
  id: DealerRole;
  label: string;
  scope: string;
};

export const DEALER_ROLE_PROFILES: readonly DealerRoleProfile[] = [
  {
    id: 'owner',
    label: 'Owner / Dealer Principal',
    scope: 'Group and rooftop, billing, team, every rooftop in the group',
  },
  {
    id: 'gm',
    label: 'GM / General Manager',
    scope: 'This rooftop, billing, team, every lead and the rooftop analytics',
  },
  {
    id: 'gsm',
    label: 'General Sales Manager',
    scope: 'Sales and internet leads, mark sold, team performance',
  },
  {
    id: 'internet_lead',
    label: 'Internet Team Lead / BDC Manager',
    scope: 'Internet team, all internet leads, assignment, response time',
  },
  {
    id: 'internet_rep',
    label: 'Internet Team Employee / BDC Rep',
    scope: 'Assigned and pool internet chats, OTD quotes',
  },
  {
    id: 'salesperson',
    label: 'Salesperson',
    scope: 'Assigned chats and OTD quotes on this rooftop',
  },
];

const ROLE_PERMISSIONS: Record<DealerRole, readonly DealerPermission[]> = {
  owner: [
    'billing',
    'store_delete',
    'manage_roles',
    'view_team_performance',
    'manage_internet_team',
    'mark_sold',
    'assign_leads',
    'view_all_sales_leads',
    'view_all_internet_leads',
    'otd_quotes',
    'cross_rooftop',
    'group_access',
  ],
  gm: [
    'billing',
    'store_delete',
    'manage_roles',
    'view_team_performance',
    'manage_internet_team',
    'mark_sold',
    'assign_leads',
    'view_all_sales_leads',
    'view_all_internet_leads',
    'otd_quotes',
  ],
  gsm: [
    'view_team_performance',
    'mark_sold',
    'assign_leads',
    'view_all_sales_leads',
    'view_all_internet_leads',
    'otd_quotes',
  ],
  internet_lead: [
    'view_team_performance',
    'manage_internet_team',
    'assign_leads',
    'view_all_internet_leads',
    'otd_quotes',
  ],
  internet_rep: [
    'otd_quotes',
    'assigned_chats_only',
  ],
  salesperson: [
    'otd_quotes',
    'assigned_chats_only',
  ],
};

const LEGACY_ROLE_MAP: Record<string, DealerRole> = {
  owner: 'owner',
  gm: 'gm',
  owner_gm: 'gm',
  general_manager: 'gm',
  gsm: 'gsm',
  sales_manager: 'gsm',
  general_sales_manager: 'gsm',
  manager: 'gsm',
  internet_lead: 'internet_lead',
  bdc_manager: 'internet_lead',
  internet_manager: 'internet_lead',
  internet_rep: 'internet_rep',
  bdc: 'internet_rep',
  internet: 'internet_rep',
  salesperson: 'salesperson',
  sales: 'salesperson',
};

export function mapCanonicalDealerRole(raw: string | null | undefined): DealerRole {
  const value = (raw ?? '').trim().toLowerCase().replace(/[\s/-]+/g, '_');
  return LEGACY_ROLE_MAP[value] ?? 'salesperson';
}

export function highestDealerRole(roles: readonly DealerRole[]): DealerRole {
  for (const role of CANONICAL_DEALER_ROLES) {
    if (roles.includes(role)) return role;
  }
  return 'salesperson';
}

export function roleHasPermission(role: DealerRole, permission: DealerPermission): boolean {
  return ROLE_PERMISSIONS[role].includes(permission);
}

export function permissionsFor(role: DealerRole): readonly DealerPermission[] {
  return ROLE_PERMISSIONS[role];
}

/** Owner and GM can flip among rooftops they already belong to. */
export function roleMaySwitchAllMemberships(role: DealerRole): boolean {
  return role === 'owner' || role === 'gm';
}

/** Billing and mark-sold on one rooftop. Legacy owner_gm is already mapped to gm. */
export function roleIsOwnerOrGm(role: DealerRole): boolean {
  return role === 'owner' || role === 'gm';
}

export function dealerRoleLabel(role: DealerRole): string {
  return DEALER_ROLE_PROFILES.find((profile) => profile.id === role)?.label ?? role;
}
