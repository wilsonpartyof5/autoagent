/** Shared Ask / See-all allowlists. Discover search rejects anything outside these. */

export const ASK_FILTER_TEXT = /^[A-Za-z0-9][A-Za-z0-9 .,'-]{0,79}$/;

export const ASK_DRIVETRAINS = ['AWD', '4WD', 'FWD', 'RWD'] as const;

export const ASK_POWERTRAINS = ['BEV', 'HEV', 'PHEV', 'MHEV', 'FCEV', 'EREV', 'Combustion'] as const;

export const ASK_FUELS = ['Diesel'] as const;

export const ASK_SEAT_MIN = 1;
export const ASK_SEAT_MAX = 15;
export const ASK_RADIUS_MIN = 1;
export const ASK_RADIUS_MAX = 100;

const DRIVE = new Set<string>(ASK_DRIVETRAINS);
const POWERTRAIN = new Set<string>(ASK_POWERTRAINS);
const FUEL = new Set<string>(ASK_FUELS);

export function isAskDrivetrain(value: string): boolean {
  return DRIVE.has(value);
}

export function isAskPowertrain(value: string): boolean {
  return POWERTRAIN.has(value);
}

export function isAskFuel(value: string): boolean {
  return FUEL.has(value);
}
