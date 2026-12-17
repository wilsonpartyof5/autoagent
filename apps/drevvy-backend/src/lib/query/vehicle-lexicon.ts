/**
 * Static US make/model table for shopper text. No network calls.
 * MarketCheck casing is the value we search with.
 */

export type VehicleMatch = {
  make: string;
  model?: string;
  trim?: string;
  bodyType?: string;
};

type ModelSpec = {
  model: string;
  /** Extra aliases that do not tokenize the same way as the model name. */
  aliases?: string[];
  /** Common words and place names match only when the make is also present. */
  ambiguous?: boolean;
  bodyType?: string;
};

type MakeSpec = {
  make: string;
  aliases?: string[];
  models: ModelSpec[];
};

const TRIMS: Array<{ alias: string; trim: string }> = [
  { alias: 'king ranch', trim: 'King Ranch' },
  { alias: 'lariat', trim: 'Lariat' },
  { alias: 'trd', trim: 'TRD' },
  { alias: 'denali', trim: 'Denali' },
  { alias: 'rubicon', trim: 'Rubicon' },
  { alias: 'platinum', trim: 'Platinum' },
  { alias: 'sr5', trim: 'SR5' },
];

const CATALOG: MakeSpec[] = [
  { make: 'Acura', models: [
    { model: 'ILX' }, { model: 'Integra' }, { model: 'MDX' }, { model: 'NSX' },
    { model: 'RDX' }, { model: 'TLX' }, { model: 'ZDX' },
  ] },
  { make: 'Alfa Romeo', aliases: ['alfa'], models: [
    { model: 'Giulia' }, { model: 'Stelvio' },
  ] },
  { make: 'Audi', models: [
    { model: 'A3' }, { model: 'A4' }, { model: 'A5' }, { model: 'A6' }, { model: 'A7' }, { model: 'A8' },
    { model: 'Q3' }, { model: 'Q5' }, { model: 'Q7' }, { model: 'Q8' },
    { model: 'e-tron' }, { model: 'TT' },
  ] },
  { make: 'BMW', aliases: ['bimmer', 'beemer'], models: [
    { model: '2 Series' }, { model: '3 Series' }, { model: '4 Series' }, { model: '5 Series' },
    { model: '7 Series' }, { model: '8 Series' },
    { model: 'X1' }, { model: 'X2' }, { model: 'X3' }, { model: 'X4' }, { model: 'X5' }, { model: 'X6' }, { model: 'X7' },
    { model: 'i4' }, { model: 'iX' }, { model: 'M3' }, { model: 'M4' }, { model: 'M5' }, { model: 'Z4' },
  ] },
  { make: 'Buick', models: [
    { model: 'Enclave' }, { model: 'Encore' }, { model: 'Encore GX' }, { model: 'Envision' },
  ] },
  { make: 'Cadillac', aliases: ['caddy'], models: [
    { model: 'CT4' }, { model: 'CT5' }, { model: 'Escalade' }, { model: 'Lyriq' },
    { model: 'XT4' }, { model: 'XT5' }, { model: 'XT6' },
  ] },
  { make: 'Chevrolet', aliases: ['chevy'], models: [
    { model: 'Blazer' }, { model: 'Bolt' }, { model: 'Camaro' }, { model: 'Colorado', ambiguous: true },
    { model: 'Corvette' }, { model: 'Equinox' }, { model: 'Express', ambiguous: true },
    { model: 'Malibu', ambiguous: true }, { model: 'Silverado', bodyType: 'Pickup' },
    { model: 'Silverado 1500', bodyType: 'Pickup' }, { model: 'Silverado 2500', aliases: ['silverado 2500hd'], bodyType: 'Pickup' },
    { model: 'Suburban' }, { model: 'Tahoe', ambiguous: true }, { model: 'Trailblazer' },
    { model: 'Traverse' }, { model: 'Trax' },
  ] },
  { make: 'Chrysler', models: [
    { model: '300', ambiguous: true }, { model: 'Pacifica' }, { model: 'Voyager' },
  ] },
  { make: 'Dodge', models: [
    { model: 'Challenger' }, { model: 'Charger', ambiguous: true }, { model: 'Durango' },
    { model: 'Hornet' },
  ] },
  { make: 'Ford', models: [
    { model: 'Bronco' }, { model: 'Bronco Sport' }, { model: 'Edge', ambiguous: true },
    { model: 'Escape', ambiguous: true }, { model: 'Expedition' }, { model: 'Explorer' },
    { model: 'F-150', aliases: ['150s'], bodyType: 'Pickup' },
    { model: 'F-250', aliases: ['250s'], bodyType: 'Pickup' },
    { model: 'F-350', aliases: ['350s'], bodyType: 'Pickup' },
    { model: 'Maverick' }, { model: 'Mustang' }, { model: 'Ranger', ambiguous: true },
    { model: 'Transit', ambiguous: true }, { model: 'Fusion', ambiguous: true },
    { model: 'Focus', ambiguous: true }, { model: 'Flex', ambiguous: true },
  ] },
  { make: 'Genesis', models: [
    { model: 'G70' }, { model: 'G80' }, { model: 'G90' }, { model: 'GV70' }, { model: 'GV80' },
  ] },
  { make: 'GMC', models: [
    { model: 'Acadia' }, { model: 'Canyon' }, { model: 'Hummer' },
    { model: 'Sierra', ambiguous: true, bodyType: 'Pickup' },
    { model: 'Sierra 1500', bodyType: 'Pickup' },
    { model: 'Terrain', ambiguous: true }, { model: 'Yukon', ambiguous: true },
  ] },
  { make: 'Honda', models: [
    { model: 'Accord', ambiguous: true }, { model: 'Civic' }, { model: 'CR-V' }, { model: 'HR-V' },
    { model: 'Insight' }, { model: 'Odyssey' }, { model: 'Passport', ambiguous: true },
    { model: 'Pilot', ambiguous: true }, { model: 'Ridgeline', bodyType: 'Pickup' },
  ] },
  { make: 'Hyundai', models: [
    { model: 'Elantra' }, { model: 'Ioniq' }, { model: 'Ioniq 5' }, { model: 'Kona' },
    { model: 'Palisade' }, { model: 'Santa Fe', ambiguous: true }, { model: 'Sonata' },
    { model: 'Tucson', ambiguous: true }, { model: 'Venue', ambiguous: true },
  ] },
  { make: 'INFINITI', aliases: ['infiniti', 'infinity'], models: [
    { model: 'Q50' }, { model: 'Q60' }, { model: 'QX50' }, { model: 'QX55' }, { model: 'QX60' }, { model: 'QX80' },
  ] },
  { make: 'Jaguar', models: [
    { model: 'E-Pace' }, { model: 'F-Pace' }, { model: 'F-Type' }, { model: 'XF' },
  ] },
  { make: 'Jeep', models: [
    { model: 'Cherokee' }, { model: 'Compass', ambiguous: true }, { model: 'Gladiator', bodyType: 'Pickup' },
    { model: 'Grand Cherokee' }, { model: 'Grand Cherokee L' }, { model: 'Renegade' },
    { model: 'Wagoneer' }, { model: 'Wrangler' },
  ] },
  { make: 'Kia', models: [
    { model: 'Carnival' }, { model: 'EV6' }, { model: 'Forte' }, { model: 'K5' },
    { model: 'Niro' }, { model: 'Seltos' }, { model: 'Sorento' }, { model: 'Soul', ambiguous: true },
    { model: 'Sportage' }, { model: 'Stinger' }, { model: 'Telluride' },
  ] },
  { make: 'Land Rover', aliases: ['landrover'], models: [
    { model: 'Defender' }, { model: 'Discovery' }, { model: 'Range Rover' },
    { model: 'Range Rover Evoque' }, { model: 'Range Rover Sport' },
  ] },
  { make: 'Lexus', models: [
    { model: 'ES' }, { model: 'GX' }, { model: 'IS' }, { model: 'LS' }, { model: 'LX' },
    { model: 'NX' }, { model: 'RX' }, { model: 'RX 350' }, { model: 'UX' },
  ] },
  { make: 'Lincoln', models: [
    { model: 'Aviator' }, { model: 'Corsair' }, { model: 'Nautilus' }, { model: 'Navigator' },
  ] },
  { make: 'Mazda', models: [
    { model: 'CX-30' }, { model: 'CX-5' }, { model: 'CX-50' }, { model: 'CX-9' }, { model: 'CX-90' },
    { model: 'Mazda3' }, { model: 'Mazda6' }, { model: 'MX-5' },
  ] },
  { make: 'Mercedes-Benz', aliases: ['mercedes', 'mercedes benz', 'merc', 'benz'], models: [
    { model: 'A-Class', ambiguous: true }, { model: 'C-Class', ambiguous: true }, { model: 'CLA' }, { model: 'E-Class', ambiguous: true },
    { model: 'G-Class', ambiguous: true }, { model: 'GLA' }, { model: 'GLB' }, { model: 'GLC' }, { model: 'GLE' }, { model: 'GLS' },
    { model: 'S-Class', ambiguous: true }, { model: 'Sprinter' },
  ] },
  { make: 'Mini', models: [
    { model: 'Cooper' }, { model: 'Countryman' },
  ] },
  { make: 'Mitsubishi', models: [
    { model: 'Eclipse Cross' }, { model: 'Mirage' }, { model: 'Outlander' }, { model: 'Outlander Sport' },
  ] },
  { make: 'Nissan', models: [
    { model: 'Altima' }, { model: 'Armada' }, { model: 'Frontier', bodyType: 'Pickup' },
    { model: 'Kicks' }, { model: 'Leaf' }, { model: 'Maxima' }, { model: 'Murano' },
    { model: 'Pathfinder' }, { model: 'Rogue', ambiguous: true }, { model: 'Sentra' },
    { model: 'Titan', bodyType: 'Pickup' }, { model: 'Versa' },
  ] },
  { make: 'Porsche', models: [
    { model: '911' }, { model: 'Cayenne' }, { model: 'Macan' }, { model: 'Panamera' }, { model: 'Taycan' },
  ] },
  { make: 'RAM', aliases: ['ram'], models: [
    { model: '1500', aliases: ['ram'], ambiguous: true, bodyType: 'Pickup' },
    { model: '2500', aliases: ['ram 2500'], ambiguous: true, bodyType: 'Pickup' },
    { model: '3500', aliases: ['ram 3500'], ambiguous: true, bodyType: 'Pickup' },
    { model: 'ProMaster' },
  ] },
  { make: 'Rivian', models: [
    { model: 'R1S' }, { model: 'R1T' },
  ] },
  { make: 'Subaru', models: [
    { model: 'Ascent' }, { model: 'BRZ' }, { model: 'Crosstrek' }, { model: 'Forester' },
    { model: 'Impreza' }, { model: 'Legacy' }, { model: 'Outback' }, { model: 'WRX' },
  ] },
  { make: 'Tesla', models: [
    { model: 'Cybertruck' }, { model: 'Model 3' }, { model: 'Model S' }, { model: 'Model X' }, { model: 'Model Y' },
  ] },
  { make: 'Toyota', models: [
    { model: '4Runner' }, { model: 'Camry' }, { model: 'C-HR' }, { model: 'Corolla' },
    { model: 'Corolla Cross' }, { model: 'GR86' }, { model: 'Highlander' }, { model: 'Prius' },
    { model: 'RAV4' }, { model: 'Sequoia' }, { model: 'Sienna' },
    { model: 'Tacoma', bodyType: 'Pickup' }, { model: 'Tundra', bodyType: 'Pickup' },
    { model: 'Venza' },
  ] },
  { make: 'Volkswagen', aliases: ['vw', 'volkswagon'], models: [
    { model: 'Atlas' }, { model: 'Golf', ambiguous: true }, { model: 'ID.4' },
    { model: 'Jetta' }, { model: 'Passat' }, { model: 'Taos' }, { model: 'Tiguan' },
  ] },
  { make: 'Volvo', models: [
    { model: 'S60' }, { model: 'S90' }, { model: 'XC40' }, { model: 'XC60' }, { model: 'XC90' },
  ] },
];

