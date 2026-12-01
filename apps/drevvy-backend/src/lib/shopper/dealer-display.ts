/**
 * Public rooftop label for a shopper's own in-network deal.
 *
 * The matched rooftop is `shopper_dealer_conversations.rooftop_id`, which
 * points at `dealerships`. The public business name is `dealerships.name`.
 * Migrations do not add `dealerships.city` or `dealerships.state`. When those
 * columns are missing, the read falls back to `name` and city/state stay
 * null. This file does not grant shopper RLS and does not select contact
 * fields, MarketCheck ids, websites, notes, or salesperson names.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

export type ShopperDealerDisplay = {
  name: string;
  city: string | null;
  state: string | null;
};

/** Three public fields. `id` is only a filter, not part of this list. */
export const DEALERSHIP_PUBLIC_COLUMNS = 'name, city, state';
export const DEALERSHIP_NAME_COLUMN = 'name';
export const CONVERSATION_LINK_COLUMNS = 'deal_id, consumer_user_id, rooftop_id';

const NAME_MAX = 160;
const PLACE_MAX = 80;

export function dealerFromRooftopRow(row: unknown): ShopperDealerDisplay | null {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  const record = row as Record<string, unknown>;
  const name = place(record.name, NAME_MAX);
  if (!name) return null;
  return {
    name,
    city: place(record.city, PLACE_MAX),
    state: place(record.state, PLACE_MAX),
  };
}

function place(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, max);
}

type PostgrestError = { code?: string; message?: string };

function missingCityOrStateColumn(error: PostgrestError | null | undefined): boolean {
  if (!error) return false;
  if (error.code === '42703' || error.code === 'PGRST204') return true;
  const message = error.message ?? '';
  return /column .+ does not exist/i.test(message)
    || /could not find the '.+' column/i.test(message);
}

type LinkRow = {
  deal_id?: unknown;
  consumer_user_id?: unknown;
  rooftop_id?: unknown;
};

/**
 * Rooftop display for deals this shopper owns.
 * A deal with no conversation row (off-network) or an unreadable rooftop is null.
 * Another shopper's conversation is ignored even if the query returns it.
 */
export async function loadOwnedDealDealers(
  supabase: SupabaseClient,
  userId: string,
  dealIds: readonly string[],
): Promise<Map<string, ShopperDealerDisplay | null>> {
  const result = new Map<string, ShopperDealerDisplay | null>();
  const ids = [...new Set(dealIds.filter((id) => typeof id === 'string' && id.length > 0))];
  for (const id of ids) result.set(id, null);
  if (ids.length === 0) return result;

  const rooftopByDeal = new Map<string, string>();
  for (const dealId of ids) {
    const loaded = await supabase
      .from('shopper_dealer_conversations')
      .select(CONVERSATION_LINK_COLUMNS)
      .eq('deal_id', dealId)
      .eq('consumer_user_id', userId)
      .maybeSingle();
    if (loaded.error) {
      console.error(JSON.stringify({
        event: 'shopper_dealer_display_failed',
        dealId,
        message: loaded.error.message,
      }));
      continue;
    }
    const row = loaded.data as LinkRow | null;
    if (!row || row.consumer_user_id !== userId) continue;
    const rooftopId = typeof row.rooftop_id === 'string' ? row.rooftop_id : '';
    if (!rooftopId) continue;
    rooftopByDeal.set(dealId, rooftopId);
  }

  const displays = new Map<string, ShopperDealerDisplay | null>();
  for (const rooftopId of new Set(rooftopByDeal.values())) {
    displays.set(rooftopId, await loadRooftopPublicDealer(supabase, rooftopId));
  }
  for (const [dealId, rooftopId] of rooftopByDeal) {
    result.set(dealId, displays.get(rooftopId) ?? null);
  }
  return result;
}

/** Service-role read of one onboarded rooftop. Selects only the public columns. */
export async function loadRooftopPublicDealer(
  supabase: SupabaseClient,
  rooftopId: string,
): Promise<ShopperDealerDisplay | null> {
  const id = rooftopId.trim();
  if (!id) return null;

  const wide = await supabase
    .from('dealerships')
    .select(DEALERSHIP_PUBLIC_COLUMNS)
    .eq('id', id)
    .maybeSingle();
  if (wide.error && missingCityOrStateColumn(wide.error)) {
    const narrow = await supabase
      .from('dealerships')
      .select(DEALERSHIP_NAME_COLUMN)
      .eq('id', id)
      .maybeSingle();
    if (narrow.error) {
      console.error(JSON.stringify({
        event: 'shopper_dealer_display_failed',
        message: narrow.error.message,
      }));
      return null;
    }
    return dealerFromRooftopRow(narrow.data);
  }
  if (wide.error) {
    console.error(JSON.stringify({
      event: 'shopper_dealer_display_failed',
      message: wide.error.message,
    }));
    return null;
  }
  return dealerFromRooftopRow(wide.data);
}
