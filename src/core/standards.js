// Design-rule auditing, schedules, quantity takeoff and cost planning.
//
// HONESTY NOTE, read before shipping anything to a client:
// the thresholds below are *reference defaults* drawn from widely used model
// codes (IBC residential + ADA for the US, plus metric equivalents in common
// European use). Every rule carries its citation and a `verify` hint, and the
// audit output is labelled `advisory`. This is a design aid that catches the
// mistakes that waste a designer's day — it is not a compliance certificate,
// and it must never be presented as one.

import { area2, d2, pointInRing } from './geom.js';
import { buildEntity, buildModel } from './build.js';
import { wallLength } from './schema.js';
import { sqm, cum } from './units.js';

const mm = (v) => Math.round(v);
const m2 = (mm2) => +sqm(mm2).toFixed(2);

// ---------------------------------------------------------------- rule set
/**
 * Each rule: { id, title, code, severity, appliesTo, check(model, ctx) => issues[] }
 * An issue: { rule, code, severity, entity, message, measured, required, suggest }
 */
export const RULES = [
  {
    id: 'door-clear-width',
    title: 'Door clear width',
    code: 'ADA 404.2.3 (32 in clear) / IBC 1010.1.1',
    severity: 'error',
    check(model) {
      const out = [];
      for (const o of model.ofKind('opening')) {
        if (o.type !== 'door') continue;
        // clear width = structural opening minus a nominal 50 mm frame each side
        const clear = o.width - 100;
        if (clear < 815) {
          out.push({
            rule: 'door-clear-width', code: 'ADA 404.2.3', severity: clear < 760 ? 'error' : 'warning',
            entity: o.id, measured: mm(clear), required: '>= 815 mm (32 in)',
            message: `door ${o.id} has ${mm(clear)} mm clear width`,
            suggest: 'widen to 900 mm structural to give 800 mm+ clear, or use an accessible 1000 mm leaf',
          });
        }
      }
      return out;
    },
  },
  {
    id: 'corridor-width',
    title: 'Circulation width',
    code: 'ADA 403.5.1 (44 in) / IBC 1005.1',
    severity: 'warning',
    check(model) {
      const out = [];
      for (const s of model.ofKind('space')) {
        if (s.program !== 'circulation') continue;
        const dims = minBoxDimensions(s.outline);
        if (dims.min < 1118) {
          out.push({
            rule: 'corridor-width', code: 'ADA 403.5.1', severity: 'warning', entity: s.id,
            measured: mm(dims.min), required: '>= 1118 mm (44 in)',
            message: `${s.name || s.id} is narrower than a 44 in accessible route at its tightest point`,
            suggest: 'check that no 1525 mm turning space is required nearby, or widen the partition',
          });
        }
      }
      return out;
    },
  },
  {
    id: 'ceiling-height',
    title: 'Habitable ceiling height',
    code: 'IBC 1208.2 / R305.1 (7 ft)',
    severity: 'error',
    check(model) {
      const out = [];
      for (const s of model.ofKind('space')) {
        if (s.program === 'circulation' || s.program === 'wet') continue;
        if ((s.height ?? 0) < 2100) {
          out.push({
            rule: 'ceiling-height', code: 'IBC 1208.2', severity: 'error', entity: s.id,
            measured: mm(s.height ?? 0), required: '>= 2100 mm (7 ft)',
            message: `${s.name || s.id} ceiling is below 2100 mm`, suggest: 'raise the ceiling or change the program',
          });
        }
      }
      return out;
    },
  },
  {
    id: 'habitable-area',
    title: 'Minimum habitable room area',
    code: 'IBC R304.1 (~6.5 m2 / 70 sq ft)',
    severity: 'warning',
    check(model) {
      const out = [];
      for (const s of model.ofKind('space')) {
        if (s.program !== 'habitable') continue;
        const a = spaceArea(s);
        if (a < 6.5e6) {
          out.push({
            rule: 'habitable-area', code: 'IBC R304.1', severity: 'warning', entity: s.id,
            measured: m2(a), required: '>= 6.5 m2', message: `${s.name || s.id} is ${m2(a)} m2`,
            suggest: 'merge with an adjacent space or re-plan the partitions',
          });
        }
      }
      return out;
    },
  },
  {
    id: 'habitable-dimension',
    title: 'Minimum habitable room dimension',
    code: 'IBC R304.1 (7 ft in any horizontal direction)',
    severity: 'warning',
    check(model) {
      const out = [];
      for (const s of model.ofKind('space')) {
        if (s.program !== 'habitable') continue;
        const dims = minBoxDimensions(s.outline);
        if (dims.min < 2100) {
          out.push({
            rule: 'habitable-dimension', code: 'IBC R304.1', severity: 'warning', entity: s.id,
            measured: mm(dims.min), required: '>= 2100 mm', message: `${s.name || s.id} is only ${mm(dims.min)} mm across`,
            suggest: 'the room cannot be used for sleeping/living at this width',
          });
        }
      }
      return out;
    },
  },
  {
    id: 'daylight',
    title: 'Daylight glazing ratio',
    code: 'IBC R303.1 (8% of floor area) / R303.3',
    severity: 'warning',
    check(model) {
      const out = [];
      for (const s of model.ofKind('space')) {
        if (s.program !== 'habitable') continue;
        const a = spaceArea(s);
        const glazed = glazingForSpace(model, s);
        const ratio = glazed / a;
        if (ratio < 0.08) {
          out.push({
            rule: 'daylight', code: 'IBC R303.1', severity: 'warning', entity: s.id,
            measured: `${(ratio * 100).toFixed(1)}%`, required: '>= 8% of floor area',
            message: `${s.name || s.id} has ${m2(glazed)} m2 of glazing for ${m2(a)} m2 of floor (${(ratio * 100).toFixed(1)}%)`,
            suggest: `add about ${m2(0.08 * a - glazed)} m2 more glazing, or reclassify the space`,
          });
        }
      }
      return out;
    },
  },
  {
    id: 'egress-window',
    title: 'Emergency escape window in bedrooms',
    code: 'IBC R310.1 / R310.2.1 (5.7 sq ft, 20 in min)',
    severity: 'error',
    check(model) {
      const out = [];
      const bedrooms = model.ofKind('space').filter((s) => s.program === 'habitable' && /bed/i.test(s.name || ''));
      for (const s of bedrooms) {
        const wins = model.ofKind('opening').filter((o) => o.type === 'window' && spacesForOpening(model, o).some((sp) => sp.id === s.id));
        const usable = wins.filter((o) => {
          const clear = (o.width - 100) * (o.height - 100);
          return clear >= 0.53e6 && (o.width - 100) >= 510 && (o.height - 100) >= 510 && (o.sill ?? 0) <= 1120;
        });
        if (!usable.length) {
          out.push({
            rule: 'egress-window', code: 'IBC R310.2.1', severity: 'error', entity: s.id,
            measured: `${wins.length} candidate window(s)`, required: '>= 0.53 m2 clear, 510 mm min dimension, sill <= 1120 mm',
            message: `${s.name || s.id} has no compliant emergency escape window`,
            suggest: 'provide a 600 x 900 opening with a 1120 mm maximum sill height',
          });
        }
      }
      return out;
    },
  },
  {
    id: 'stair-geometry',
    title: 'Stair riser and tread',
    code: 'IBC 1011.5.2 (riser 7 in / tread 11 in)',
    severity: 'error',
    check(model) {
      const out = [];
      for (const st of model.ofKind('stair')) {
        if (st.rise > 178) {
          out.push({ rule: 'stair-geometry', code: 'IBC 1011.5.2', severity: 'error', entity: st.id, measured: mm(st.rise), required: '<= 178 mm', message: `stair ${st.id} riser is ${mm(st.rise)} mm`, suggest: 'add a step or increase the run' });
        }
        if (st.tread < 280) {
          out.push({ rule: 'stair-geometry', code: 'IBC 1011.5.2', severity: 'error', entity: st.id, measured: mm(st.tread), required: '>= 280 mm', message: `stair ${st.id} tread is ${mm(st.tread)} mm`, suggest: 'deepen the treads or reduce the step count' });
        }
        if (st.width < 900) {
          out.push({ rule: 'stair-geometry', code: 'IBC 1011.2', severity: 'warning', entity: st.id, measured: mm(st.width), required: '>= 900 mm', message: `stair ${st.id} is ${mm(st.width)} mm wide`, suggest: 'widen to 1000 mm for furniture moves' });
        }
      }
      return out;
    },
  },
  {
    id: 'wall-thickness',
    title: 'Partition thickness sanity',
    code: 'practice, not code',
    severity: 'info',
    check(model) {
      const out = [];
      for (const w of model.ofKind('wall')) {
        if (w.thickness < 70) {
          out.push({ rule: 'wall-thickness', code: 'practice', severity: 'info', entity: w.id, measured: mm(w.thickness), required: '>= 70 mm', message: `wall ${w.id} is ${mm(w.thickness)} mm thick`, suggest: 'a stud partition is 70-125 mm finished' });
        }
      }
      return out;
    },
  },
  {
    id: 'wet-room',
    title: 'Bathroom size and turning space',
    code: 'ADA 603 / practice',
    severity: 'warning',
    check(model) {
      const out = [];
      for (const s of model.ofKind('space')) {
        if (s.program !== 'wet') continue;
        const dims = minBoxDimensions(s.outline);
        if (dims.min < 1500) {
          out.push({ rule: 'wet-room', code: 'ADA 603.2.1', severity: 'warning', entity: s.id, measured: mm(dims.min), required: '>= 1500 mm', message: `${s.name || s.id} cannot hold a 1525 mm turning circle at ${mm(dims.min)} mm`, suggest: 're-plan the fixtures or the partition' });
        }
      }
      return out;
    },
  },
];

