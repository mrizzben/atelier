// Shared helpers for the format writers.
//
// Every writer starts from the same place: the model's planar faces. Building
// them once here keeps IFC, DXF, glTF, OBJ and STL consistent — if the geometry
// differs between two exports, the bug is in one writer, never in the source.

import { buildModel } from '../core/build.js';
import { triangulateFace } from '../core/tessellate.js';
import { newellNormal } from '../core/geom.js';

/**
 * Model -> flat facet list plus the tag/material tables the writers need.
 * @param {import('../core/model.js').Model} model
 * @param {object} [opts] `level`, `visibleOnly` (default true), `tags`
 * @returns {{facets: object[], tags: object[], materials: object, stats: object}}
 */
export function collectFacets(model, opts = {}) {
  const visibleOnly = opts.visibleOnly !== false;
  const { faces } = buildModel(model, {
    levels: opts.level ? [opts.level] : undefined,
    respectTagVisibility: visibleOnly,
  });

  const facets = [];
  let skipped = 0;
  for (const f of faces) {
    const n = f.normal || newellNormal(f.pts);
    if (!n || (n[0] === 0 && n[1] === 0 && n[2] === 0)) { skipped++; continue; }
    const mat = model.doc.materials[f.material] || {};
    for (const tri of triangulateFace(f.pts, n)) {
      facets.push({ pts: tri, normal: n, tag: f.tag, material: f.material, role: f.role, ent: f.ent, opacity: mat.alpha ?? 1 });
    }
  }

  return {
    facets,
    tags: (model.doc.tags || []).filter((t) => !visibleOnly || t.visible !== false),
    materials: model.doc.materials || {},
    stats: { faces: faces.length, facets: facets.length, skipped },
  };
}

/** Group facets by tag. Writers that emit one object per layer use this. */
export function facetsByTag(facets) {
  const byTag = new Map();
  for (const f of facets) {
    if (!byTag.has(f.tag)) byTag.set(f.tag, []);
    byTag.get(f.tag).push(f);
  }
  return byTag;
}

/** '#rrggbb' -> [r, g, b] in 0..255. */
export function hexRgb(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex ?? '#cccccc').trim());
  const v = m ? parseInt(m[1], 16) : 0xcccccc;
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
}

/**
 * sRGB byte -> linear float, the conversion glTF's baseColorFactor expects.
 * Getting this wrong makes every exported model look washed out.
 */
export function srgbToLinear(c255) {
  const c = c255 / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/**
 * Deterministic GUID-shaped identifier derived from a string, for IFC/glTF ids.
 *
 * The result is exactly 22 characters of the IFC base64 alphabet (`0-9A-Za-z_$`),
 * which is what IfcRoot.GlobalId requires.
 *
 * ponytail: two 32-bit hashed words, so the id carries about 64 bits of real
 * entropy — NOT the 132 bits that 22 characters of a 64-symbol alphabet suggest,
 * and not a UUID. 64 bits is ~1.8e19 states, so collisions are not plausible
 * below millions of ids per project; do not treat it as globally unique across
 * projects either (seed it with a project prefix to get that). Upgrade to a real
 * RFC 4122 id only if a receiver demands one.
 */
export function stableGuid(seed, chars = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_$') {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  const s = String(seed);
  for (let i = 0; i < s.length; i++) {
    h1 = Math.imul(h1 ^ s.charCodeAt(i), 16777619) >>> 0;
    h2 = Math.imul(h2 + s.charCodeAt(i) + i, 2246822519) >>> 0;
  }
  let out = '';
  let a = h1;
  let b = h2;
  for (let i = 0; i < 22; i++) {
    a = (Math.imul(a, 1664525) + 1013904223) >>> 0;
    b = (Math.imul(b, 22695477) + 1) >>> 0;
    // Index with the TOP 6 bits of the xor, not the low 6 (`% chars.length`).
    // The generator is an LCG modulo 2^32, whose arithmetic is 2-adic: state_i
    // mod 2^k depends only on state_0 mod 2^k, and the low k bits have period
    // 2^k. Indexing with the low bits therefore collapses all 22 characters onto
    // (h1 mod 64, h2 mod 64) — 12 bits, ~2038 distinct ids ever, 'a' and 'A'
    // identical, and a duplicate GlobalId (data corruption) in any real IFC. The
    // high bits are the well-mixed ones. Do not "simplify" this back to
    // `(a ^ b) % chars.length`; the collision test in test/formats.test.js pins it.
    out += chars[(((a ^ b) >>> 0) >>> 26) % chars.length];
  }
  return out;
}

/** Round without scientific notation surprises in text formats. */
export const f6 = (v) => {
  const r = Math.round(v * 1e6) / 1e6;
  return Object.is(r, -0) ? 0 : r;
};
