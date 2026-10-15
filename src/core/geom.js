// 2D/3D geometry primitives. Plain arrays, no dependencies, no allocation tricks.
// Ring = [[x,y], ...]. Point3 = [x,y,z]. Face = { pts: Point3[], ... }.
//
// Conventions: Z-up right-handed, mm. A "ring" winds CCW for outer boundaries.

const EPS = 1e-7;

// ---------------------------------------------------------------- vectors
export const vadd = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const vsub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const vmul = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
export const vdot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const vcross = (a, b) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
export const vlen = (a) => Math.hypot(a[0], a[1], a[2]);
export const vdist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
export function vnorm(a) {
  const l = vlen(a);
  return l < EPS ? [0, 0, 0] : [a[0] / l, a[1] / l, a[2] / l];
}
/** 2D helpers; z is ignored. */
export const d2 = {
  sub: (a, b) => [a[0] - b[0], a[1] - b[1]],
  add: (a, b) => [a[0] + b[0], a[1] + b[1]],
  mul: (a, s) => [a[0] * s, a[1] * s],
  dot: (a, b) => a[0] * b[0] + a[1] * b[1],
  cross: (a, b) => a[0] * b[1] - a[1] * b[0],
  len: (a) => Math.hypot(a[0], a[1]),
  dist: (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]),
  norm(a) {
    const l = Math.hypot(a[0], a[1]);
    return l < EPS ? [0, 0] : [a[0] / l, a[1] / l];
  },
  /** left-hand normal of a direction */
  perp: (a) => [a[1] === 0 ? 0 : -a[1], a[0]],
  lerp: (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t],
  rot: (a, deg) => {
    const r = (deg * Math.PI) / 180, c = Math.cos(r), s = Math.sin(r);
    return [a[0] * c - a[1] * s, a[0] * s + a[1] * c];
  },
};

export function round(p, places = 4) {
  const f = 10 ** places;
  return p.map((v) => Math.round(v * f) / f);
}

// ---------------------------------------------------------------- polygons
export function signedArea2(ring) {
  let a = 0;
  for (let i = 0, n = ring.length; i < n; i++) {
    const p = ring[i], q = ring[(i + 1) % n];
    a += p[0] * q[1] - q[0] * p[1];
  }
  return a / 2;
}
export const area2 = (ring) => Math.abs(signedArea2(ring));

export function ensureCCW(ring) {
  return signedArea2(ring) < 0 ? [...ring].reverse() : ring.map((p) => p.slice());
}
export function ensureCW(ring) {
  return signedArea2(ring) > 0 ? [...ring].reverse() : ring.map((p) => p.slice());
}

export function ringBBox(ring) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of ring) {
    if (p[0] < x0) x0 = p[0];
    if (p[1] < y0) y0 = p[1];
    if (p[0] > x1) x1 = p[0];
    if (p[1] > y1) y1 = p[1];
  }
  return [[x0, y0], [x1, y1]];
}
export const bboxSize = (bb) => [bb[1][0] - bb[0][0], bb[1][1] - bb[0][1]];
export const bboxCenter = (bb) => [(bb[0][0] + bb[1][0]) / 2, (bb[0][1] + bb[1][1]) / 2];
export function bboxUnion(list) {
  const out = [[Infinity, Infinity], [-Infinity, -Infinity]];
  for (const bb of list) {
    out[0][0] = Math.min(out[0][0], bb[0][0]);
    out[0][1] = Math.min(out[0][1], bb[0][1]);
    out[1][0] = Math.max(out[1][0], bb[1][0]);
    out[1][1] = Math.max(out[1][1], bb[1][1]);
  }
  return out;
}

export function pointInRing(pt, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > pt[1]) !== (yj > pt[1]) && pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export function dedupeRing(ring, eps = 1e-6) {
  const out = [];
  for (const p of ring) {
    const last = out[out.length - 1];
    if (!last || Math.hypot(p[0] - last[0], p[1] - last[1]) > eps) out.push([p[0], p[1]]);
  }
  if (out.length > 2 && Math.hypot(out[0][0] - out[out.length - 1][0], out[0][1] - out[out.length - 1][1]) <= eps) out.pop();
  return out;
}

function segIntersect(a, b, c, d) {
  const r = [b[0] - a[0], b[1] - a[1]];
  const s = [d[0] - c[0], d[1] - c[1]];
  const den = r[0] * s[1] - r[1] * s[0];
  if (Math.abs(den) < EPS) return false;
  const t = ((c[0] - a[0]) * s[1] - (c[1] - a[1]) * s[0]) / den;
  const u = ((c[0] - a[0]) * r[1] - (c[1] - a[1]) * r[0]) / den;
  return t > EPS && t < 1 - EPS && u > EPS && u < 1 - EPS;
}

