import { loadLiveRooftopProfiles } from '@/lib/dealer/desk-live-account';
import {
  demoRooftopTable,
  LIVE_ROOFTOP_LOAD_GAP,
  LIVE_ROOFTOP_STORED_GAP,
} from '@/lib/dealer/desk-pages';
import { isLiveDealerSession } from '@/lib/dealer/session';

import { withRooftopDesk } from '../rooftop-gate';

export const metadata = { title: 'Rooftops' };

export default function DealerRooftopsPage() {
  return withRooftopDesk(async (session) => {
    if (isLiveDealerSession(session)) {
      const stored = await loadLiveRooftopProfiles(session);
      const rows = stored.status === 'skipped' ? [] : stored.rows;
      const blank = stored.status === 'unavailable' ? 'Unavailable' : 'Not stored';
      return (
        <div className="g card">
          <p className="mut" style={{ marginBottom: 12 }}>
            Rooftops on this account. {stored.status === 'unavailable' ? LIVE_ROOFTOP_LOAD_GAP : LIVE_ROOFTOP_STORED_GAP}
          </p>
          {rows.length === 0 ? (
            <p className="mut">No rooftops are on this account yet.</p>
          ) : (
            <table className="tbl">
              <thead>
                <tr>
                  <th>Rooftop</th>
                  <th>Your role</th>
                  <th>Website</th>
                  <th>ZIP</th>
                </tr>
              </thead>
              <tbody>
                {rows.map(rooftop => (
                  <tr key={rooftop.id}>
                    <td>{rooftop.name}</td>
                    <td>{rooftop.role}</td>
                    <td>{rooftop.website ?? blank}</td>
                    <td>{rooftop.zip ?? blank}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      );
    }

    const demo = demoRooftopTable();
    return (
      <div className="g card">
        <p className="mut" style={{ marginBottom: 12 }}>
          Demo preview. {demo.groupName} is sample data for the invite walkthrough, not this account.
        </p>
        <table className="tbl">
          <thead>
            <tr>
              <th>Rooftop</th>
              <th>City</th>
              <th>Hours</th>
              <th>Doc fee</th>
              <th>Inventory</th>
              <th>Terms</th>
            </tr>
          </thead>
          <tbody>
            {demo.rows.map(rooftop => (
              <tr key={rooftop.id}>
                <td>{rooftop.name}</td>
                <td>{rooftop.city}</td>
                <td>{rooftop.hours}</td>
                <td>{rooftop.docFee}</td>
                <td>{rooftop.vehicles}</td>
                <td>
                  <span className="chip c-sold">{rooftop.terms}</span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  });
}
