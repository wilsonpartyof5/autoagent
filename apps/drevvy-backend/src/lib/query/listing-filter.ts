/**
 * Drop MarketCheck rows that contradict the filters that were sent.
 * A missing field is unverified: the reply must not claim that filter.
 */

import type { LiveSearchFilters, LiveVehicle } from '@/lib/marketcheck/mcp-adapter';
import { interpretSeating, type SeatingIntent } from './seating';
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

function fuelText(vehicle: LiveVehicle): string {
  return vehicle.fuelType?.trim().toLowerCase() ?? '';
}

function trimText(vehicle: LiveVehicle): string {
  return vehicle.trim?.trim().toLowerCase() ?? '';
}

function powerText(vehicle: LiveVehicle): string {
  return vehicle.powertrainType?.trim().toUpperCase() ?? '';
}

/** MarketCheck hybrid fuel_type is often "Electric / Unleaded" or "Hybrid", not the word hybrid. */
function electricBlend(fuel: string): boolean {
  return /electric\s*\//.test(fuel);
}

function hybridWord(fuel: string, trim: string): boolean {
  return fuel.includes('hybrid') || trim.includes('hybrid');
}

function plugIn(fuel: string, trim: string, power: string): boolean {
  return power === 'PHEV'
    || fuel.includes('plug')
    || /\bplug[\s-]?in\b|\bphev\b|\bprime\b/.test(trim);
}

function hevSignal(fuel: string, trim: string, power: string): boolean {
  if (power === 'HEV' || power === 'MHEV') return true;
  if (hybridWord(fuel, trim)) return true;
  if (electricBlend(fuel)) return true;
  return fuel === 'hybrid';
}

function fuelVerdict(filters: LiveSearchFilters, vehicle: LiveVehicle): Verdict {
  const fuel = fuelText(vehicle);
  const trim = trimText(vehicle);
  const power = powerText(vehicle);
  if (filters.fuelType === 'Diesel') {
    if (!fuel) return null;
    return fuel.includes('diesel');
  }
  if (filters.powertrainType === 'BEV') {
    if (!fuel && !power) return null;
    if (power === 'BEV') return true;
    if (power && power !== 'BEV') return false;
    if (!fuel) return null;
    if (plugIn(fuel, trim, power) || hybridWord(fuel, trim) || electricBlend(fuel) || fuel.includes('unleaded') || fuel.includes('diesel')) {
      return false;
    }
    return fuel.includes('electric');
  }
  if (filters.powertrainType === 'PHEV') {
    if (!fuel && !trim && !power) return null;
    if (plugIn(fuel, trim, power)) return true;
    if (power === 'HEV' || power === 'BEV' || power === 'COMBUSTION') return false;
    return null;
  }
  if (filters.powertrainType === 'HEV') {
    // A contradicting powertrain or a pure electric/plug-in row is not an HEV.
    // Plain "Unleaded" with no hybrid mark is unknown: dropping it emptied
    // MarketCheck hybrid pages (numFound > 0, zero rows kept).
    if (hevSignal(fuel, trim, power) && !plugIn(fuel, trim, power)) return true;
    if (plugIn(fuel, trim, power)) return false;
    if (power === 'BEV' || power === 'COMBUSTION' || power === 'FCEV') return false;
    if (fuel === 'electric') return false;
    return null;
  }
  if (filters.powertrainType === 'Combustion') {
    if (!fuel && !power) return null;
    if (power === 'COMBUSTION') return true;
    if (power && power !== 'COMBUSTION') return false;
    if (!fuel) return null;
    return !fuel.includes('electric') && !fuel.includes('hybrid') && !trim.includes('hybrid');
  }
  return true;
}

function modelVerdict(filter: string | undefined, value: string | undefined): Verdict {
  const exact = sameName(filter, value);
  if (exact !== false) return exact;
  if (!filter || !value) return exact;
  const wanted = splitSearchValues(filter).map((part) => part.toLowerCase());
  const got = value.trim().toLowerCase();
  return wanted.some((part) => got.startsWith(`${part} `));
}

function applySeating(
  vehicles: LiveVehicle[],
  name: string,
  intent: SeatingIntent,
  unverified: string[],
): { vehicles: LiveVehicle[]; dropped: boolean } {
  const keepMissing = intent.atLeast || intent.allowed.length > 1;
  const verdict = (vehicle: LiveVehicle): Verdict => {
    if (vehicle.seatingCapacity == null) return null;
    if (intent.atLeast) return vehicle.seatingCapacity >= intent.minimum;
    return intent.allowed.includes(vehicle.seatingCapacity);
  };
  if (!keepMissing) return applyDimension(vehicles, name, verdict, unverified);
  if (vehicles.length === 0) return { vehicles, dropped: false };
  const marks = vehicles.map(verdict);
  if (marks.every((mark) => mark === null)) {
    unverified.push(name);
    return { vehicles, dropped: false };
  }
  // A known mismatch is removed. A row with no seat count stays.
  const kept = vehicles.filter((_, index) => marks[index] !== false);
  return { vehicles: kept, dropped: kept.length !== vehicles.length };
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

/** A card price has to sit on the active floor and ceiling. A missing price does not. */
export function priceInsideBudget(
  price: number,
  filters: { minPrice?: number; maxPrice?: number },
): boolean {
  if (!(price > 0)) return false;
  if (filters.minPrice != null && price < filters.minPrice) return false;
  if (filters.maxPrice != null && price > filters.maxPrice) return false;
  return true;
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
  if (filters.model) run('model', (vehicle) => modelVerdict(filters.model, vehicle.model));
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
  if (filters.condition === 'used') {
    // MarketCheck used search includes CPO. A new row is a real miss.
    // Certified rows are hidden afterwards without marking the page dropped,
    // so the shared numFound stays the See-all total. A second search to
    // subtract certified cars is not allowed.
    run('condition', (vehicle) => vehicle.condition === 'used' || vehicle.condition === 'certified');
    vehicles = vehicles.filter((vehicle) => vehicle.condition !== 'certified');
  } else if (filters.condition) {
    run('condition', (vehicle) => vehicle.condition === filters.condition);
  }
  if (filters.year != null) run('year', (vehicle) => vehicle.year === filters.year);
  if (filters.minYear != null) run('minYear', (vehicle) => vehicle.year >= filters.minYear!);
  if (filters.maxYear != null) run('maxYear', (vehicle) => vehicle.year <= filters.maxYear!);
  if (filters.minPrice != null || filters.maxPrice != null) {
    run('price', (vehicle) => priceInsideBudget(vehicle.price, filters));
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
  const seating = interpretSeating(filters);
  if (seating) {
    const name = seating.thirdRow ? 'thirdRow' : 'seatingCapacity';
    const next = applySeating(vehicles, name, seating, unverified);
    vehicles = next.vehicles;
    if (next.dropped) dropped = true;
  }
  run('radius', (vehicle) => {
    const lat = vehicle.location?.latitude;
    const lng = vehicle.location?.longitude;
    if (lat == null || lng == null) return null;
    return milesBetween(input.center.latitude, input.center.longitude, lat, lng) <= input.radiusMiles + 0.5;
  });

  return { vehicles, dropped, unverified };
}
