import { demoRooftopTable, deskMode, liveRooftops } from '@/lib/dealer/desk-pages';

import { withRooftopDesk } from '../rooftop-gate';

export const metadata = { title: 'Rooftops' };

export default function DealerRooftopsPage() {
  return withRooftopDesk((session) => {
    if (deskMode(session) === 'live') {
      const rows = liveRooftops(session);
      return (
        <div className="g card">
          <p className="mut" style={{ marginBottom: 12 }}>
            Rooftops on this account. Hours, doc fees, and inventory: Not connected yet.
          </p>
          {rows.length === 0 ? (
            <p className="mut">No rooftops are on this account yet.</p>
          ) : (
            <table className="tbl">
              <thead>
                <tr>
                  <th>Rooftop</th>
                  <th>Your role</th>
                </tr>
              </thead>
              <tbody>
                {rows.map(rooftop => (
                  <tr key={rooftop.id}>
                    <td>{rooftop.name}</td>
                    <td>{rooftop.role}</td>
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