type Phrase = {
  tokens: string[];
  make: string;
  model?: string;
  bodyType?: string;
  ambiguous?: boolean;
  kind: 'make' | 'model';
};

const MAKE_PHRASES: Phrase[] = [];
const MODEL_PHRASES: Phrase[] = [];
const MODEL_BY_KEY = new Map<string, Array<{ make: string; model: string }>>();

function tokensOf(value: string): string[] {
  return value
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/([a-z])(\d)/g, '$1 $2')
    .replace(/(\d)([a-z])/g, '$1 $2')
    .replace(/[^a-z0-9+]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

function needsMake(tokens: string[], ambiguous?: boolean): boolean {
  if (ambiguous) return true;
  if (tokens.length === 1 && tokens[0].length <= 2) return true;
  // A4, Q5, and X5 need the make. F-150, F-250, and F-350 do not.
  if (tokens.length === 2 && tokens[0].length === 1 && /^\d{1,2}$/.test(tokens[1])) return true;
  return false;
}

function rememberModel(key: string, make: string, model: string) {
  const list = MODEL_BY_KEY.get(key) ?? [];
  if (!list.some((item) => item.make === make && item.model === model)) {
    list.push({ make, model });
    MODEL_BY_KEY.set(key, list);
  }
}

for (const brand of CATALOG) {
  const makeAliases = [brand.make, ...(brand.aliases ?? [])];
  for (const alias of makeAliases) {
    const tokens = tokensOf(alias);
    if (tokens.length === 0) continue;
    MAKE_PHRASES.push({ tokens, make: brand.make, kind: 'make' });
  }
  for (const model of brand.models) {
    const aliases = [model.model, ...(model.aliases ?? [])];
    for (const alias of aliases) {
      const tokens = tokensOf(alias);
      if (tokens.length === 0) continue;
      const ambiguous = needsMake(tokens, model.ambiguous);
      MODEL_PHRASES.push({
        tokens,
        make: brand.make,
        model: model.model,
        bodyType: model.bodyType,
        ambiguous,
        kind: 'model',
      });
      rememberModel(tokens.join(' '), brand.make, model.model);
    }
  }
}

MODEL_PHRASES.sort((left, right) => right.tokens.length - left.tokens.length || right.tokens.join(' ').length - left.tokens.join(' ').length);
MAKE_PHRASES.sort((left, right) => right.tokens.length - left.tokens.length);

const MAKE_BY_KEY = new Map<string, string>();
for (const phrase of MAKE_PHRASES) {
  MAKE_BY_KEY.set(phrase.tokens.join(' '), phrase.make);
}

function tokenEquals(text: string, alias: string): boolean {
  if (text === alias) return true;
  if (alias.length > 2 && text === `${alias}s`) return true;
  return false;
}

function matchAt(source: string[], index: number, phrase: string[]): boolean {
  if (index + phrase.length > source.length) return false;
  for (let offset = 0; offset < phrase.length; offset += 1) {
    const text = source[index + offset] ?? '';
    const alias = phrase[offset] ?? '';
    const last = offset === phrase.length - 1;
    if (text === alias) continue;
    if (last && tokenEquals(text, alias)) continue;
    return false;
  }
  return true;
}

function makePresent(source: string[], make: string): boolean {
  return MAKE_PHRASES.some((phrase) => phrase.make === make && source.some((_, index) => matchAt(source, index, phrase.tokens)));
}

/** MarketCheck make and model take a comma-separated list, with no spaces. */
export function splitSearchValues(value: string): string[] {
  return value.split(',').map((part) => part.trim()).filter(Boolean);
}

export function joinSearchValues(values: Array<string | undefined>): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (!value) continue;
    for (const part of splitSearchValues(value)) {
      const key = part.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(part);
    }
  }
  return out.join(',');
}

