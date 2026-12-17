import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  dealerTimeZone,
  formatDealerActivityTime,
  formatLocalStamp,
  formatStamp,
  timeZoneFromVehicleSnapshot,
  vehicleTitleFromSnapshot,
} from './format';

const ISO = '2026-12-12T22:25:00.000Z';

test('UTC stamps keep the zone label', () => {
  assert.equal(formatStamp(ISO), 'Dec 12, 22:25 UTC');
  assert.equal(formatStamp('not-a-date'), '');
});

test('dealer stamps use 12-hour time in the requested zone and omit the UTC label', () => {
  assert.equal(formatLocalStamp(ISO, 'UTC'), 'Dec 12, 10:25 PM');
  assert.equal(formatLocalStamp(ISO, 'America/New_York'), 'Dec 12, 5:25 PM');
  assert.equal(formatLocalStamp(ISO, 'America/Chicago'), 'Dec 12, 4:25 PM');
  assert.equal(formatLocalStamp(ISO, 'America/Los_Angeles'), 'Dec 12, 2:25 PM');
  assert.equal(formatLocalStamp('2026-12-12T17:00:00.000Z', 'America/New_York'), 'Dec 12, 12:00 PM');
  assert.equal(formatLocalStamp('2026-12-13T05:00:00.000Z', 'America/New_York'), 'Dec 13, 12:00 AM');
  assert.equal(formatLocalStamp('not-a-date', 'UTC'), '');
  assert.equal(formatLocalStamp(ISO, 'UTC').includes('UTC'), false);
  assert.equal(formatLocalStamp(ISO, 'America/New_York').includes('17:'), false);
});

test('inbox activity time is a clock today and a date after that, in the dealership zone', () => {
  const sameEvening = new Date('2026-12-13T04:00:00.000Z');
  const nextMorning = new Date('2026-12-13T05:30:00.000Z');
  const late = '2026-12-13T03:30:00.000Z';
  assert.equal(formatDealerActivityTime(late, sameEvening, 'America/New_York'), '10:30 PM');
  assert.equal(formatDealerActivityTime(late, nextMorning, 'America/New_York'), 'Dec 12');
  assert.equal(formatDealerActivityTime(ISO, new Date('2026-12-12T23:00:00.000Z'), 'America/New_York'), '5:25 PM');
  assert.equal(formatDealerActivityTime(ISO, new Date('2026-12-13T16:00:00.000Z'), 'America/Chicago'), 'Dec 12');
  assert.equal(formatDealerActivityTime(ISO, new Date('2026-12-12T23:00:00.000Z'), 'Not/AZone'), '5:25 PM');
  assert.equal(formatDealerActivityTime(ISO, new Date('2026-12-12T23:00:00.000Z')), '5:25 PM');
  assert.equal(formatDealerActivityTime('not-a-date', sameEvening, 'UTC'), '');
  assert.equal(dealerTimeZone('America/Chicago'), 'America/Chicago');
  assert.equal(dealerTimeZone(''), 'America/New_York');
  assert.equal(dealerTimeZone('Mars/Base'), 'America/New_York');
});

test('vehicle titles and timezones come only from fields already on the snapshot', () => {
  assert.equal(
    vehicleTitleFromSnapshot({
      year: 2025,
      make: 'Kia',
      model: 'Soul',
      trim: 'LX',
      vin: 'VIN-SENTINEL',
      city: 'Atlanta',
      price: 19990,
    }),
    '2025 Kia Soul LX',
  );
  assert.equal(vehicleTitleFromSnapshot({ year: 2024, make: 'Toyota', model: 'RAV4' }), '2024 Toyota RAV4');
  assert.equal(vehicleTitleFromSnapshot({ vin: 'VIN-SENTINEL' }), null);
  assert.equal(vehicleTitleFromSnapshot(null), null);
  assert.equal(timeZoneFromVehicleSnapshot({ timeZone: 'America/Chicago', city: 'Atlanta' }), 'America/Chicago');
  assert.equal(timeZoneFromVehicleSnapshot({ timezone: 'America/Los_Angeles' }), 'America/Los_Angeles');
  assert.equal(timeZoneFromVehicleSnapshot({ timeZone: 'Not/AZone' }), null);
  assert.equal(timeZoneFromVehicleSnapshot({ city: 'Atlanta' }), null);
});