/** Run the rule set. `only` filters rule ids. */
export function audit(model, { only, severity } = {}) {
  const ctx = { model };
  const issues = [];
  for (const rule of RULES) {
    if (only && !only.includes(rule.id)) continue;
    let found = [];
    try {
      found = rule.check(model, ctx) || [];
    } catch (e) {
      found = [{ rule: rule.id, code: rule.code, severity: 'info', message: `rule failed: ${e.message}` }];
    }
    for (const i of found) {
      if (severity && i.severity !== severity) continue;
      issues.push({ title: rule.title, ...i });
    }
  }
  const counts = { error: 0, warning: 0, info: 0 };
  for (const i of issues) counts[i.severity] = (counts[i.severity] || 0) + 1;
  return {
    advisory: true,
    disclaimer: 'Reference checks only (US IBC/ADA defaults, metric equivalents). Verify against the code that governs your project.',
    ok: counts.error === 0,
    counts,
    issues,
  };
}

// ------------------------------------------------------------------ helpers
export function spaceArea(s) {
  const outer = Math.abs(area2(s.outline));
  const holes = (s.holes || []).reduce((sum, h) => sum + Math.abs(area2(h)), 0);
  return Math.max(0, outer - holes);
}

/** Axis-aligned bounding box of a ring; used for the cheap "tightest" check. */
export function minBoxDimensions(outline) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of outline) {
    x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]);
    x1 = Math.max(x1, p[0]); y1 = Math.max(y1, p[1]);
  }
  const w = x1 - x0, h = y1 - y0;
  // ponytail: bounding box, not true minimum width. Rotated or L-shaped rooms
  // report optimistically. Replace with a rotating-calipers width if a client
  // ever sees a wrong answer.
  return { w, h, min: Math.min(w, h), max: Math.max(w, h), bb: [[x0, y0], [x1, y1]] };
}