/** "Honda,Toyota" reads as "Honda and Toyota". Plural applies to each name. */
export function spokenSearchList(value: string, plural = false): string {
  const words = splitSearchValues(value).map((part) => {
    if (!plural || /s$/i.test(part)) return part;
    return `${part}s`;
  });
  if (words.length <= 1) return words[0] ?? value;
  if (words.length === 2) return `${words[0]} and ${words[1]}`;
  return `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
}

export function catalogMakeName(value: string): string | undefined {
  const key = tokensOf(value).join(' ');
  if (!key) return undefined;
  return MAKE_BY_KEY.get(key);
}

export function isCatalogModelName(value: string): boolean {
  const key = tokensOf(value).join(' ');
  if (!key) return false;
  return (MODEL_BY_KEY.get(key)?.length ?? 0) > 0;
}

function findTrim(source: string[], start: number): string | undefined {
  const window = source.slice(start, start + 3).join(' ');
  for (const trim of TRIMS) {
    if (window.includes(trim.alias)) return trim.trim;
  }
  return undefined;
}

/**
 * One vehicle in a clause. Ambiguous models use `makeSource`, which is the
 * whole shopper message when a make was named in another clause.
 */
function matchOneVehicle(text: string, makeSource = tokensOf(text)): VehicleMatch | null {
  const source = tokensOf(text);
  if (source.length === 0) return null;
  let best: { start: number; phrase: Phrase } | null = null;
  for (let index = 0; index < source.length; index += 1) {
    for (const phrase of MODEL_PHRASES) {
      if (best && phrase.tokens.length < best.phrase.tokens.length) break;
      if (!matchAt(source, index, phrase.tokens)) continue;
      if (phrase.ambiguous && !makePresent(makeSource, phrase.make)) continue;
      const longer = !best || phrase.tokens.length > best.phrase.tokens.length;
      const earlier = best && phrase.tokens.length === best.phrase.tokens.length && index < best.start;
      if (longer || earlier || !best) best = { start: index, phrase };
    }
  }
  if (best?.phrase.model) {
    return {
      make: best.phrase.make,
      model: best.phrase.model,
      bodyType: best.phrase.bodyType,
      trim: findTrim(source, best.start + best.phrase.tokens.length),
    };
  }
  const makes: string[] = [];
  let index = 0;
  while (index < source.length) {
    let found: Phrase | null = null;
    for (const phrase of MAKE_PHRASES) {
      if (!matchAt(source, index, phrase.tokens)) continue;
      found = phrase;
      break;
    }
    if (found) {
      if (!makes.includes(found.make)) makes.push(found.make);
      index += found.tokens.length;
      continue;
    }
    index += 1;
  }
  if (makes.length === 0) return null;
  return { make: joinSearchValues(makes) };
}

/**
 * Split "Honda and Toyota" without cutting "2020 or newer" or "45,000".
 * A single clause stays intact so one make or model parses as before.
 */
function vehicleClauses(text: string): string[] {
  const masked = text
    .replace(/\b((?:19|20)\d{2})\s+or\s+(newer|later|older|earlier)\b/gi, '$1 $2')
    .replace(/(\d),(\d{3})(?!\d)/g, '$1$2');
  return masked.split(/\s*(?:,|&|\band\b|\bor\b)\s*/i).map((part) => part.trim()).filter(Boolean);
}

function combineMatches(matches: VehicleMatch[]): VehicleMatch | null {
  if (matches.length === 0) return null;
  if (matches.length === 1) return matches[0];
  const make = joinSearchValues(matches.map((match) => match.make));
  const model = joinSearchValues(matches.map((match) => match.model));
  const bodies = [...new Set(matches.map((match) => match.bodyType).filter((body): body is string => Boolean(body)))];
  const trims = [...new Set(matches.map((match) => match.trim).filter((trim): trim is string => Boolean(trim)))];
  const modelCount = model ? splitSearchValues(model).length : 0;
  return {
    make,
    ...(model ? { model } : {}),
    ...(trims.length === 1 && modelCount === 1 ? { trim: trims[0] } : {}),
    ...(bodies.length === 1 ? { bodyType: bodies[0] } : {}),
  };
}

export function matchVehicle(text: string): VehicleMatch | null {
  const clauses = vehicleClauses(text);
  if (clauses.length <= 1) return matchOneVehicle(text);
  const makeSource = tokensOf(text);
  const matches = clauses
    .map((clause) => matchOneVehicle(clause, makeSource))
    .filter((match): match is VehicleMatch => match != null);
  return combineMatches(matches);
}

export function canonicalMakeName(make: string): string {
  const key = tokensOf(make).join(' ');
  return MAKE_BY_KEY.get(key) ?? make;
}

/**
 * True when `value` is already the catalog model for `make`.
 * A unique model on a different make is not exact: the facet lookup still
 * has to confirm it.
 */
export function isExactSearchModel(value: string, make: string): boolean {
  if (!value || value.includes(',') || !make || make.includes(',')) return false;
  const key = tokensOf(value).join(' ');
  const hits = MODEL_BY_KEY.get(key) ?? [];
  const wanted = canonicalMakeName(make);
  const hit = hits.find((item) => item.make === wanted);
  return hit?.model === value;
}

export function canonicalModelName(model: string, make?: string): string | undefined {
  const key = tokensOf(model).join(' ');
  const hits = MODEL_BY_KEY.get(key) ?? [];
  if (make) {
    const wanted = canonicalMakeName(make);
    const hit = hits.find((item) => item.make === wanted);
    if (hit) return hit.model;
  }
  if (hits.length === 1) return hits[0].model;
  return undefined;
}

export function sameCatalogMake(left: string, right: string): boolean {
  return canonicalMakeName(left).toLowerCase() === canonicalMakeName(right).toLowerCase();
}

export function sameCatalogModel(left: string, right: string, make?: string): boolean {
  const a = canonicalModelName(left, make) ?? left;
  const b = canonicalModelName(right, make) ?? right;
  return a.toLowerCase() === b.toLowerCase();
}

const VEHICLE_FILLER = new Set([
  'i', 'im', 'like', 'the', 'a', 'an', 'me', 'find', 'show', 'want', 'looking',
  'for', 'get', 'please', 'that', 'this', 'one', 'car', 'cars', 'vehicle', 'vehicles',
  'my', 'some', 'just', 'it', 'make', 'those', 'these', 'near', 'also', 'too',
  'oh', 'actually', 'give', 'need', 'needed',
]);

/** Words that can sit next to one model in "I like the Accord Hybrid" without naming a second car. */
const VEHICLE_DESCRIPTOR = new Set([
  'hybrid', 'hybrids', 'plug', 'in', 'plugin', 'phev', 'hev', 'electric', 'ev', 'bev', 'gas', 'gasoline',
  'awd', 'fwd', 'rwd', '4wd', '4x4',
  'new', 'used', 'certified', 'cpo',
  'white', 'black', 'gray', 'grey', 'silver', 'red', 'blue', 'green', 'brown', 'beige', 'gold', 'tan', 'orange',
  'suv', 'suvs', 'sedan', 'sedans', 'truck', 'trucks', 'van', 'vans', 'minivan', 'minivans', 'pickup', 'pickups',
  'coupe', 'wagon', 'hatchback',
  'row', 'rows', 'seat', 'seats', 'seater', 'third', 'door', 'doors',
]);

function bareModelTokens(message: string): string[] {
  return tokensOf(message).filter((token) => {
    if (VEHICLE_FILLER.has(token)) return false;
    if (/^(?:19|20)\d{2}$/.test(token)) return false;
    return true;
  });
}

/**
 * The vehicle the latest message names. A single catalog model wins even when
 * the model word is ambiguous ("Soul"), as long as the message is that model
 * and not a sentence that merely contains the word.
 */
function uniqueCatalogModel(model: string): { make: string; model: string } | null {
  const hits = MODEL_BY_KEY.get(tokensOf(model).join(' ')) ?? [];
  const makes = new Set(hits.map((hit) => hit.make));
  if (makes.size !== 1 || !hits[0]) return null;
  return { make: hits[0].make, model: hits[0].model };
}

/**
 * "I like the Accord Hybrid" names one model plus a powertrain word.
 * A second model, or a leftover word that is not a descriptor, does not.
 */
function namedModelWithDescriptors(message: string): VehicleMatch | null {
  const named = modelsNamedInText(message);
  if (named.length !== 1) return null;
  const hit = uniqueCatalogModel(named[0] ?? '');
  if (!hit) return null;
  const modelTokens = new Set(tokensOf(hit.model));
  const extra = bareModelTokens(message).filter((token) => (
    !modelTokens.has(token) && !VEHICLE_DESCRIPTOR.has(token) && !/^\d+$/.test(token)
  ));
  if (extra.length > 0) return null;
  return { make: hit.make, model: hit.model };
}

/**
 * The only catalog model written in the message, including a model that sits
 * inside a longer sentence. Two models is not a single car. Callers decide
 * whether the shopper is choosing that car.
 */
export function soleCatalogModel(message: string): { make: string; model: string } | null {
  const named = modelsNamedInText(message);
  if (named.length !== 1) return null;
  return uniqueCatalogModel(named[0] ?? '');
}

export function namedVehicleFromMessage(message: string): VehicleMatch | null {
  const direct = matchVehicle(message);
  if (direct?.model && !direct.model.includes(',')) return direct;
  if (direct?.make?.includes(',') || direct?.model?.includes(',')) return direct;
  const source = bareModelTokens(message);
  if (source.length > 0 && source.length <= 4) {
    let best: { start: number; phrase: Phrase } | null = null;
    for (let index = 0; index < source.length; index += 1) {
      for (const phrase of MODEL_PHRASES) {
        if (!phrase.model) continue;
        if (best && phrase.tokens.length < best.phrase.tokens.length) break;
        if (!matchAt(source, index, phrase.tokens)) continue;
        const longer = !best || phrase.tokens.length > best.phrase.tokens.length;
        const earlier = best && phrase.tokens.length === best.phrase.tokens.length && index < best.start;
        if (longer || earlier || !best) best = { start: index, phrase };
      }
    }
    if (best?.phrase.model && source.length === best.phrase.tokens.length) {
      const hit = uniqueCatalogModel(best.phrase.model);
      if (hit) {
        return {
          make: hit.make,
          model: hit.model,
          bodyType: best.phrase.bodyType,
          trim: findTrim(source, best.start + best.phrase.tokens.length),
        };
      }
    }
  }
  return namedModelWithDescriptors(message) ?? direct;
}

/** "a 7,000" is a weight, not an Audi A7. The next token is the rest of the number. */
function followedByMoreDigits(source: string[], index: number, tokens: string[]): boolean {
  const last = tokens[tokens.length - 1] ?? '';
  if (!/^\d{1,3}$/.test(last)) return false;
  const next = source[index + tokens.length] ?? '';
  return /^\d+$/.test(next);
}

/** Catalog model names that appear in text, including plurals ("Outbacks"). */
export function modelsNamedInText(text: string): string[] {
  const source = tokensOf(text);
  const found: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < source.length; index += 1) {
    for (const phrase of MODEL_PHRASES) {
      if (!phrase.model) continue;
      if (!matchAt(source, index, phrase.tokens)) continue;
      if (followedByMoreDigits(source, index, phrase.tokens)) continue;
      const key = phrase.model.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        found.push(phrase.model);
      }
      break;
    }
  }
  return found;
}
