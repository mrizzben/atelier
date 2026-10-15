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
  perp: (a) => [-a[1], a[0]],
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

/** Is the bridge a-b inside ring (midpoint test) and non-crossing? */
function bridgeVisible(a, b, ring) {
  const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  return pointInRing(mid, ring) && !segmentCrossesRing(a, b, ring);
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
    .map((h) => ensureCW(dedupeRing(h)))
    .filter((h) => h.length >= 3)
    .sort((a, b) => {
      const ax = Math.max(...a.map((p) => p[0]));
      const bx = Math.max(...b.map((p) => p[0]));
      return ax - bx;
    });

  for (const hole of hs) {
    ring = bridgeHole(ring, hole);
  }
  return earClip(ring);
}

function bridgeHole(ring, hole) {
  // hole vertex with max x, then the nearest ring vertex with a clear view
  let hi = 0;
  for (let i = 1; i < hole.length; i++) if (hole[i][0] > hole[hi][0]) hi = i;
  const H = hole[hi];

  let bestK = -1;
  let bestD = Infinity;
  for (let k = 0; k < ring.length; k++) {
    const d = d2.dist(ring[k], H);
    if (d < bestD && bridgeVisible(H, ring[k], ring)) {
      bestD = d;
      bestK = k;
    }
  }
  if (bestK < 0) {
    // fall back to nearest ring vertex regardless of visibility
    for (let k = 0; k < ring.length; k++) {
      const d = d2.dist(ring[k], H);
      if (d < bestD) { bestD = d; bestK = k; }
    }
  }
  const rotated = [...hole.slice(hi), ...hole.slice(0, hi)];
  return [
    ...ring.slice(0, bestK + 1),
    ...rotated,
    rotated[0],
    ...ring.slice(bestK),
  ];
}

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
      for (const j of idx) {
        if (j === ia || j === ib || j === ic) continue;
        const p = ring[j];
        if (pointInTriangle(p, a, b, c)) { ok = false; break; }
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

function pointInTriangle(p, a, b, c) {
  const s = (u, v, w) => (v[0] - u[0]) * (w[1] - u[1]) - (w[0] - u[0]) * (v[1] - u[1]);
  const d1 = s(a, b, p), d2 = s(b, c, p), d3 = s(c, a, p);
  const neg = d1 < -EPS || d2 < -EPS || d3 < -EPS;
  const pos = d1 > EPS || d2 > EPS || d3 > EPS;
  return !(neg && pos);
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
