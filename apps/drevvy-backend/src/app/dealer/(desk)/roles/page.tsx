import Link from 'next/link';

import { DEALER_ROLES } from '@/lib/dealer/demo-org';
import { deskMode, roleLabel } from '@/lib/dealer/desk-pages';

import { withRooftopDesk } from '../rooftop-gate';

export const metadata = { title: 'Roles' };

export default function DealerRolesPage() {
  return withRooftopDesk((session) => {
    const live = deskMode(session) === 'live';
    return (
      <div className="row" style={{ gridTemplateColumns: '1fr' }}>
        <p className="mut">
          {live && session ? (
            <>
              Your role on this account is {roleLabel(session.role)}. Coworkers are listed on the{' '}
              <Link href="/dealer/team">Team page</Link>. An owner or GM creates invite links there.
            </>
          ) : (
            'Demo preview. This is the role guide for the invite walkthrough, not a live staff list.'
          )}
        </p>
        <div className="row pair">
          {DEALER_ROLES.map(role => (
            <article key={role.id} className="g card">
              <span className="chip c-new">{role.label}</span>
              <div className="t" style={{ marginTop: 12 }}>
                {role.scope}
              </div>
              <p className="mut" style={{ marginTop: 8 }}>
                {role.id === 'owner_gm'
                  ? 'Sees every rooftop, billing, and team invites.'
                  : role.id === 'sales_manager'
                    ? 'Rooftop inbox plus the people assigned there.'
                    : role.id === 'bdc'
                      ? 'Every conversation at the assigned rooftop.'
                      : 'Only conversations assigned to this salesperson.'}
              </p>
            </article>
          ))}
        </div>
      </div>
    );
  });
}
