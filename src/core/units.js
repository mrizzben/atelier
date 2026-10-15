// Units. Internally EVERYTHING is millimetres (mm), right-handed, Z-up.
// Angles are degrees. Areas are mm^2 internally, reported in m^2.

export const MM = 1;
export const CM = 10;
export const M = 1000;
export const IN = 25.4;
export const FT = 304.8;

const FACTORS = {
  mm: 1, millimeter: 1, millimetre: 1, millimeters: 1,
  cm: 10, centimeter: 10, centimetre: 10,
  m: 1000, meter: 1000, metre: 1000, meters: 1000, metres: 1000,
  in: 25.4, inch: 25.4, inches: 25.4, '"': 25.4,
  ft: 304.8, foot: 304.8, feet: 304.8, "'": 304.8,
};

const NUM = String.raw`[-+]?(?:\d+\.?\d*|\.\d+)`;

/**
 * Parse a length into mm. Accepts numbers (already mm unless unit given) and
 * strings such as "3200", "3.2m", "320 cm", "10'6\"", "10ft 6in", "1.2m".
 * Unparseable input throws — silent defaults in a CAD tool corrupt models.
 */
export function parseLength(value, defaultUnit = 'mm') {
  if (value == null) throw new TypeError('parseLength: missing value');
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError(`parseLength: non-finite ${value}`);
    return value * (FACTORS[defaultUnit] ?? 1);
  }
  const s = String(value).trim().toLowerCase();
  if (s === '') throw new TypeError('parseLength: empty string');

  // feet + inches: 10'6", 10ft 6in, 10' 6"
  const ftIn = s.match(new RegExp(`^(${NUM})\\s*(?:'|ft|feet|foot)\\s*(?:(${NUM})\\s*(?:"|in|inch|inches)?)?$`));
  if (ftIn) {
    const ft = parseFloat(ftIn[1]);
    const inch = ftIn[2] === undefined ? 0 : parseFloat(ftIn[2]);
    return ft * FT + inch * IN;
  }
  const m = s.match(new RegExp(`^(${NUM})\\s*([a-z"']*)$`));
  if (!m) throw new TypeError(`parseLength: cannot parse ${JSON.stringify(value)}`);
  const n = parseFloat(m[1]);
  const unit = m[2] || defaultUnit;
  const f = FACTORS[unit];
  if (f === undefined) throw new TypeError(`parseLength: unknown unit ${JSON.stringify(unit)}`);
  return n * f;
}

export function toUnit(mm, unit = 'mm') {
  const f = FACTORS[unit];
  if (f === undefined) throw new TypeError(`toUnit: unknown unit ${JSON.stringify(unit)}`);
  return mm / f;
}

/** Format a length for humans. `precision` is decimals in the target unit. */
export function formatLength(mm, unit = 'mm', precision = null) {
  if (unit === 'ft' || unit === "'") {
    const sign = mm < 0 ? '-' : '';
    const totalIn = Math.abs(mm) / IN;
    const ft = Math.floor(totalIn / 12);
    const inch = totalIn - ft * 12;
    return `${sign}${ft}'-${inch.toFixed(precision ?? 1)}"`;
  }
  const p = precision ?? (unit === 'mm' ? 0 : 3);
  return `${toUnit(mm, unit).toFixed(p)}${unit === 'in' ? '"' : unit}`;
}

export function parseAngle(value) {
  if (typeof value === 'number') return value;
  const m = String(value).trim().match(new RegExp(`^(${NUM})\\s*(deg|deg(?:ree)?s?|rad|radians?|°)?$`, 'i'));
  if (!m) throw new TypeError(`parseAngle: cannot parse ${JSON.stringify(value)}`);
  const n = parseFloat(m[1]);
  const u = (m[2] || 'deg').toLowerCase();
  return u.startsWith('rad') ? (n * 180) / Math.PI : n;
}

export const MM2_TO_M2 = 1e-6;

/** mm^2 -> m^2 */
export const sqm = (mm2) => mm2 * MM2_TO_M2;

/** mm^3 -> m^3 */
export const cum = (mm3) => mm3 * 1e-9;

const UNIT_CODES = { mm: 'MILLIMETRE', cm: 'CENTIMETRE', m: 'METRE', in: 'INCH', ft: 'FOOT' };

/** IFC/ISO unit name for a display unit (used by the IFC writer). */
export function ifcUnitName(unit) {
  return UNIT_CODES[unit] || 'MILLIMETRE';
}

/**
 * Format a length as an architectural dimension string ("3200", "3.20 m").
 * Used by the plan/elevation writers.
 */
export function dimLabel(mm, unit = 'mm', precision = null) {
  const p = precision ?? (unit === 'mm' ? 0 : 2);
  return `${toUnit(mm, unit).toFixed(p)}`;
}
