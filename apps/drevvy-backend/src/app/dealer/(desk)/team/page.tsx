import { DEALER_ROLES } from '@/lib/dealer/demo-org';
import {
  demoInviteRooftops,
  deskMode,
  teamMembers,
  type DeskAccount,
} from '@/lib/dealer/desk-pages';

import { withRooftopDesk } from '../rooftop-gate';

export const metadata = { title: 'Team' };

export default function DealerTeamPage() {
  return withRooftopDesk((session) => <TeamView session={session} />);
}

function TeamView({ session }: { session: DeskAccount }) {
  const mode = deskMode(session);
  const people = teamMembers(session);
  if (mode === 'live') {
    return (
      <div className="row" style={{ gridTemplateColumns: '1fr' }}>
        <div className="g card">
          <div className="t">Team</div>
          <p className="mut">
            Team invites coming soon. This list is the signed-in account only.
          </p>
        </div>
        <TeamTable people={people} />
      </div>
    );
  }

  const inviteRooftops = demoInviteRooftops();
  return (
    <div className="row" style={{ gridTemplateColumns: '1fr' }}>
      <p className="mut">Demo preview. Sample staff for the invite walkthrough, not this account.</p>
      <div className="g card invite-grid">
        <div>
          <div className="lab">Work email</div>
          <input className="inp" placeholder="name@dealership.example" />
        </div>
        <div>
          <div className="lab">Role</div>
          <select className="inp" defaultValue="Salesperson">
            {DEALER_ROLES.map(role => (
              <option key={role.id}>{role.label}</option>
            ))}
          </select>
        </div>
        <div>
          <div className="lab">Rooftop access</div>
          <div>
            {inviteRooftops.map((rooftop, index) => (
              <span key={rooftop.id} className={`cp${index === 0 ? ' p' : ''}`}>
                {rooftop.name}
                {index === 0 ? ' ✓' : ''}
              </span>
            ))}
          </div>
        </div>
        <span className="btn">Send invite</span>
      </div>
      <TeamTable people={people} />
    </div>
  );
}

function TeamTable({
  people,
}: {
  people: Array<{ name: string; role: string; rooftops: string; status: string }>;
}) {
  return (
    <div className="g card">
      <table className="tbl">
        <thead>
          <tr>
            <th>Name</th>
            <th>Role</th>
            <th>Rooftops</th>
            <th>Status</th>
          </tr>
        </thead>
        <tbody>
          {people.map(person => (
            <tr key={person.name}>
              <td>{person.name}</td>
              <td>
                <span className="chip c-new">{person.role}</span>
              </td>
              <td>{person.rooftops}</td>
              <td>{person.status}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
