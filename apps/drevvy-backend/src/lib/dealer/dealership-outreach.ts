/**
 * Reads dealerships.is_qa and onboard_source for an outbound send.
 * The id is the resolved link's dealership id (uuid) or its MarketCheck id.
 * A missing row, a query error, or more than one row fails closed.
 */

import { createAdminClient } from '@/lib/supabase/admin';

import type { DealershipOutreachRow } from './qa-outreach-guard';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function loadDealershipOutreach(dealerId: string): Promise<DealershipOutreachRow | null> {
  const id = dealerId.trim();
  if (!id) return null;
  const admin = createAdminClient();
  const column = UUID.test(id) ? 'id' : 'marketcheck_dealer_id';
  const { data, error } = await admin
    .from('dealerships')
    .select('is_qa, onboard_source')
    .eq(column, id)
    .limit(2);
  if (error) throw new Error('dealership_outreach_lookup_failed');
  const rows = data ?? [];
  if (rows.length !== 1) return null;
  const row = rows[0] as { is_qa?: unknown; onboard_source?: unknown };
  return {
    isQa: row.is_qa === true,
    onboardSource: typeof row.onboard_source === 'string' ? row.onboard_source : null,
  };
}
