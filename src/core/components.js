// Parametric component generators (the "content library").
//
// A generator returns faces in LOCAL coordinates: X = width, Y = depth
// (front of the object faces -Y), Z = up from the object's own base.
// `instance` entities then place them with pos/rot.
//
// Everything is boxes. That is deliberate: boxes are one quad each, they batch
// perfectly, and for schematic design, cost planning and space planning they
// carry exactly the information the audience needs (footprint, height, count).

import { boxFaces } from './geom.js';

const box = (cx, cy, cz, w, d, h, material, role = 'part') => ({ faces: boxFaces([cx, cy, cz], [w, d, h]), material, role });

/**
 * @typedef {{faces: number[][][], material: string, role: string}} ComponentPart
 * One part = one box = 6 quad faces, in the component's local frame.
 */

/** @type {Record<string, (p:object, mat:object) => ComponentPart[]>} */
export const GENERATORS = {
  box(p, mat) {
    const w = p.w ?? 1000, d = p.d ?? 1000, h = p.h ?? 1000;
    return [box(0, 0, h / 2, w, d, h, mat.body)];
  },

  door(p, mat) {
    const w = p.w ?? 900, h = p.h ?? 2100, leaf = p.leaf ?? 40, fr = p.frame ?? 45;
    const out = [];
    // jamb + head frame
    out.push(box(-(w / 2) + fr / 2, 0, h / 2, fr, 90, h, mat.frame, 'frame'));
    out.push(box(w / 2 - fr / 2, 0, h / 2, fr, 90, h, mat.frame, 'frame'));
    out.push(box(0, 0, h - fr / 2, w, 90, fr, mat.frame, 'frame'));
    // leaf(s)
    if (p.double) {
      const lw = (w - 2 * fr) / 2;
      out.push(box(-lw / 2 - fr / 4, 0, h / 2 - fr / 2, lw, leaf, h - fr, mat.leaf, 'leaf'));
      out.push(box(lw / 2 + fr / 4, 0, h / 2 - fr / 2, lw, leaf, h - fr, mat.leaf, 'leaf'));
    } else {
      out.push(box(0, 0, h / 2 - fr / 2, w - 2 * fr, leaf, h - fr, mat.leaf, 'leaf'));
    }
    // lever handle
    out.push(box(w / 2 - fr - 60, -35, 1000, 120, 45, 30, mat.iron, 'hardware'));
    return out;
  },

  window(p, mat) {
    const w = p.w ?? 1200, h = p.h ?? 1500, fr = p.frame ?? 60, mull = p.mullions ?? 0;
    const d = 90;
    const out = [];
    out.push(box(-(w / 2) + fr / 2, 0, h / 2, fr, d, h, mat.frame, 'frame'));
    out.push(box(w / 2 - fr / 2, 0, h / 2, fr, d, h, mat.frame, 'frame'));
    out.push(box(0, 0, fr / 2, w, d, fr, mat.frame, 'frame'));
    out.push(box(0, 0, h - fr / 2, w, d, fr, mat.frame, 'frame'));
    for (let i = 1; i <= mull; i++) {
      const x = -w / 2 + (w * i) / (mull + 1);
      out.push(box(x, 0, h / 2, fr * 0.8, d * 0.9, h - 2 * fr, mat.frame, 'mullion'));
    }
    out.push(box(0, 0, h / 2, w - 2 * fr, 12, h - 2 * fr, mat.glazing, 'glazing'));
    if ((p.sill ?? 0) > 0) out.push(box(0, -20, 0, w + 100, d + 120, 30, mat.frame, 'sill'));
    return out;
  },

  cabinetRun(p, mat) {
    const len = p.len ?? p.w ?? 1800;
    const depth = p.depth ?? 600, h = p.height ?? 900, toe = p.toe ?? 100;
    const wall = !!p.wall;
    const out = [];
    const zBase = wall ? 0 : toe;
    const bodyH = h - zBase;
    out.push(box(0, 0, zBase + bodyH / 2, len, depth, bodyH, mat.body, 'carcass'));
    if (!wall && toe > 0) out.push(box(0, depth / 2 - 50, toe / 2, len - 100, depth - 100, toe, mat.plinth, 'toe'));
    if (!wall) out.push(box(0, 0, h + 20, len + 20, depth + 20, 40, mat.top, 'worktop'));
    const doors = p.doors ?? 3;
    for (let i = 0; i < doors; i++) {
      const dw = (len - 20 * (doors + 1)) / doors;
      const x = -len / 2 + 20 + dw / 2 + i * (dw + 20);
      out.push(box(x, -depth / 2 - 10, zBase + bodyH / 2, dw, 20, bodyH - 40, mat.front, 'front'));
    }
    return out;
  },

  sofa(p, mat) {
    const w = p.w ?? 2200, d = p.d ?? 900, h = p.h ?? 750;
    return [
      box(0, 0, 220, w, d, 440, mat.body, 'seat'),
      box(0, d / 2 - 100, (h + 440) / 2, w, 200, h - 440, mat.body, 'back'),
      box(-w / 2 + 100, 0, (h + 200) / 2, 200, d, h - 200, mat.body, 'arm'),
      box(w / 2 - 100, 0, (h + 200) / 2, 200, d, h - 200, mat.body, 'arm'),
    ];
  },

  table(p, mat) {
    const w = p.w ?? 1800, d = p.d ?? 900, h = p.h ?? 750;
    const out = [box(0, 0, h - 20, w, d, 40, mat.top, 'top')];
    for (const sx of [-1, 1]) for (const sy of [-1, 1]) {
      out.push(box(sx * (w / 2 - 80), sy * (d / 2 - 80), (h - 40) / 2, 60, 60, h - 40, mat.body, 'leg'));
    }
    return out;
  },

  chair(p, mat) {
    const w = p.w ?? 480, d = p.d ?? 520, h = p.h ?? 880;
    const out = [box(0, 0, 450, w, d, 50, mat.top, 'seat')];
    out.push(box(0, d / 2 - 25, (h + 450) / 2, w, 50, h - 450, mat.body, 'back'));
    for (const sx of [-1, 1]) for (const sy of [-1, 1]) {
      out.push(box(sx * (w / 2 - 40), sy * (d / 2 - 40), 225, 40, 40, 450, mat.body, 'leg'));
    }
    return out;
  },

  bed(p, mat) {
    const w = p.w ?? 1500, d = p.d ?? 2000, h = p.h ?? 900;
    return [
      box(0, 0, 250, w, d, 500, mat.body, 'base'),
      box(0, 0, 540, w - 40, d - 40, 180, mat.linen, 'mattress'),
      box(0, -d / 2 + 40, (h + 200) / 2, w, 80, h - 200, mat.body, 'headboard'),
    ];
  },

  wc(p, mat) {
    const w = p.w ?? 380, d = p.d ?? 700, h = p.h ?? 800;
    return [
      box(0, d / 2 - 100, h / 2, w, 200, h, mat.fixture, 'cistern'),
      box(0, -d / 4, 400, w, d * 0.6, 400, mat.fixture, 'bowl'),
      box(0, 0, 20, w * 0.6, d * 0.5, 40, mat.fixture, 'foot'),
    ];
  },

  basin(p, mat) {
    const w = p.w ?? 600, d = p.d ?? 450, h = p.h ?? 850;
    return [
      box(0, 0, h - 100, w, d, 150, mat.fixture, 'basin'),
      box(0, 0, (h - 175) / 2, w * 0.4, d * 0.35, h - 175, mat.fixture, 'pedestal'),
    ];
  },

  shower(p, mat) {
    const w = p.w ?? 900, d = p.d ?? 900, h = p.h ?? 2100;
    return [
      box(0, 0, 40, w, d, 80, mat.fixture, 'tray'),
      box(w / 2 - 15, 0, h / 2, 30, d, h, mat.glazing, 'screen'),
      box(0, -d / 2 + 15, h / 2, w, 30, h, mat.glazing, 'screen'),
    ];
  },

  tub(p, mat) {
    const w = p.w ?? 1700, d = p.d ?? 750, h = p.h ?? 560;
    return [
      box(0, 0, h / 2, w, d, h, mat.fixture, 'shell'),
    ];
  },
};

