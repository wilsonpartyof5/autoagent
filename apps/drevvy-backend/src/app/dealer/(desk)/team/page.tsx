import { TeamInvites } from '@/components/dealer/team-invites';
import {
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
    const manageable = (session?.rooftops ?? []).filter((rooftop) => rooftop.role === 'owner' || rooftop.role === 'gm');
    return (
      <div className="row" style={{ gridTemplateColumns: '1fr' }}>
        <TeamInvites rooftops={manageable} />
        <TeamTable people={people} />
      </div>
    );
  }

  return (
    <div className="row" style={{ gridTemplateColumns: '1fr' }}>
      <p className="mut">Demo preview. Sample staff, not this account. A live desk copies an invite link and does not send email.</p>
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