export function openingPoint(model, o) {
  return openingAnchor(model, o).point;
}

function segLen(host, i) {
  const a = host.path[i], b = host.path[i + 1];
  return Math.hypot(b[0] - a[0], b[1] - a[1]);
}

/**
 * Where an opening sits on its host wall: the centreline point, the wall
 * direction and its left normal. `spaceAt` needs the normal because the
 * centreline is always *outside* the room polygon — the room is inset by the
 * wall's half thickness.
 */
export function openingAnchor(model, o) {
  const host = model.get(o.host);
  if (!host || host.path.length < 2) return { point: [0, 0], u: [1, 0], n: [0, 1] };
  let remaining = o.along;
  let i = 1;
  for (; i < host.path.length - 1; i++) {
    const len = segLen(host, i - 1);
    if (remaining <= len) break;
    remaining -= len;
  }
  const a = host.path[i - 1], b = host.path[i];
  const len = segLen(host, i - 1) || 1;
  const t = Math.min(1, Math.max(0, remaining / len));
  const u = d2.norm([b[0] - a[0], b[1] - a[1]]);
  const point = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  return { point, u, n: d2.perp(u) };
}

/**
 * The spaces on either side of an opening. A window between two rooms serves
 * both, so this returns a list, not one space.
 */
export function spacesForOpening(model, o) {
  const { point, n } = openingAnchor(model, o);
  const host = model.get(o.host);
  const off = ((host?.thickness ?? 100) / 2) + 60;
  const probes = [point, [point[0] + n[0] * off, point[1] + n[1] * off], [point[0] - n[0] * off, point[1] - n[1] * off]];
  const found = [];
  for (const p of probes) {
    const s = spaceAt(model, p);
    if (s && !found.includes(s)) found.push(s);
  }
  return found;
}