export const GENERATOR_NAMES = Object.keys(GENERATORS);

/** Material roles a generator may ask for, with fallbacks. */
export function resolveComponentMaterials(component, doc) {
  const cat = component.category;
  const base = {
    body: 'timber', front: 'paint-white', top: 'oak', frame: 'aluminium', leaf: 'timber',
    glazing: 'glass', iron: 'steel', plinth: 'paint-warm', fixture: 'tile', linen: 'fabric',
  };
  if (cat === 'door') Object.assign(base, { frame: 'paint-white', leaf: 'timber' });
  if (cat === 'window') Object.assign(base, { frame: 'aluminium', glazing: 'glass' });
  if (cat === 'fixture') Object.assign(base, { fixture: 'tile' });
  const declared = (component.material && typeof component.material === 'object') ? component.material : {};
  if (typeof component.material === 'string') base.body = component.material;
  const out = { ...base, ...declared };
  for (const k of Object.keys(out)) if (!doc.materials[out[k]]) out[k] = 'paint-white';
  return out;
}

/**
 * Build a component instance's faces.
 * @param {object} component definition from doc.components
 * @param {object} overrides instance-level params
 * @param {object} doc the document (for materials)
 * @returns {{pts:number[][], material:string, role:string}[]}
 */
export function buildComponent(component, overrides = {}, doc) {
  const gen = GENERATORS[component.gen];
  if (!gen) throw new Error(`component ${component.id} uses unknown generator ${component.gen}`);
  const params = { ...component.params, ...overrides };
  const mats = resolveComponentMaterials(component, doc);
  return gen(params, mats);
}
