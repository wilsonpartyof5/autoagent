/**
 * Public rooftop label for a shopper's own in-network deal.
 *
 * The matched rooftop is `shopper_dealer_conversations.rooftop_id`, which
 * points at `dealerships`. The public business name is `dealerships.name`.
 * Migrations do not add `dealerships.city` or `dealerships.state`. When those
 * columns are missing, the read falls back to `name` and city/state stay
 * null. This file does not grant shopper RLS and does not select contact
 * fields, MarketCheck ids, websites, notes, or salesperson names.
 *
 * A passed rooftop id is not a source. The conversation row must belong to
 * the verified shopper (`consumer_user_id`).
 */

import type { SupabaseClient } from '@supabase/supabase-js';

export type ShopperDealerDisplay = {
  name: string;
  city: string | null;
  state: string | null;
};

/**
 * Lifecycle fields a later reveal gate can read. Callers pass them when
 * they already have the row. This module does not query them.
 */
export type DealerRevealTiming = {
  dealerRevealed: boolean;
  offerForwardedAt: string | null;
};

/** Three public fields. `id` is only a filter, not part of this list. */
export const DEALERSHIP_PUBLIC_COLUMNS = 'name, city, state';
export const DEALERSHIP_NAME_COLUMN = 'name';
/** `id` joins the batch back to the conversation. It is not returned. */
export const DEALERSHIP_BATCH_COLUMNS = 'id, name, city, state';
export const DEALERSHIP_BATCH_NAME_COLUMNS = 'id, name';
export const CONVERSATION_LINK_COLUMNS = 'deal_id, consumer_user_id, rooftop_id';

/** One conversation query covers at most this many deals. The rest stay null. */
export const OWNED_DEAL_DEALER_CAP = 100;

const NAME_MAX = 160;
const PLACE_MAX = 80;

export function dealerRevealTiming(
  record: { dealerRevealed?: boolean; offerForwardedAt?: string | null } | null | undefined,
): DealerRevealTiming | null {
  if (!record) return null;
  return {
    dealerRevealed: record.dealerRevealed === true,
    offerForwardedAt: typeof record.offerForwardedAt === 'string' ? record.offerForwardedAt : null,
  };
}

/**
 * The only place that decides whether a resolved public rooftop label is
 * returned to the shopper.
 *
 * Current decision: return the label as soon as the owned rooftop is known.
 * Do not add a dealerRevealed or offerForwardedAt check anywhere else. When
 * that timing is approved, the gate goes in this function.
 */
export function revealShopperDealer(
  display: ShopperDealerDisplay | null,
  _timing?: DealerRevealTiming | null,
): ShopperDealerDisplay | null {
  if (!display) return null;
  return {
    name: display.name,
    city: display.city,
    state: display.state,
  };
}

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

type QueryResult = { data: unknown; error: PostgrestError | null };

function logDisplayFailure(message: string, dealId?: string): void {
  console.error(JSON.stringify({
    event: 'shopper_dealer_display_failed',
    ...(dealId ? { dealId } : {}),
    message,
  }));
}

/**
 * Rooftop display for deals this shopper owns.
 * One conversation query, filtered by consumer_user_id, capped at
 * OWNED_DEAL_DEALER_CAP. A deal with no owned conversation (off-network),
 * past the cap, or an unreadable rooftop is null.
 */
export async function loadOwnedDealDealers(
  supabase: SupabaseClient,
  userId: string,
  dealIds: readonly string[],
): Promise<Map<string, ShopperDealerDisplay | null>> {
  const result = new Map<string, ShopperDealerDisplay | null>();
  const ids = [...new Set(dealIds.filter((id) => typeof id === 'string' && id.length > 0))];
  for (const id of ids) result.set(id, null);
  const queried = ids.slice(0, OWNED_DEAL_DEALER_CAP);
  if (queried.length === 0 || !userId) return result;

  let rows: LinkRow[] = [];
  try {
    const loaded = await supabase
      .from('shopper_dealer_conversations')
      .select(CONVERSATION_LINK_COLUMNS)
      .in('deal_id', queried)
      .eq('consumer_user_id', userId)
      .limit(OWNED_DEAL_DEALER_CAP) as QueryResult;
    if (!loaded || loaded.error) {
      logDisplayFailure(loaded?.error?.message ?? 'empty conversation read');
      return result;
    }
    rows = Array.isArray(loaded.data) ? loaded.data as LinkRow[] : [];
  } catch (error) {
    logDisplayFailure(error instanceof Error ? error.message : 'conversation read failed');
    return result;
  }

  const rooftopByDeal = new Map<string, string>();
  for (const row of rows) {
    if (row.consumer_user_id !== userId) continue;
    const dealId = typeof row.deal_id === 'string' ? row.deal_id : '';
    const rooftopId = typeof row.rooftop_id === 'string' ? row.rooftop_id : '';
    if (!dealId || !queried.includes(dealId) || !rooftopId) continue;
    rooftopByDeal.set(dealId, rooftopId);
  }

  const displays = await loadRooftopPublicDealers(supabase, [...rooftopByDeal.values()]);
  for (const [dealId, rooftopId] of rooftopByDeal) {
    result.set(dealId, displays.get(rooftopId) ?? null);
  }
  return result;
}

async function loadRooftopPublicDealers(
  supabase: SupabaseClient,
  rooftopIds: readonly string[],
): Promise<Map<string, ShopperDealerDisplay | null>> {
  const ids = [...new Set(rooftopIds.map((id) => id.trim()).filter((id) => id.length > 0))]
    .slice(0, OWNED_DEAL_DEALER_CAP);
  const result = new Map<string, ShopperDealerDisplay | null>();
  for (const id of ids) result.set(id, null);
  if (ids.length === 0) return result;

  const apply = (data: unknown) => {
    if (!Array.isArray(data)) return;
    for (const row of data) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
      const id = typeof (row as { id?: unknown }).id === 'string' ? (row as { id: string }).id : '';
      if (!id || !result.has(id)) continue;
      result.set(id, dealerFromRooftopRow(row));
    }
  };

  try {
    const wide = await supabase
      .from('dealerships')
      .select(DEALERSHIP_BATCH_COLUMNS)
      .in('id', ids)
      .limit(OWNED_DEAL_DEALER_CAP) as QueryResult;
    if (wide?.error && missingCityOrStateColumn(wide.error)) {
      const narrow = await supabase
        .from('dealerships')
        .select(DEALERSHIP_BATCH_NAME_COLUMNS)
        .in('id', ids)
        .limit(OWNED_DEAL_DEALER_CAP) as QueryResult;
      if (!narrow || narrow.error) {
        logDisplayFailure(narrow?.error?.message ?? 'empty rooftop read');
        return result;
      }
      apply(narrow.data);
      return result;
    }
    if (!wide || wide.error) {
      logDisplayFailure(wide?.error?.message ?? 'empty rooftop read');
      return result;
    }
    apply(wide.data);
  } catch (error) {
    logDisplayFailure(error instanceof Error ? error.message : 'rooftop read failed');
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

  try {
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
        logDisplayFailure(narrow.error.message);
        return null;
      }
      return dealerFromRooftopRow(narrow.data);
    }
    if (wide.error) {
      logDisplayFailure(wide.error.message);
      return null;
    }
    return dealerFromRooftopRow(wide.data);
  } catch (error) {
    logDisplayFailure(error instanceof Error ? error.message : 'rooftop read failed');
    return null;
  }
}
