import type { ReactNode } from 'react';

import { ViewAsDealerSelect } from './view-as-dealer';

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function num(value: unknown): string {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 }).format(value);
  }
  return '—';
}

function moneyCents(value: unknown): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(value / 100);
}

function percentRate(value: unknown): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return `${(value * 100).toFixed(1)}%`;
}

function eventTotal(value: unknown): string {
  if (!Array.isArray(value)) return '—';
  const total = value.reduce((sum, row) => {
    const count = asRecord(row).count;
    return sum + (typeof count === 'number' && Number.isFinite(count) ? count : 0);
  }, 0);
  return num(total);
}

function Panel({ title, children }: { title: string; children: ReactNode }) {
  return (
    <article className="g card">
      <div className="t">{title}</div>
      <div style={{ display: 'grid', gap: 6, marginTop: 10 }}>{children}</div>
    </article>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
      <span className="mut">{label}</span>
      <strong>{value}</strong>
    </div>
  );
}

export function AlphaAdminDashboard({
  kpis,
  rooftops,
  error,
}: {
  kpis: unknown;
  rooftops: Array<{ id: string; name: string; qa: boolean }>;
  error: string | null;
}) {
  const root = asRecord(kpis);
  const shoppers = asRecord(root.active_shoppers);
  const discovery = asRecord(root.searches_and_discovery);
  const searches = asRecord(discovery.searches);
  const fairUse = asRecord(discovery.fair_use);
  const discoveryLimits = asRecord(discovery.rate_limits);
  const revenue = asRecord(root.fair_price_and_revenue);
  const onboarding = asRecord(root.dealer_onboarding);
  const sla = asRecord(root.response_time_sla);
  const otd = asRecord(root.otd_and_closed_deals);
  const vendor = asRecord(root.vendor_cost_health);
  const vendorLimits = asRecord(vendor.rate_limits);
  const topRooftops = Array.isArray(sla.top_rooftops) ? sla.top_rooftops : [];
  const missing = Array.isArray(root.missing) ? root.missing : [];
  const closeFeeStatus = asRecord(otd.close_fee_status);

  return (
    <section className="space-y-4">
      <header className="g card">
        <div className="lab">Alpha Admin</div>
        <div className="h1" style={{ marginTop: 4 }}>Platform-wide KPI panels</div>
        <p className="mut" style={{ marginTop: 6 }}>
          {typeof root.window_days === 'number' ? `${root.window_days}-day window.` : 'KPI window.'}
          {' '}
          Aggregates only. QA rooftops stay out of the live counts.
        </p>
        {error ? <p className="mut">Alpha Admin metrics were not loaded ({error}).</p> : null}
        {missing.length > 0 ? (
          <p className="mut">Some sources were missing and were left out of the totals.</p>
        ) : null}
      </header>
      <ViewAsDealerSelect rooftops={rooftops} />
      <div className="row" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))' }}>
        <Panel title="1. Active shoppers">
          <Row label="DAU" value={num(shoppers.dau)} />
          <Row label="WAU" value={num(shoppers.wau)} />
          <Row label="MAU" value={num(shoppers.mau)} />
          <Row label="New" value={num(shoppers.new_shoppers)} />
          <Row label="Returning" value={num(shoppers.returning_shoppers)} />
        </Panel>
        <Panel title="2. Searches and AI discovery">
          <Row label="Searches" value={num(searches.total)} />
          <Row label="Zero-result rate" value={percentRate(searches.zero_result_rate)} />
          <Row label="Fair-use asks" value={num(fairUse.total_asks)} />
          <Row label="Cap hits" value={num(fairUse.cap_hits)} />
          <Row label="disc:search" value={num(discoveryLimits.disc_search)} />
          <Row label="disc:detail" value={num(discoveryLimits.disc_detail)} />
          <Row label="ask:u" value={num(discoveryLimits.ask_user)} />
          <Row label="ask:ip" value={num(discoveryLimits.ask_ip)} />
          <p className="mut">Rate limits are the current buckets. They are pruned daily, not a 30-day total.</p>
        </Panel>
        <Panel title="3. Fair price and key revenue">
          <Row label="Unlocks" value={num(revenue.unlocks)} />
          <Row label="Key events" value={eventTotal(revenue.credit_events)} />
          <Row label="Pack gross" value={moneyCents(revenue.gross_cents)} />
          <Row label="Pack refunds" value={moneyCents(revenue.refunds_cents)} />
          <Row label="Pack net" value={moneyCents(revenue.net_cents)} />
          <Row label="RevenueCat events" value={num(revenue.revenuecat_events)} />
        </Panel>
        <Panel title="4. Dealer onboarding">
          <Row label="Live rooftops" value={num(onboarding.live)} />
          <Row label="Onboarded" value={num(onboarding.onboarded)} />
          <Row label="QA (separate)" value={num(onboarding.qa)} />
          <Row label="Invites pending" value={num(onboarding.invites_pending)} />
          <Row label="Invites accepted" value={num(onboarding.invites_accepted)} />
          <Row label="Billing accounts" value={num(onboarding.billing_accounts)} />
        </Panel>
        <Panel title="5. Response-time SLA">
          <Row label="p50 minutes" value={num(sla.p50_minutes)} />
          <Row label="p90 minutes" value={num(sla.p90_minutes)} />
          <Row label="Within 15m" value={num(sla.within_15m)} />
          <Row label="Within 30m" value={num(sla.within_30m)} />
          <Row label="Within 60m" value={num(sla.within_60m)} />
          <Row label="Breaches" value={num(sla.breaches)} />
          <p className="mut">{topRooftops.length} rooftops on the leaderboard (n ≥ 1, sample flag at 10).</p>
        </Panel>
        <Panel title="6. OTD shares and closed deals">
          <Row label="Off-network OTD" value={num(otd.off_network_requests)} />
          <Row label="OTD shares" value={num(otd.otd_shares)} />
          <Row label="Itemized" value={num(otd.itemized)} />
          <Row label="Marked sold" value={num(otd.marked_sold)} />
          <Row label="Close fees" value={num(otd.close_fees)} />
          <Row label="Close fee total" value={moneyCents(otd.close_fee_cents)} />
          <Row label="Due" value={num(closeFeeStatus.due)} />
          <Row label="Invoiced" value={num(closeFeeStatus.invoiced)} />
          <Row label="Paid" value={num(closeFeeStatus.paid)} />
        </Panel>
        <Panel title="7. MarketCheck and model cost">
          <Row label="mc:car" value={num(vendorLimits.mc_car)} />
          <Row label="mc:photo" value={num(vendorLimits.mc_photo)} />
          <Row label="ask" value={num(vendorLimits.ask)} />
          <Row label="photo:ip" value={num(vendorLimits.photo_ip)} />
          <Row label="App errors" value={num(vendor.app_event_errors)} />
          <Row label="Canaries" value={num(vendor.app_event_canaries)} />
          <Row label="Input tokens" value={num(vendor.input_tokens)} />
          <Row label="Output tokens" value={num(vendor.output_tokens)} />
          <Row label="Model cost USD" value={num(vendor.cost_usd)} />
          <Row label="Open vendor incidents" value={num(vendor.open_vendor_incidents)} />
        </Panel>
      </div>
    </section>
  );
}
