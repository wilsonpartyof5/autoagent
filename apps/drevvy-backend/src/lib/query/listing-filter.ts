/**
 * Drop MarketCheck rows that contradict the filters that were sent.
 * A missing field is unverified: the reply must not claim that filter.
 */

import type { LiveSearchFilters, LiveVehicle } from '@/lib/marketcheck/mcp-adapter';
import { splitSearchValues } from './vehicle-lexicon';

export type ListingFilterResult = {
  vehicles: LiveVehicle[];
  /** True when at least one row was removed. The upstream total is then untrustworthy. */
  dropped: boolean;
  /** Filter names we sent but could not see on any returned listing. */
  unverified: string[];
};

type Verdict = true | false | null;

function milesBetween(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const radius = 3958.7613;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * radius * Math.asin(Math.min(1, Math.sqrt(a)));
}

function sameName(filter: string | undefined, value: string | undefined): Verdict {
  if (!filter) return true;
  if (!value || value.toLowerCase() === 'unknown' || value.toLowerCase() === 'vehicle') return null;
  const wanted = splitSearchValues(filter).map((part) => part.toLowerCase());
  const got = value.trim().toLowerCase();
  return wanted.some((part) => part === got);
}

function colorVerdict(wanted: string, vehicle: LiveVehicle): Verdict {
  const raw = vehicle.exteriorColor?.trim();
  const base = vehicle.baseExteriorColor?.trim();
  if (!raw && !base) return null;
  const want = wanted.toLowerCase() === 'grey' ? 'gray' : wanted.toLowerCase();
  if (base && base.toLowerCase() === want) return true;
  const haystack = `${raw ?? ''} ${base ?? ''}`;
  if (new RegExp(`\\b${want}\\b`, 'i').test(haystack)) return true;
  if (want === 'gray' && /\bgrey\b/i.test(haystack)) return true;
  return false;
}

function driveKey(value: string): string {
  const text = value.toLowerCase();
  if (/awd|all[\s-]?wheel/.test(text)) return 'AWD';
  if (/4wd|4x4|four[\s-]?wheel/.test(text)) return '4WD';
  if (/fwd|front[\s-]?wheel/.test(text)) return 'FWD';
  if (/rwd|rear[\s-]?wheel/.test(text)) return 'RWD';
  return value.trim().toUpperCase();
}

function fuelVerdict(filters: LiveSearchFilters, vehicle: LiveVehicle): Verdict {
  const fuel = vehicle.fuelType?.trim().toLowerCase();
  if (!fuel) return null;
  if (filters.fuelType === 'Diesel') return fuel.includes('diesel');
  if (filters.powertrainType === 'BEV') return fuel.includes('electric') && !fuel.includes('hybrid');
  if (filters.powertrainType === 'PHEV') return fuel.includes('plug');
  if (filters.powertrainType === 'HEV') return fuel.includes('hybrid') && !fuel.includes('plug');
  if (filters.powertrainType === 'Combustion') return !fuel.includes('electric') && !fuel.includes('hybrid');
  return true;
}

function applyDimension(
  vehicles: LiveVehicle[],
  name: string,
  verdict: (vehicle: LiveVehicle) => Verdict,
  unverified: string[],
): { vehicles: LiveVehicle[]; dropped: boolean } {
  if (vehicles.length === 0) return { vehicles, dropped: false };
  const marks = vehicles.map(verdict);
  if (marks.every((mark) => mark === null)) {
    unverified.push(name);
    return { vehicles, dropped: false };
  }
  if (marks.every((mark) => mark === true)) return { vehicles, dropped: false };
  const kept = vehicles.filter((_, index) => marks[index] === true);
  return { vehicles: kept, dropped: kept.length !== vehicles.length };
}

export function matchListingsToFilters(input: {
  vehicles: LiveVehicle[];
  filters: LiveSearchFilters;
  center: { latitude: number; longitude: number };
  radiusMiles: number;
}): ListingFilterResult {
  const filters = input.filters;
  let vehicles = input.vehicles.slice();
  let dropped = false;
  const unverified: string[] = [];
  const run = (name: string, verdict: (vehicle: LiveVehicle) => Verdict) => {
    const next = applyDimension(vehicles, name, verdict, unverified);
    vehicles = next.vehicles;
    if (next.dropped) dropped = true;
  };

  if (filters.make) run('make', (vehicle) => sameName(filters.make, vehicle.make));
  if (filters.model) run('model', (vehicle) => sameName(filters.model, vehicle.model));
  if (filters.trim) {
    run('trim', (vehicle) => {
      if (!vehicle.trim) return null;
      return vehicle.trim.toLowerCase().includes(filters.trim!.toLowerCase());
    });
  }
  if (filters.bodyType) {
    run('bodyType', (vehicle) => {
      if (!vehicle.bodyType) return null;
      return vehicle.bodyType.toLowerCase() === filters.bodyType!.toLowerCase();
    });
  }
  if (filters.condition) {
    run('condition', (vehicle) => vehicle.condition === filters.condition);
  }
  if (filters.year != null) run('year', (vehicle) => vehicle.year === filters.year);
  if (filters.minYear != null) run('minYear', (vehicle) => vehicle.year >= filters.minYear!);
  if (filters.maxYear != null) run('maxYear', (vehicle) => vehicle.year <= filters.maxYear!);
  if (filters.minPrice != null || filters.maxPrice != null) {
    run('price', (vehicle) => {
      if (!(vehicle.price > 0)) return false;
      if (filters.minPrice != null && vehicle.price < filters.minPrice) return false;
      if (filters.maxPrice != null && vehicle.price > filters.maxPrice) return false;
      return true;
    });
  }
  if (filters.maxMiles != null) {
    run('maxMiles', (vehicle) => {
      if (vehicle.miles == null) return null;
      return vehicle.miles <= filters.maxMiles!;
    });
  }
  if (filters.exteriorColor) {
    run('exteriorColor', (vehicle) => colorVerdict(filters.exteriorColor!, vehicle));
  }
  if (filters.drivetrain) {
    run('drivetrain', (vehicle) => {
      if (!vehicle.drivetrain) return null;
      return driveKey(vehicle.drivetrain) === filters.drivetrain;
    });
  }
  if (filters.fuelType || filters.powertrainType) {
    const name = filters.powertrainType ? 'powertrainType' : 'fuelType';
    run(name, (vehicle) => fuelVerdict(filters, vehicle));
  }
  if (filters.thirdRow) {
    run('thirdRow', (vehicle) => {
      if (vehicle.seatingCapacity == null) return null;
      return vehicle.seatingCapacity >= 7;
    });
  } else if (filters.seatingCapacity != null) {
    run('seatingCapacity', (vehicle) => {
      if (vehicle.seatingCapacity == null) return null;
      return vehicle.seatingCapacity === filters.seatingCapacity;
    });
  }
  run('radius', (vehicle) => {
    const lat = vehicle.location?.latitude;
    const lng = vehicle.location?.longitude;
    if (lat == null || lng == null) return null;
    return milesBetween(input.center.latitude, input.center.longitude, lat, lng) <= input.radiusMiles + 0.5;
  });

  return { vehicles, dropped, unverified };
}
