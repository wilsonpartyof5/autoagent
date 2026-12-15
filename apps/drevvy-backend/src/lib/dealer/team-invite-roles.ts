/** Client-safe invite roles. No Node crypto in this file. */

export const INVITE_ROLES = ['gm', 'gsm', 'internet_lead', 'internet_rep', 'salesperson'] as const;
export type InviteRole = (typeof INVITE_ROLES)[number];
