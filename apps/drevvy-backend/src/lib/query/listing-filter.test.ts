import assert from 'node:assert/strict';
import test from 'node:test';

import type { LiveVehicle } from '@/lib/marketcheck/mcp-adapter';

import { matchListingsToFilters } from './listing-filter';

function rav4(patch: Partial<LiveVehicle> = {}): LiveVehicle {
  return {
    id: 'rav4-1',
    vin: '2T3P1RFV8LC000001',
    year: 2021,
    make: 'Toyota',
    model: 'RAV4',
    trim: 'XLE',
    condition: 'used',
    price: 28000,
    miles: 40000,
    bodyType: 'SUV',
    fuelType: 'Unleaded',
    location: { latitude: 35.01, longitude: -80.95, dealerName: 'Example Motors' },
    ...patch,
  };
}

const center = { latitude: 35.01, longitude: -80.95 };

test('HEV keeps MarketCheck hybrid fuel strings and does not wipe the page', () => {
  const vehicles = [
    rav4({ id: 'blend', fuelType: 'Electric / Unleaded', trim: 'XLE' }),
    rav4({ id: 'word', fuelType: 'Hybrid', trim: 'LE' }),
    rav4({ id: 'trim', fuelType: 'Unleaded', trim: 'Hybrid XLE' }),
    rav4({ id: 'power', fuelType: 'Unleaded', trim: 'XLE', powertrainType: 'HEV' }),
    rav4({ id: 'prime', fuelType: 'Electric / Unleaded', trim: 'Prime XSE' }),
    rav4({ id: 'bev', fuelType: 'Electric', trim: 'XLE', powertrainType: 'BEV' }),
  ];
  const checked = matchListingsToFilters({
    vehicles,
    filters: { make: 'Toyota', model: 'RAV4', powertrainType: 'HEV' },
    center,
    radiusMiles: 25,
  });
  assert.deepEqual(checked.vehicles.map((vehicle) => vehicle.id), ['blend', 'word', 'trim', 'power']);
  assert.equal(checked.dropped, true);
});

test('plain Unleaded without a hybrid mark is kept as unverified, not deleted', () => {
  const checked = matchListingsToFilters({
    vehicles: [rav4({ fuelType: 'Unleaded', trim: 'XLE' })],
    filters: { powertrainType: 'HEV' },
    center,
    radiusMiles: 25,
  });
  assert.equal(checked.vehicles.length, 1);
  assert.equal(checked.dropped, false);
  assert.deepEqual(checked.unverified, ['powertrainType']);
});

test('a used search hides certified rows and keeps RAV4 Hybrid as the same model', () => {
  const checked = matchListingsToFilters({
    vehicles: [
      rav4({ id: 'used', condition: 'used', model: 'RAV4' }),
      rav4({ id: 'cpo', condition: 'certified', model: 'RAV4' }),
      rav4({ id: 'hybrid-name', condition: 'used', model: 'RAV4 Hybrid' }),
      rav4({ id: 'new', condition: 'new', model: 'RAV4' }),
    ],
    filters: { model: 'RAV4', condition: 'used', maxMiles: 60000 },
    center,
    radiusMiles: 25,
  });
  assert.deepEqual(checked.vehicles.map((vehicle) => vehicle.id), ['used', 'hybrid-name']);
  assert.equal(checked.dropped, true);
  assert.equal(checked.vehicles.some((vehicle) => vehicle.condition === 'certified'), false);
});
