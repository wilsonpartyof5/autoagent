import assert from 'node:assert/strict';
import test from 'node:test';

import { DiscoverApiError } from './errors';
import { parseDiscoverSearchBody, parseListingId } from './schema';

test('search body requires a real lat/lng and caps radius and page size', () => {
  const ok = parseDiscoverSearchBody({
    latitude: 35.2271,
    longitude: -80.8431,
    radius_miles: 50,
    page: 10,
    page_size: 20,
    filters: { make: 'Toyota', body_type: 'SUV', condition: 'used', price_max: 35000 },
  });
  assert.equal(ok.radius_miles, 50);
  assert.equal(ok.page_size, 20);
  assert.equal(ok.filters.make, 'Toyota');
});

test('search defaults fill in radius, page, and empty filters', () => {
  const ok = parseDiscoverSearchBody({ latitude: 34.92, longitude: -81.02 });
  assert.equal(ok.radius_miles, 25);
  assert.equal(ok.page, 1);
  assert.equal(ok.page_size, 10);
  assert.deepEqual(ok.filters, {});
});

test('zero-island and out-of-range coordinates are INVALID_LOCATION', () => {
  assert.throws(
    () => parseDiscoverSearchBody({ latitude: 0, longitude: 0 }),
    (error: unknown) => error instanceof DiscoverApiError && error.code === 'INVALID_LOCATION' && error.status === 400,
  );
  assert.throws(
    () => parseDiscoverSearchBody({ latitude: 91, longitude: -80 }),
    (error: unknown) => error instanceof DiscoverApiError && error.code === 'INVALID_LOCATION',
  );
});

test('unknown fields, oversize pages, and bad filters are typed 400s', () => {
  assert.throws(
    () => parseDiscoverSearchBody({ latitude: 35, longitude: -80, dealerId: 'secret' }),
    (error: unknown) => error instanceof DiscoverApiError && error.code === 'INVALID_REQUEST',
  );
  assert.throws(
    () => parseDiscoverSearchBody({ latitude: 35, longitude: -80, page: 11 }),
    (error: unknown) => error instanceof DiscoverApiError && error.code === 'INVALID_PAGINATION',
  );
  assert.throws(
    () => parseDiscoverSearchBody({ latitude: 35, longitude: -80, page_size: 21 }),
    (error: unknown) => error instanceof DiscoverApiError && error.code === 'INVALID_PAGINATION',
  );
  assert.equal(
    parseDiscoverSearchBody({ latitude: 35, longitude: -80, radius_miles: 1 }).radius_miles,
    1,
  );
  assert.equal(
    parseDiscoverSearchBody({ latitude: 35, longitude: -80, radius_miles: 100 }).radius_miles,
    100,
  );
  assert.throws(
    () => parseDiscoverSearchBody({ latitude: 35, longitude: -80, radius_miles: 0 }),
    (error: unknown) => error instanceof DiscoverApiError && error.code === 'INVALID_LOCATION',
  );
  assert.throws(
    () => parseDiscoverSearchBody({ latitude: 35, longitude: -80, radius_miles: 101 }),
    (error: unknown) => error instanceof DiscoverApiError && error.code === 'INVALID_LOCATION',
  );
  assert.equal(
    parseDiscoverSearchBody({ latitude: 35, longitude: -80, filters: { body_type: 'Truck' } }).filters.body_type,
    'Pickup',
  );
  assert.throws(
    () => parseDiscoverSearchBody({
      latitude: 35,
      longitude: -80,
      filters: { year: 2020, year_min: 2018 },
    }),
    (error: unknown) => error instanceof DiscoverApiError && error.code === 'INVALID_FILTERS',
  );
  assert.throws(
    () => parseDiscoverSearchBody({
      latitude: 35,
      longitude: -80,
      filters: { price_min: 40000, price_max: 10000 },
    }),
    (error: unknown) => error instanceof DiscoverApiError && error.code === 'INVALID_FILTERS',
  );
});