/** Does segment a-b cross any edge of ring (strict interior crossings)? */
export function segmentCrossesRing(a, b, ring) {
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    if (segIntersect(a, b, ring[j], ring[i])) return true;
  }
  return false;
}

/**
 * Ear clipping with hole support.
 *
 * Holes are bridged into the outer ring by the classic "nearest visible vertex"
 * diagonal. This is O(n^2) and assumes the hole is a simple polygon; it is exact
 * for the rectilinear and near-rectilinear rings this modeler produces.
 *
 * ponytail: bridging uses nearest-visible-vertex instead of earcut's full
 * diagonal search. Upgrade to a proper earcut port if wildly star-shaped holes
 * with many concavities need triangulating.
 *
 * @param {number[][]} outer CCW
 * @param {number[][][]} holes CW or CCW (normalised internally)
 * @returns {number[][]} triangles as 2D point triples
 */
export function earCut(outer, holes = []) {
  let ring = ensureCCW(dedupeRing(outer));
  if (ring.length < 3) return [];

  const hs = holes
    .filter((h) => h && h.length >= 3)
    .map((h) => dedupeRing(h));
  if (hs.length === 0) return earClipWithCheck(ring);
  return trapezoidTriangulate(ring, hs);
}

/** Sanity-sum a triangle list's area. */
function triangleArea2(tris) {
  let a = 0;
  for (const t of tris) {
    a += Math.abs((t[1][0] - t[0][0]) * (t[2][1] - t[0][1]) - (t[2][0] - t[0][0]) * (t[1][1] - t[0][1])) / 2;
  }
  return a;
}

/**
 * Ear clipping is exact and cheap for simple rings, but its fan fallback is
 * wrong when it gets stuck. Verify the area and switch method if it slipped.
 */
function earClipWithCheck(ring) {
  const expected = Math.abs(signedArea2(ring));
  const tris = earClip(ring);
  if (Math.abs(triangleArea2(tris) - expected) <= Math.max(1, expected * 1e-9)) return tris;
  return trapezoidTriangulate(ring, []);
}

/**
 * Exact triangulation of a ring with holes by vertical slab decomposition.
 *
 * Why not bridge the holes and ear-clip, the usual answer? Because bridging is a
 * heuristic: with two or more holes the merged ring stops being simple, the ear
 * clipper gets stuck, and its fallback emits overlapping triangles that silently
 * double a slab's area. That is a data-corruption bug in a modelling tool, and
 * it is not fixable by tuning the heuristic.
 *
 * This method needs no bridging, no hole orientation and no convexity:
 *   - take every vertex x as a slab boundary, so no edge can start inside a slab
 *   - inside one slab every edge runs the full width and cannot cross another
 *   - so sampling the vertical mid-line gives the ring's inside intervals, and
 *     each interval is an exact trapezoid bounded by the two edges it found
 * Consequence: hole winding is irrelevant (even-odd rule) and the result is
 * exact for any simple ring, however many holes it has.
 *
 * @param {number[][]} outer
 * @param {number[][][]} holes
 */
export function trapezoidTriangulate(outer, holes = []) {
  const rings = [outer, ...holes].filter((r) => r && r.length >= 3);
  const edges = [];
  for (const r of rings) {
    for (let i = 0; i < r.length; i++) edges.push([r[i], r[(i + 1) % r.length]]);
  }
  const xs = [...new Set(edges.flat().map((p) => p[0]))].sort((a, b) => a - b);
  const tris = [];
  const yAt = (e, x) => {
    const dx = e[1][0] - e[0][0];
    return Math.abs(dx) < 1e-12 ? e[0][1] : e[0][1] + ((e[1][1] - e[0][1]) * (x - e[0][0])) / dx;
  };

  for (let s = 0; s < xs.length - 1; s++) {
    const x0 = xs[s];
    const x1 = xs[s + 1];
    if (x1 - x0 < 1e-9) continue;
    const xm = (x0 + x1) / 2;
    const crossings = [];
    for (const e of edges) {
      const [ax, bx] = [e[0][0], e[1][0]];
      if ((ax <= xm && bx > xm) || (bx <= xm && ax > xm)) {
        crossings.push({ y: yAt(e, xm), e });
      }
    }
    crossings.sort((p, q) => p.y - q.y);
    for (let k = 0; k + 1 < crossings.length; k += 2) {
      const be = crossings[k].e;
      const te = crossings[k + 1].e;
      if (be === te) continue;
      const quad = [
        [x0, yAt(be, x0)], [x1, yAt(be, x1)],
        [x1, yAt(te, x1)], [x0, yAt(te, x0)],
      ];
      if (x1 - x0 < 1e-9) continue;
      tris.push([quad[0], quad[1], quad[2]]);
      tris.push([quad[0], quad[2], quad[3]]);
    }
  }
  return tris.filter((t) =>
    Math.abs((t[1][0] - t[0][0]) * (t[2][1] - t[0][1]) - (t[2][0] - t[0][0]) * (t[1][1] - t[0][1])) > 1e-9);
}

