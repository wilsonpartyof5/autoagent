import { TeamInvites } from '@/components/dealer/team-invites';
import { loadLiveTeamRoster, type LiveRosterLoad } from '@/lib/dealer/desk-live-account';
import {
  deskMode,
  LIVE_TEAM_EMPTY,
  LIVE_TEAM_READY,
  LIVE_TEAM_TRUNCATED,
  LIVE_TEAM_UNAVAILABLE,
  teamMembers,
  type DeskAccount,
  type TeamMemberRow,
} from '@/lib/dealer/desk-pages';

import { withRooftopDesk } from '../rooftop-gate';

export const metadata = { title: 'Team' };

export default function DealerTeamPage() {
  return withRooftopDesk(async (session) => {
    const roster = await loadLiveTeamRoster(session);
    return <TeamView session={session} roster={roster} />;
  });
}

function TeamView({ session, roster }: { session: DeskAccount; roster: LiveRosterLoad }) {
  const mode = deskMode(session);
  const people = roster.status === 'ready' ? roster.people : teamMembers(session);
  if (mode === 'live') {
    const manageable = (session?.rooftops ?? []).filter((rooftop) => rooftop.role === 'owner' || rooftop.role === 'gm');
    const note = roster.status === 'unavailable'
      ? LIVE_TEAM_UNAVAILABLE
      : roster.status === 'skipped'
        ? LIVE_TEAM_EMPTY
        : roster.truncated
          ? LIVE_TEAM_TRUNCATED
          : LIVE_TEAM_READY;
    return (
      <div className="row" style={{ gridTemplateColumns: '1fr' }}>
        <TeamInvites rooftops={manageable} />
        <p className="mut">{note}</p>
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

function TeamTable({ people }: { people: TeamMemberRow[] }) {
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
            <tr key={person.key}>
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