test('Ask see-all filters pass, and values outside the Ask allowlists are 400', () => {
  const ok = parseDiscoverSearchBody({
    latitude: 35.2271,
    longitude: -80.8431,
    radius_miles: 40,
    filters: {
      make: 'Honda,Toyota',
      model: 'CR-V,RAV4',
      maxPrice: 40000,
      bodyType: 'Minivan',
      condition: 'certified',
      exteriorColor: 'Blue',
      drivetrain: 'AWD',
      seatingCapacity: 8,
      thirdRow: 1,
      radiusMiles: 40,
      powertrainType: 'HEV',
      fuelType: 'Diesel',
      location: 'Fort Mill, SC',
    },
  });
  assert.equal(ok.filters.make, 'Honda,Toyota');
  assert.equal(ok.filters.model, 'CR-V,RAV4');
  assert.equal(ok.filters.maxPrice, 40000);
  assert.equal(ok.filters.bodyType, 'Minivan');
  assert.equal(ok.filters.condition, 'certified');
  assert.equal(ok.filters.exteriorColor, 'Blue');
  assert.equal(ok.filters.drivetrain, 'AWD');
  assert.equal(ok.filters.powertrainType, 'HEV');
  assert.equal(ok.filters.radiusMiles, 40);

  const rejected: unknown[] = [
    { make: 'Honda,NotARealMake' },
    { drivetrain: '2WD' },
    { seatingCapacity: 16 },
    { seatingCapacity: 0 },
    { radiusMiles: 0 },
    { radiusMiles: 101 },
    { exteriorColor: 'red!' },
    { powertrainType: 'not-a-powertrain' },
    { fuelType: 'Kerosene' },
    { thirdRow: false },
    { seatingAtLeast: false },
    { seatingAtLeast: 2 },
    { seatingCapacity: '7,8' },
    { bodyType: 'Spaceship' },
    { dealerId: 'secret' },
  ];
  for (const filters of rejected) {
    assert.throws(
      () => parseDiscoverSearchBody({ latitude: 35, longitude: -80, filters }),
      (error: unknown) => error instanceof DiscoverApiError && error.code === 'INVALID_FILTERS' && error.status === 400,
      JSON.stringify(filters),
    );
  }
});

test('known filter values coerce and unknown keys stay invalid', () => {
  const hybrid = parseDiscoverSearchBody({
    latitude: 35,
    longitude: -80,
    filters: {
      powertrainType: 'Hybrid',
      fuelType: 'Unleaded',
      condition: 'cpo',
      bodyType: 'Truck',
    },
  });
  assert.equal(hybrid.filters.powertrainType, 'HEV');
  assert.equal(hybrid.filters.fuelType, undefined);
  assert.equal(hybrid.filters.condition, 'certified');
  assert.equal(hybrid.filters.bodyType, 'Pickup');

  const plugIn = parseDiscoverSearchBody({
    latitude: 35,
    longitude: -80,
    filters: { fuelType: 'plug-in hybrid' },
  });
  assert.equal(plugIn.filters.powertrainType, 'PHEV');
  assert.equal(plugIn.filters.fuelType, undefined);

  for (const powertrainType of ['constructor', '__proto__', 'toString']) {
    assert.throws(
      () => parseDiscoverSearchBody({ latitude: 35, longitude: -80, filters: { powertrainType } }),
      (error: unknown) => error instanceof DiscoverApiError && error.code === 'INVALID_FILTERS',
      powertrainType,
    );
  }
});

test('an unresolvable location hint is ignored and other unknown keys stay invalid', () => {
  const kept = parseDiscoverSearchBody({
    latitude: 35.01,
    longitude: -80.95,
    filters: { make: 'Toyota', model: 'RAV4', location: '123 Main Street' },
  });
  assert.equal(kept.filters.make, 'Toyota');
  assert.equal(kept.filters.model, 'RAV4');
  assert.equal(kept.filters.location, undefined);

  for (const filters of [
    { interiorColor: 'Black' },
    { locationText: 'Fort Mill, SC' },
    { make: 'Toyota', interiorColor: 'Black' },
  ]) {
    assert.throws(
      () => parseDiscoverSearchBody({ latitude: 35, longitude: -80, filters }),
      (error: unknown) => error instanceof DiscoverApiError && error.code === 'INVALID_FILTERS',
      JSON.stringify(filters),
    );
  }
});

test('listing ids must be 4-64 url-safe characters', () => {
  assert.equal(parseListingId('mc-listing-1'), 'mc-listing-1');
  assert.throws(
    () => parseListingId('../etc/passwd'),
    (error: unknown) => error instanceof DiscoverApiError && error.code === 'INVALID_ID' && error.status === 400,
  );
  assert.throws(
    () => parseListingId('ab'),
    (error: unknown) => error instanceof DiscoverApiError && error.code === 'INVALID_ID',
  );
});