/**
 * Ear clipping for simple rings: O(n^2), exact, and produces the fewest
 * triangles for the rectilinear rings this modeler mostly deals with.
 * @param {number[][]} ring CCW
 * @returns {number[][]} triangles
 */
function earClip(ring) {
  const tris = [];
  const idx = ring.map((_, i) => i);
  let guard = idx.length * idx.length + 64;

  const cross = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);

  while (idx.length > 3 && guard-- > 0) {
    let clipped = false;
    for (let i = 0; i < idx.length; i++) {
      const ia = idx[(i + idx.length - 1) % idx.length];
      const ib = idx[i];
      const ic = idx[(i + 1) % idx.length];
      const a = ring[ia], b = ring[ib], c = ring[ic];
      if (cross(a, b, c) <= EPS) continue; // reflex or degenerate
      let ok = true;
      for (let k = 0; k < idx.length; k++) {
        const j = idx[k];
        if (j === ia || j === ib || j === ic) continue;
        const p = ring[j];
        // Only a REFLEX vertex can block an ear. Bridging a hole duplicates two
        // vertices (the slit); those are convex or collinear, and an inclusive
        // test lets them veto every candidate ear, which is what made
        // two-hole slabs fall back to a fan and double their area.
        const prev = ring[idx[(k + idx.length - 1) % idx.length]];
        const next = ring[idx[(k + 1) % idx.length]];
        if (cross(prev, p, next) >= -EPS) continue; // convex or collinear: cannot block
        if (pointInTriangleStrict(p, a, b, c)) { ok = false; break; }
      }
      if (!ok) continue;
      tris.push([a, b, c]);
      idx.splice(i, 1);
      clipped = true;
      break;
    }
    if (!clipped) break; // self-intersecting input: bail to fan fallback
  }

  if (idx.length > 3) {
    // ponytail: fan fallback for input earClip could not resolve (self
    // intersecting or numerically nasty rings). Upgrade if it ever produces
    // visibly wrong slabs.
    const a = ring[idx[0]];
    for (let i = 1; i < idx.length - 1; i++) tris.push([a, ring[idx[i]], ring[idx[i + 1]]]);
  } else if (idx.length === 3) {
    tris.push([ring[idx[0]], ring[idx[1]], ring[idx[2]]]);
  }
  return tris;
}

/**
 * Strictly-inside test.
 *
 * This MUST exclude points on the triangle's edges. When a hole is bridged into
 * the outer ring, the bridge makes several vertices exactly collinear with the
 * outer diagonal; an inclusive test then reports them as "inside" and blocks
 * every candidate ear, so the clipper bails to its fan fallback and produces
 * overlapping triangles. That silently double-counted slab areas before it was
 * caught by the earCut area test.
 */
function pointInTriangleStrict(p, a, b, c) {
  const s = (u, v, w) => (v[0] - u[0]) * (w[1] - u[1]) - (w[0] - u[0]) * (v[1] - u[1]);
  const d1 = s(a, b, p), d2 = s(b, c, p), d3 = s(c, a, p);
  return (d1 > EPS && d2 > EPS && d3 > EPS) || (d1 < -EPS && d2 < -EPS && d3 < -EPS);
}

// ------------------------------------------------------- 1D interval logic
/**
 * Complement of `cutters` within [0, length]. The workhorse behind wall
 * openings: a wall face is a full-height interval minus every opening.
 * @returns {[number,number][]} sorted, non-overlapping remaining intervals
 */
export function intervalSubtract(length, cutters) {
  const cuts = cutters
    .map(([a, b]) => [Math.max(0, Math.min(a, b)), Math.min(length, Math.max(a, b))])
    .filter(([a, b]) => b - a > EPS)
    .sort((x, y) => x[0] - y[0]);
  const out = [];
  let cursor = 0;
  for (const [a, b] of cuts) {
    if (a > cursor + EPS) out.push([cursor, a]);
    cursor = Math.max(cursor, b);
  }
  if (cursor < length - EPS) out.push([cursor, length]);
  return out;
}

/** Union of intervals (used by reveal merging and plan poche). */
export function intervalUnion(intervals) {
  const s = [...intervals].sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const iv of s) {
    const last = out[out.length - 1];
    if (last && iv[0] <= last[1] + EPS) last[1] = Math.max(last[1], iv[1]);
    else out.push([...iv]);
  }
  return out;
}

