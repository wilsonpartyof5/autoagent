import { createAdminClient } from '@/lib/supabase/admin';

import {
  ShopperDealConflict,
  ShopperDealError,
  type ShopperDealRepository,
  type ShopperDealRow,
} from './deals';

// Lifecycle columns stay off this query until 20261012183301_deal_lifecycle.sql is applied.
const COLUMNS = 'id, consumer_user_id, listing_id, status, outreach_locked_until_paid, vehicle_snapshot, created_at, updated_at';

type DealTableRow = {
  id: string;
  consumer_user_id: string;
  listing_id: string;
  status: string;
  outreach_locked_until_paid: boolean;
  vehicle_snapshot: unknown;
  created_at: string;
  updated_at: string;
};

export function supabaseShopperDealRepository(): ShopperDealRepository {
  return {
    async findOpen(consumerUserId, listingId) {
      const admin = createAdminClient();
      const { data, error } = await admin
        .from('shopper_deals')
        .select(COLUMNS)
        .eq('consumer_user_id', consumerUserId)
        .eq('listing_id', listingId)
        .in('status', ['interested', 'negotiating'])
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (error) throw storageError(error.message);
      return data ? toRow(data as DealTableRow) : null;
    },

    async insert(deal) {
      const admin = createAdminClient();
      const { data, error } = await admin
        .from('shopper_deals')
        .insert({
          consumer_user_id: deal.consumerUserId,
          listing_id: deal.listingId,
          status: deal.status,
          outreach_locked_until_paid: true,
          vehicle_snapshot: deal.vehicle,
        })
        .select(COLUMNS)
        .single();
      if (error) {
        if (error.code === '23505') throw new ShopperDealConflict();
        throw storageError(error.message);
      }
      return toRow(data as DealTableRow);
    },

    async list(consumerUserId, options) {
      const admin = createAdminClient();
      const load = (hideFilter: boolean) => {
        let query = admin
          .from('shopper_deals')
          .select(COLUMNS)
          .eq('consumer_user_id', consumerUserId)
          .order('created_at', { ascending: false });
        if (hideFilter && !options?.includeHidden) query = query.is('shopper_hidden_at', null);
        return query;
      };
      const filtered = await load(true);
      if (!filtered.error) return (filtered.data ?? []).map((row) => toRow(row as DealTableRow));
      if (!missingHiddenColumn(filtered.error.message) || options?.includeHidden) {
        throw storageError(filtered.error.message);
      }
      const plain = await load(false);
      if (plain.error) throw storageError(plain.error.message);
      return (plain.data ?? []).map((row) => toRow(row as DealTableRow));
    },

    async get(consumerUserId, dealId) {
      const admin = createAdminClient();
      const { data, error } = await admin
        .from('shopper_deals')
        .select(COLUMNS)
        .eq('consumer_user_id', consumerUserId)
        .eq('id', dealId)
        .maybeSingle();
      if (error) throw storageError(error.message);
      return data ? toRow(data as DealTableRow) : null;
    },

    async discard(consumerUserId, dealId) {
      const admin = createAdminClient();
      const { error } = await admin
        .from('shopper_deals')
        .delete()
        .eq('consumer_user_id', consumerUserId)
        .eq('id', dealId);
      if (error) throw storageError(error.message);
    },

    async close(consumerUserId, dealId) {
      const admin = createAdminClient();
      const { data, error } = await admin
        .from('shopper_deals')
        .update({ status: 'closed' })
        .eq('consumer_user_id', consumerUserId)
        .eq('id', dealId)
        .neq('status', 'closed')
        .select(COLUMNS)
        .maybeSingle();
      if (error) throw storageError(error.message);
      if (data) return toRow(data as DealTableRow);

      const existing = await admin
        .from('shopper_deals')
        .select(COLUMNS)
        .eq('consumer_user_id', consumerUserId)
        .eq('id', dealId)
        .maybeSingle();
      if (existing.error) throw storageError(existing.error.message);
      return existing.data ? toRow(existing.data as DealTableRow) : null;
    },

    async accept(consumerUserId, dealId) {
      const admin = createAdminClient();
      const existing = await this.get(consumerUserId, dealId);
      if (!existing) return null;
      if (existing.status === 'accepted') return existing;
      if (existing.status === 'closed') {
        throw new ShopperDealError('This deal is closed.', 409, 'deal_closed');
      }
      // protect_shopper_deal allows interested → negotiating and
      // negotiating → accepted. A direct interested → accepted update is rejected.
      if (existing.status === 'interested') {
        const mid = await updateStatus(admin, consumerUserId, dealId, 'negotiating');
        if (!mid.row) {
          const again = await this.get(consumerUserId, dealId);
          if (again?.status === 'accepted') return again;
          if (again?.status !== 'negotiating') {
            throw new ShopperDealError('This deal cannot be accepted.', 409, 'deal_not_acceptable');
          }
        }
      }
      const done = await updateStatus(admin, consumerUserId, dealId, 'accepted');
      if (done.row) return done.row;
      const finalRow = await this.get(consumerUserId, dealId);
      if (finalRow?.status === 'accepted') return finalRow;
      throw new ShopperDealError('This deal cannot be accepted.', 409, 'deal_not_acceptable');
    },

    async setHidden(consumerUserId, dealId, hiddenAt) {
      const admin = createAdminClient();
      const { data, error } = await admin
        .from('shopper_deals')
        .update({ shopper_hidden_at: hiddenAt })
        .eq('consumer_user_id', consumerUserId)
        .eq('id', dealId)
        .select(COLUMNS)
        .maybeSingle();
      if (error) {
        if (missingHiddenColumn(error.message)) {
          throw new ShopperDealError(
            'Hiding a deal is not available yet.',
            503,
            'hidden_schema_pending',
          );
        }
        throw storageError(error.message);
      }
      if (!data) return null;
      const row = toRow(data as DealTableRow);
      return { ...row, shopperHiddenAt: hiddenAt, status: row.status };
    },
  };
}

async function updateStatus(
  admin: ReturnType<typeof createAdminClient>,
  consumerUserId: string,
  dealId: string,
  status: 'negotiating' | 'accepted',
): Promise<{ row: ShopperDealRow | null }> {
  const { data, error } = await admin
    .from('shopper_deals')
    .update({ status })
    .eq('consumer_user_id', consumerUserId)
    .eq('id', dealId)
    .neq('status', status)
    .select(COLUMNS)
    .maybeSingle();
  if (error) {
    if (/cannot move backward|shopper deal status/i.test(error.message)) return { row: null };
    throw storageError(error.message);
  }
  return { row: data ? toRow(data as DealTableRow) : null };
}

function missingHiddenColumn(message: string): boolean {
  return /shopper_hidden_at/i.test(message)
    && /does not exist|schema cache|could not find|column/i.test(message);
}

function toRow(row: DealTableRow): ShopperDealRow {
  return {
    id: row.id,
    consumerUserId: row.consumer_user_id,
    listingId: row.listing_id,
    status: row.status,
    outreachLockedUntilPaid: row.outreach_locked_until_paid,
    vehicle: row.vehicle_snapshot,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function storageError(message: string): ShopperDealError {
  console.error(JSON.stringify({ event: 'shopper_deal_storage_failed', message }));
  return new ShopperDealError('Drevvy could not save this deal.', 500, 'storage_failed');
}
