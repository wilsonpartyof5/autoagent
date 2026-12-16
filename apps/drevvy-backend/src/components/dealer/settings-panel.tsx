'use client';

import { useState } from 'react';

import { SetPasswordCard } from '@/components/dealer/set-password-card';
import { SignOutButton } from '@/components/dealer/sign-out-button';
import { LocalStamp } from '@/components/dealer/local-stamp';
import {
  LIVE_SETTINGS_NAME,
  LIVE_SETTINGS_NOTIFICATIONS,
  showsPlaceholderCard,
} from '@/lib/dealer/desk-pages';
import { CLOSE_FEE_COPY, formatMoney } from '@/lib/dealer/format';
import { DEMO_ROOFTOPS } from '@/lib/dealer/demo-org';
import type { BillingSnapshot } from '@/lib/dealer/types';

export function SettingsPanel({
  billing,
  profile,
  rooftops,
  passwordSignInEnabled = false,
}: {
  billing: BillingSnapshot;
  profile?: { name: string; email: string } | null;
  rooftops?: Array<{ id: string; name: string }>;
  passwordSignInEnabled?: boolean;
}) {
  const live = billing.source === 'live';
  const accountRooftops = (rooftops ?? []).map((rooftop) => ({
    id: rooftop.id,
    name: rooftop.name,
    detail: live ? 'Onboarded rooftop' : 'Demo rooftop',
  }));
  const stores = accountRooftops.length > 0 || live
    ? accountRooftops
    : DEMO_ROOFTOPS.map((rooftop) => ({
        id: rooftop.id,
        name: rooftop.name,
        detail: `${rooftop.city} · doc fee ${rooftop.docFee}`,
      }));
  const showDemoCard = showsPlaceholderCard(billing);
  const [name, setName] = useState(live ? (profile?.name ?? '') : (profile?.name || 'Maya R.'));
  const [email, setEmail] = useState(live ? (profile?.email ?? '') : (profile?.email || 'maya@lakesidehonda.com'));
  const [alerts, setAlerts] = useState(true);
  const [cardNote, setCardNote] = useState<string | null>(null);

  return (
    <div className="row" style={{ gridTemplateColumns: '1fr' }}>
      <section className="g card">
        <div className="t">Profile</div>
        <p className="mut">
          {live
            ? LIVE_SETTINGS_NAME
            : 'Demo preview. These fields stay on this page.'}
        </p>
        <label className="lab" htmlFor="profile-name">
          Name
        </label>
        <input
          id="profile-name"
          className="inp"
          value={name}
          readOnly={live}
          onChange={event => setName(event.target.value)}
        />
        <label className="lab" htmlFor="profile-email">
          Work email
        </label>
        <input
          id="profile-email"
          className="inp"
          value={email}
          readOnly={live}
          onChange={event => setEmail(event.target.value)}
        />
      </section>

      {live && profile?.email && passwordSignInEnabled ? <SetPasswordCard email={profile.email} /> : null}

      <section className="g card">
        <div className="t">Notifications</div>
        <label className="chk">
          <input
            type="checkbox"
            checked={live ? false : alerts}
            disabled={live}
            aria-describedby={live ? 'notification-gap' : undefined}
            onChange={event => setAlerts(event.target.checked)}
          />
          <div>Push + email when a shopper replies</div>
        </label>
        {live ? (
          <p id="notification-gap" className="mut">
            {LIVE_SETTINGS_NOTIFICATIONS}
          </p>
        ) : null}
      </section>

      <section className="g card">
        <div className="t">Store</div>
        <p className="mut">
          {live
            ? 'Rooftops from user_dealerships. Owner/GM can switch across stores in the top bar.'
            : 'Demo preview. Sample rooftops for the Owner/GM switcher. Live matching still uses dealerships plus user_dealerships.'}
        </p>
        {stores.length === 0 ? (
          <p className="mut">No rooftops are on this account yet.</p>
        ) : (
          <ul>
            {stores.map(rooftop => (
              <li key={rooftop.id} className="kc">
                <b>{rooftop.name}</b>
                <div className="mut">{rooftop.detail}</div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="g card">
        <div className="t">Billing · Owner/GM</div>
        <p className="t" style={{ marginTop: 8 }}>
          {CLOSE_FEE_COPY}
        </p>
        <p className="mut">
          Charged when the shopper confirms a purchase. Day-to-day use is free.
          Stripe is not connected. Shopper keys never appear here.
        </p>
        <div className="otd" style={{ marginTop: 12 }}>
          {showDemoCard && billing.paymentMethod ? (
            <>
              <p className="lab">Demo payment method</p>
              <p>
                {billing.paymentMethod.brand} ···· {billing.paymentMethod.last4}
              </p>
              <button
                type="button"
                className="btn2"
                style={{ marginTop: 8 }}
                onClick={() =>
                  setCardNote('No card was saved. Stripe is not connected.')
                }
              >
                Replace card
              </button>
              {cardNote ? (
                <p className="mut" role="status">
                  {cardNote}
                </p>
              ) : null}
            </>
          ) : (
            <p className="mut">Not connected yet. Stripe is not connected, so there is no card on file.</p>
          )}
        </div>
        <h3 className="lab" style={{ marginTop: 16 }}>
          {live ? 'Recent charges' : 'Demo charges'}
        </h3>
        {billing.charges.length === 0 ? (
          <p className="mut">No close fees yet.</p>
        ) : (
          <table className="tbl">
            <tbody>
              {billing.charges.map(charge => (
                <tr key={charge.id}>
                  <td>
                    {charge.shopperRef} · {charge.vehicleTitle}
                  </td>
                  <td>{formatMoney(charge.amountCents)}</td>
                  <td className="mut">
                    <LocalStamp iso={charge.closedAt} /> · {charge.status}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <SignOutButton className="btn2">Sign out</SignOutButton>
    </div>
  );
}