// ------------------------------------------------------------- polygons 3D
export function newellNormal(pts) {
  let nx = 0, ny = 0, nz = 0;
  for (let i = 0, n = pts.length; i < n; i++) {
    const p = pts[i], q = pts[(i + 1) % n];
    nx += (p[1] - q[1]) * (p[2] + q[2]);
    ny += (p[2] - q[2]) * (p[0] + q[0]);
    nz += (p[0] - q[0]) * (p[1] + q[1]);
  }
  return vnorm([nx, ny, nz]);
}

export function polyArea3(pts) {
  const n = newellNormal(pts);
  let a = [0, 0, 0];
  for (let i = 0; i < pts.length; i++) {
    a = vadd(a, vcross(pts[i], pts[(i + 1) % pts.length]));
  }
  return Math.abs(vdot(a, n)) / 2;
}

/** Slice a 3D polygon by plane z = h. Returns {below, above} point lists. */
export function slicePolyZ(pts, h) {
  const below = [], above = [];
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const p = pts[i], q = pts[(i + 1) % n];
    const dp = p[2] - h, dq = q[2] - h;
    if (dp <= EPS) below.push(p);
    if (dp >= -EPS) above.push(p);
    if ((dp > EPS && dq < -EPS) || (dp < -EPS && dq > EPS)) {
      const t = dp / (dp - dq);
      const x = [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t, h];
      below.push(x);
      above.push(x);
    }
  }
  return { below, above };
}

// ------------------------------------------------------------- transforms
export const IDENTITY_TF = { pos: [0, 0, 0], rot: 0, scale: [1, 1, 1], mirror: false };

export function applyTransform(p, tf = IDENTITY_TF) {
  const s = tf.scale || [1, 1, 1];
  let x = p[0] * (s[0] ?? 1);
  let y = p[1] * (s[1] ?? 1);
  const z = (p[2] ?? 0) * (s[2] ?? 1);
  if (tf.mirror) x = -x;
  if (tf.rot) {
    const r = (tf.rot * Math.PI) / 180, c = Math.cos(r), sn = Math.sin(r);
    const nx = x * c - y * sn;
    const ny = x * sn + y * c;
    x = nx; y = ny;
  }
  const o = tf.pos || [0, 0, 0];
  return [x + o[0], y + o[1], z + o[2]];
}

// --------------------------------------------------------------- box maker
/**
 * Axis-aligned box as 6 quads, outward winding.
 * @param {[number,number,number]} center
 * @param {[number,number,number]} size full extents (dx,dy,dz)
 */
export function boxFaces(center, size) {
  const [cx, cy, cz] = center;
  const [dx, dy, dz] = size;
  const x0 = cx - dx / 2, x1 = cx + dx / 2;
  const y0 = cy - dy / 2, y1 = cy + dy / 2;
  const z0 = cz - dz / 2, z1 = cz + dz / 2;
  const v = [
    [x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0],
    [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1],
  ];
  return [
    [v[0], v[3], v[2], v[1]], // bottom (-Z)
    [v[4], v[5], v[6], v[7]], // top (+Z)
    [v[0], v[1], v[5], v[4]], // -Y
    [v[2], v[3], v[7], v[6]], // +Y
    [v[1], v[2], v[6], v[5]], // +X
    [v[0], v[4], v[7], v[3]], // -X
  ];
}

export function boxBounds(center, size) {
  return [
    [center[0] - size[0] / 2, center[1] - size[1] / 2, center[2] - size[2] / 2],
    [center[0] + size[0] / 2, center[1] + size[1] / 2, center[2] + size[2] / 2],
  ];
}

export function bbox3Union(a, b) {
  if (!a) return b;
  if (!b) return a;
  return [
    [Math.min(a[0][0], b[0][0]), Math.min(a[0][1], b[0][1]), Math.min(a[0][2], b[0][2])],
    [Math.max(a[1][0], b[1][0]), Math.max(a[1][1], b[1][1]), Math.max(a[1][2], b[1][2])],
  ];
}

export function bbox3Of(points) {
  return points.reduce((acc, p) => bbox3Union(acc, [p.slice(), p.slice()]), null);
}

/** Circle as a ring (used by columns). */
export function circleRing(cx, cy, r, segments = 24, startDeg = 0) {
  const out = [];
  for (let i = 0; i < segments; i++) {
    const a = ((startDeg + (360 * i) / segments) * Math.PI) / 180;
    out.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
  }
  return out;
}

/** Arc as a polyline (used by door swing graphics and arched heads). */
export function arcPoints(cx, cy, r, a0Deg, a1Deg, segments = 16) {
  const out = [];
  for (let i = 0; i <= segments; i++) {
    const a = ((a0Deg + ((a1Deg - a0Deg) * i) / segments) * Math.PI) / 180;
    out.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
  }
  return out;
}

export { EPS };
