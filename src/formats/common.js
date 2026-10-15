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
 * ponytail: two 32-bit hashed words, so ~64 bits of state spread over 22
 * characters — collisions are not plausible below millions of ids, but this is
 * NOT a UUID and must not be treated as one across files or systems. Upgrade to
 * a real 128-bit id (and drop GlobalId stability across exports) only if a
 * receiver ever demands RFC 4122.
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
    // `>>> 0` is load-bearing: `a ^ b` is a SIGNED int32, so roughly half of the
    // iterations would index chars[] negatively, read undefined and concatenate
    // the literal string "undefined" (ids came out 86-142 characters long and
    // every IFC export was rejected). A 22-character property test pins this.
    out += chars[((a ^ b) >>> 0) % chars.length];
  }
  return out;
}

/** Round without scientific notation surprises in text formats. */
export const f6 = (v) => {
  const r = Math.round(v * 1e6) / 1e6;
  return Object.is(r, -0) ? 0 : r;
};
