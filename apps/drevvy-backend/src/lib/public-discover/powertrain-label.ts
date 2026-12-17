/**
 * Shopper-facing powertrain words. MarketCheck often stores a hybrid as
 * fuel_type "Unleaded" or "Electric / Unleaded" and puts HEV on
 * build.powertrain_type, which search cards used to drop.
 */

export function shopperPowertrainLabel(input: {
  powertrainType?: string | null;
  fuelType?: string | null;
  trim?: string | null;
  /** Powertrain the search asked for, when the row itself does not contradict it. */
  searched?: string | null;
}): string | undefined {
  const power = (input.powertrainType ?? '').trim().toUpperCase();
  const fuel = (input.fuelType ?? '').trim().toLowerCase();
  const trim = (input.trim ?? '').trim().toLowerCase();
  const searched = (input.searched ?? '').trim().toUpperCase();
  const plugIn = power === 'PHEV'
    || fuel.includes('plug')
    || /\bphev\b|\bplug[\s-]?in\b|\bprime\b/.test(trim);
  if (plugIn) return 'Plug-in Hybrid';
  if (power === 'BEV' || (fuel === 'electric' && !fuel.includes('/'))) return 'Electric';
  if (power === 'FCEV') return 'Hydrogen';
  if (power === 'EREV') return 'Extended-range electric';
  const hybridMark = power === 'HEV'
    || power === 'MHEV'
    || fuel.includes('hybrid')
    || trim.includes('hybrid')
    || /electric\s*\//.test(fuel);
  if (hybridMark) return 'Hybrid';
  if (power === 'COMBUSTION' || fuel.includes('diesel')) return undefined;
  if (searched === 'PHEV' && power !== 'BEV' && power !== 'FCEV' && fuel !== 'electric') {
    return 'Plug-in Hybrid';
  }
  if (
    (searched === 'HEV' || searched === 'MHEV')
    && power !== 'BEV'
    && power !== 'FCEV'
    && power !== 'PHEV'
    && fuel !== 'electric'
  ) {
    return 'Hybrid';
  }
  if (searched === 'BEV' && power !== 'COMBUSTION' && !fuel.includes('unleaded') && !fuel.includes('diesel')) {
    return 'Electric';
  }
  return undefined;
}