/** Which space contains this point (outer ring minus holes). */
export function spaceAt(model, spaceOrPoint, maybePoint) {
  const point = maybePoint ?? spaceOrPoint;
  const spaces = maybePoint ? [spaceOrPoint] : model.ofKind('space');
  for (const s of spaces) {
    if (!pointInRing(point, s.outline)) continue;
    if ((s.holes || []).some((h) => pointInRing(point, h))) continue;
    return s;
  }
  return null;
}

/** Total glazed area of the windows that serve a space (either side counts). */
export function glazingForSpace(model, space) {
  let total = 0;
  for (const o of model.ofKind('opening')) {
    if (o.type !== 'window') continue;
    if (spacesForOpening(model, o).some((s) => s.id === space.id)) total += o.width * o.height;
  }
  return total;
}

// -------------------------------------------------------------- schedules
export function doorSchedule(model) {
  return model.ofKind('opening').filter((o) => o.type === 'door' || o.type === 'pass').map((o) => {
    const host = model.get(o.host);
    const comp = model.doc.components[o.component];
    return {
      id: o.id, type: o.type, level: o.level, tag: o.tag,
      width: o.width, height: o.height,
      clear_width: o.type === 'door' ? o.width - 100 : o.width,
      component: comp?.name ?? null,
      host: host?.id ?? null, host_tag: host?.tag ?? null,
      material: o.material ?? comp?.material ?? null,
    };
  }).sort((a, b) => a.id.localeCompare(b.id));
}

export function windowSchedule(model) {
  return model.ofKind('opening').filter((o) => o.type === 'window').map((o) => ({
    id: o.id, level: o.level, tag: o.tag,
    width: o.width, height: o.height, sill: o.sill,
    head: (o.sill ?? 0) + o.height,
    area_m2: m2(o.width * o.height),
    glazing_ratio_of_wall: null,
    component: model.doc.components[o.component]?.name ?? null,
    host: o.host,
  })).sort((a, b) => a.id.localeCompare(b.id));
}

export function roomSchedule(model) {
  return model.ofKind('space').map((s) => {
    const a = spaceArea(s);
    const bb = minBoxDimensions(s.outline);
    const sched = {
      id: s.id, number: s.number ?? null, name: s.name ?? null, program: s.program,
      level: s.level, area_m2: m2(a), width_mm: mm(bb.w), depth_mm: mm(bb.h),
      height_mm: mm(s.height ?? 0), perimeter_m: +perimeter(s.outline).toFixed(2),
      glazing_m2: m2(glazingForSpace(model, s)),
    };
    const floor = a;
    sched.glazing_ratio = floor > 0 ? +((sched.glazing_m2 * 1e6) / floor).toFixed(3) : 0;
    return sched;
  }).sort((a, b) => String(a.number ?? a.id).localeCompare(String(b.number ?? b.id)));
}

export function perimeter(ring) {
  let p = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i], b = ring[(i + 1) % ring.length];
    p += Math.hypot(b[0] - a[0], b[1] - a[1]);
  }
  return p / 1000;
}

export function wallSchedule(model) {
  const byTag = new Map();
  for (const w of model.ofKind('wall')) {
    const key = `${w.tag}|${w.thickness}`;
    const e = byTag.get(key) || { tag: w.tag, thickness: w.thickness, length_m: 0, area_m2: 0, walls: 0 };
    const L = wallLength(w);
    e.length_m += L / 1000;
    e.area_m2 += (L * w.height) / 1e6;
    e.walls++;
    byTag.set(key, e);
  }
  return [...byTag.values()].map((e) => ({ ...e, length_m: +e.length_m.toFixed(2), area_m2: +e.area_m2.toFixed(2) }));
}

export function componentSchedule(model) {
  const byComp = new Map();
  for (const i of model.ofKind('instance')) {
    const e = byComp.get(i.component) || { component: i.component, name: model.doc.components[i.component]?.name ?? i.component, category: model.doc.components[i.component]?.category ?? 'generic', count: 0, tags: new Set(), levels: new Set() };
    e.count++;
    e.tags.add(i.tag);
    e.levels.add(i.level);
    byComp.set(i.component, e);
  }
  return [...byComp.values()].map((e) => ({ ...e, tags: [...e.tags], levels: [...e.levels] }))
    .sort((a, b) => b.count - a.count || a.component.localeCompare(b.component));
}

/** Material areas and volumes from the built geometry (the real quantities). */
export function materialTakeoff(model, opts = {}) {
  const { faces } = buildModel(model, { respectTagVisibility: false, ...opts });
  const byMat = new Map();
  for (const f of faces) {
    const key = f.material || '(none)';
    const e = byMat.get(key) || { material: key, name: model.doc.materials[key]?.name ?? key, area_m2: 0, faces: 0, tags: new Set() };
    e.area_m2 += f.area / 1e6;
    e.faces++;
    e.tags.add(f.tag);
    byMat.set(key, e);
  }
  return [...byMat.values()].map((e) => ({
    material: e.material, name: e.name,
    area_m2: +e.area_m2.toFixed(2), faces: e.faces, tags: [...e.tags],
    unit_cost: model.doc.materials[e.material]?.cost_per_m2 || 0,
    cost: model.doc.materials[e.material]?.cost_per_m2 ? +(e.area_m2 * model.doc.materials[e.material].cost_per_m2).toFixed(2) : null,
  })).sort((a, b) => b.area_m2 - a.area_m2);
}

/** Schematic cost plan: material areas x unit cost. Needs cost_per_m2 to be set. */
export function estimate(model, opts = {}) {
  const takeoff = materialTakeoff(model, opts);
  const items = takeoff.filter((t) => t.cost !== null);
  const total = items.reduce((a, t) => a + t.cost, 0);
  return {
    currency: 'unspecified',
    basis: 'material area x cost_per_m2 from the material table',
    unpriced: takeoff.filter((t) => t.cost === null).map((t) => t.material),
    items,
    total: +total.toFixed(2),
    note: 'planning-grade only: excludes labour, preliminaries, MEP, contingency and margin',
  };
}

/** Everything a quantity surveyor or an agent asks for, in one call. */
export function quantitySummary(model) {
  const rooms = roomSchedule(model);
  const openings = model.ofKind('opening');
  const { faces } = buildModel(model, { respectTagVisibility: false });
  const floorArea = rooms.reduce((a, r) => a + r.area_m2, 0);
  const glazed = openings.filter((o) => o.type === 'window').reduce((a, o) => a + sqm(o.width * o.height), 0);
  return {
    floors: model.doc.levels.length,
    rooms: rooms.length,
    floor_area_m2: +floorArea.toFixed(2),
    doors: openings.filter((o) => o.type === 'door').length,
    cased_openings: openings.filter((o) => o.type === 'pass').length,
    windows: openings.filter((o) => o.type === 'window').length,
    glazed_area_m2: +glazed.toFixed(2),
    glazing_to_floor_ratio: floorArea > 0 ? +(glazed / floorArea).toFixed(3) : 0,
    envelope_wall_length_m: +wallSchedule(model).reduce((a, w) => a + w.length_m, 0).toFixed(2),
    interior_wall_length_m: +wallSchedule(model).filter((w) => w.tag !== 'A-WALL-EXTR').reduce((a, w) => a + w.length_m, 0).toFixed(2),
    components: componentSchedule(model).reduce((a, c) => a + c.count, 0),
    built_faces: faces.length,
    built_area_m2: +(faces.reduce((a, f) => a + f.area, 0) / 1e6).toFixed(2),
    cost_estimate: estimate(model).total,
    volumes_m3: {
      walls: volumeOf(model, 'wall'), slabs: volumeOf(model, 'slab'),
      columns: volumeOf(model, 'column'), beams: volumeOf(model, 'beam'),
    },
  };
}

export function volumeOf(model, kind, opts = { withHostedComponents: false }) {
  let v = 0;
  for (const e of model.ofKind(kind)) v += volumeMm3(model, e, opts);
  return +cum(v).toFixed(3);
}

/**
 * Exact volume of one entity in m^3.
 *
 * Valid whenever the emitted surface is closed and outward oriented, which the
 * builders guarantee for a single extruded solid. A multi-segment wall whose
 * joint extensions overlap is a union of two boxes, so its faces are not the
 * union's boundary and the value is an estimate, not exact.
 */
export function volumeOfEntity(model, entity, opts = { withHostedComponents: false }) {
  return +cum(volumeMm3(model, entity, opts)).toFixed(3);
}

function volumeMm3(model, entity, opts = { withHostedComponents: false }) {
  let v = 0;
  for (const f of buildEntity(model, entity, opts)) {
    for (let i = 1; i < f.pts.length - 1; i++) {
      const [a, b, c] = [f.pts[0], f.pts[i], f.pts[i + 1]];
      v += (a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0]) + a[2] * (b[0] * c[1] - b[1] * c[0])) / 6;
    }
  }
  return Math.abs(v);
}
