// Faces -> a single interleaved GPU buffer + a handful of draw ranges.
//
// Small-GPU contract (this is the whole performance strategy):
//   * ONE interleaved ArrayBuffer, 24-byte stride:
//       position  float32 x3   (12 B)
//       normal    int8   x4    ( 4 B, normalized)
//       color     uint8  x4    ( 4 B, normalized)
//       surface   uint8  x2    ( 2 B: roughness, metallic, normalized)
//       padding                ( 2 B)
//   * Draw ranges are batched by (tag, transparent). A whole apartment is
//     typically <20 draws, an entire building <40 — versus one draw per object.
//   * Vertices are deduped per batch (position+normal), which merges the
//     coplanar quads of a wall run and roughly halves vertex count.
//   * No textures, no shadow maps, no post-processing: a weak integrated GPU
//     is fill-rate and bandwidth limited, so the win is in bytes moved, not
//     in shader tricks.

import { earCut, newellNormal } from './geom.js';

export const STRIDE = 24;
export const OFFSETS = { position: 0, normal: 12, color: 16, surface: 20 };

const colorCache = new Map();
/** '#rrggbb' -> [r,g,b] */
export function parseColor(hex) {
  if (colorCache.has(hex)) return colorCache.get(hex);
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '#cccccc').trim());
  const n = m ? parseInt(m[1], 16) : 0xcccccc;
  const out = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  colorCache.set(hex, out);
  return out;
}

function dominantAxis(n) {
  const ax = Math.abs(n[0]), ay = Math.abs(n[1]), az = Math.abs(n[2]);
  if (ax >= ay && ax >= az) return 0;
  return ay >= az ? 1 : 2;
}

/** Triangulate a planar face (any vertex count) into point triples. */
export function triangulateFace(pts, normal) {
  const n = pts.length;
  if (n < 3) return [];
  if (n === 3) return [[pts[0], pts[1], pts[2]]];
  if (n === 4) return [[pts[0], pts[1], pts[2]], [pts[0], pts[2], pts[3]]];
  const axis = dominantAxis(normal);
  const project = (p) => {
    if (axis === 0) return [p[1], p[2]];
    if (axis === 1) return [p[0], p[2]];
    return [p[0], p[1]];
  };
  const flat = pts.map(project);
  const map = new Map(flat.map((p, i) => [`${p[0]},${p[1]}`, pts[i]]));
  return earCut(flat, []).map((tri) => tri.map((p) => map.get(`${p[0]},${p[1]}`) ?? [p[0], p[1], 0]));
}

/**
 * @param {object[]} faces from build.js
 * @param {object} doc the document (for material colours)
 * @param {object} [opts]
 * @param {boolean} [opts.dedupe=true]
 * @returns {{buffer:ArrayBuffer, indices:Uint32Array, count:number, batches:object[], stats:object}}
 *   `buffer` is the interleaved vertex data (stride 24, offsets above);
 *   `indices` is a separate Uint32Array. Both are ready to upload as-is.
 */
export function tessellate(faces, doc, opts = {}) {
  const dedupe = opts.dedupe !== false;
  const materials = doc?.materials ?? {};

  // group by (tag, transparent)
  const groups = new Map();
  for (const f of faces) {
    const m = materials[f.material] || {};
    const transparent = (m.alpha ?? 1) < 0.999;
    const key = `${f.tag}|${transparent ? 1 : 0}`;
    if (!groups.has(key)) groups.set(key, { tag: f.tag, transparent, faces: [] });
    groups.get(key).faces.push(f);
  }

  const buffers = [];
  const batches = [];
  let vertexCursor = 0;
  let idxCursor = 0;
  const stats = { faces: 0, triangles: 0, transparentTriangles: 0, rejected: 0 };

  for (const g of [...groups.values()].sort((a, b) => Number(a.transparent) - Number(b.transparent))) {
    const local = { positions: [], normals: [], colors: [], surfaces: [], indices: [] };
    const seen = dedupe ? new Map() : null;

    const emit = (p, n, col, surf) => {
      if (seen) {
        const key = `${(p[0] * 1e4) | 0},${(p[1] * 1e4) | 0},${(p[2] * 1e4) | 0},${(n[0] * 1e3) | 0},${(n[1] * 1e3) | 0},${(n[2] * 1e3) | 0},${col[0]},${col[1]},${col[2]},${surf[0]},${surf[1]}`;
        const hit = seen.get(key);
        if (hit !== undefined) return hit;
        const idx = local.positions.length / 3;
        seen.set(key, idx);
        push(p, n, col, surf);
        return idx;
      }
      const idx = local.positions.length / 3;
      push(p, n, col, surf);
      return idx;
    };
    const push = (p, n, col, surf) => {
      local.positions.push(p[0], p[1], p[2]);
      local.normals.push(Math.round(n[0] * 127), Math.round(n[1] * 127), Math.round(n[2] * 127), 127);
      local.colors.push(col[0], col[1], col[2], 255);
      local.surfaces.push(Math.round((surf[0] ?? 0.8) * 255), Math.round((surf[1] ?? 0) * 255));
    };

    for (const f of g.faces) {
      const norm = f.normal || newellNormal(f.pts);
      if (!Number.isFinite(norm[0]) || (norm[0] === 0 && norm[1] === 0 && norm[2] === 0)) { stats.rejected++; continue; }
      const m = materials[f.material] || {};
      const col = parseColor(m.color);
      const surf = [m.roughness ?? 0.8, m.metallic ?? 0];
      const tris = triangulateFace(f.pts, norm);
      if (!tris.length) { stats.rejected++; continue; }
      for (const t of tris) {
        const base = vertexCursor;
        const a = emit(t[0], norm, col, surf);
        const b = emit(t[1], norm, col, surf);
        const c = emit(t[2], norm, col, surf);
        local.indices.push(base + a, base + b, base + c);
        stats.triangles++;
        if (g.transparent) stats.transparentTriangles++;
      }
      stats.faces++;
    }
    if (!local.indices.length) continue;
    batches.push({
      tag: g.tag, transparent: g.transparent,
      indexStart: idxCursor, indexCount: local.indices.length,
      vertexStart: vertexCursor, vertexCount: local.positions.length / 3,
      material: g.faces[0]?.material ?? null,
    });
    buffers.push(local);
    idxCursor += local.indices.length;
    vertexCursor += local.positions.length / 3;
  }

  const totalVerts = vertexCursor;
  const totalIdx = idxCursor;
  const buffer = new ArrayBuffer(totalVerts * STRIDE);
  const byteView = new Uint8Array(buffer);
  const f32 = new Float32Array(buffer);
  const i8 = new Int8Array(buffer);

  let v = 0;
  for (const local of buffers) {
    for (let i = 0; i < local.positions.length; i += 3, v++) {
      const o = v * STRIDE;
      f32[o / 4 + 0] = local.positions[i];
      f32[o / 4 + 1] = local.positions[i + 1];
      f32[o / 4 + 2] = local.positions[i + 2];
      i8[o + 12] = local.normals[(i / 3) * 4];
      i8[o + 13] = local.normals[(i / 3) * 4 + 1];
      i8[o + 14] = local.normals[(i / 3) * 4 + 2];
      i8[o + 15] = 127;
      byteView[o + 16] = local.colors[(i / 3) * 4];
      byteView[o + 17] = local.colors[(i / 3) * 4 + 1];
      byteView[o + 18] = local.colors[(i / 3) * 4 + 2];
      byteView[o + 19] = local.colors[(i / 3) * 4 + 3];
      byteView[o + 20] = local.surfaces[(i / 3) * 2];
      byteView[o + 21] = local.surfaces[(i / 3) * 2 + 1];
      byteView[o + 22] = 0;
      byteView[o + 23] = 0;
    }
  }

  // indices are always 32-bit; a building of this kind stays far below 4 G verts
  const indices = new Uint32Array(totalIdx);
  {
    let o = 0;
    for (const local of buffers) {
      for (const i of local.indices) indices[o++] = i;
    }
  }

  const stats2 = {
    ...stats,
    vertices: totalVerts,
    indices: totalIdx,
    drawCalls: batches.length,
    batchCount: batches.length,
    bytesVertices: totalVerts * STRIDE,
    bytesIndices: totalIdx * 4,
    bytes: totalVerts * STRIDE + totalIdx * 4,
    indicesAreUint32: true,
  };
  return { buffer, indices, count: totalVerts, batches, stats: stats2 };
}

/**
 * Budget check for the small-GPU target. Returns `{ok, over:[...]}`.
 * Defaults are tuned for Intel HD 530 / Radeon Pro 450 class hardware driving
 * a 1600x1000 viewport at 60fps with headroom to spare.
 */
export const GPU_BUDGET = {
  triangles: 250_000,
  drawCalls: 64,
  vramBytes: 12 * 1024 * 1024,
  vertices: 150_000,
};

export function checkBudget(stats, budget = GPU_BUDGET) {
  const over = [];
  for (const [k, limit] of Object.entries(budget)) {
    if (stats[k] > limit) over.push({ metric: k, value: stats[k], limit });
  }
  return { ok: over.length === 0, over, budget, stats };
}

/** JSON-safe form of a packet (base64) for the viewer or HTTP transport. */
export function packetToBase64(packet) {
  const b64 = (view) => Buffer.from(view.buffer, view.byteOffset, view.byteLength).toString('base64');
  return {
    stride: STRIDE,
    offsets: OFFSETS,
    count: packet.count,
    batches: packet.batches,
    stats: packet.stats,
    vertices: b64(new Uint8Array(packet.buffer)),
    indices: b64(packet.indices),
  };
}

/** CPU ray cast against built faces. Zero GPU involvement — no readback cost. */
export function raycast(faces, origin, dir, { maxDistance = Infinity } = {}) {
  let best = null;
  const [ox, oy, oz] = origin;
  const [dx, dy, dz] = dir;
  for (const f of faces) {
    const hit = rayFace(f, ox, oy, oz, dx, dy, dz);
    if (hit !== null && hit > 1e-3 && hit < maxDistance && (!best || hit < best.distance)) {
      best = { distance: hit, ent: f.ent, tag: f.tag, material: f.material, role: f.role, point: [ox + dx * hit, oy + dy * hit, oz + dz * hit], face: f };
    }
  }
  return best;
}

function rayFace(f, ox, oy, oz, dx, dy, dz) {
  const n = f.normal || newellNormal(f.pts);
  const a = f.pts[0];
  const denom = n[0] * dx + n[1] * dy + n[2] * dz;
  if (Math.abs(denom) < 1e-9) return null;
  const t = (n[0] * (a[0] - ox) + n[1] * (a[1] - oy) + n[2] * (a[2] - oz)) / denom;
  if (t <= 0) return null;
  const px = ox + dx * t, py = oy + dy * t, pz = oz + dz * t;
  return pointInPoly3([px, py, pz], f.pts, n) ? t : null;
}

function pointInPoly3(p, pts, n) {
  let sign = 0;
  for (let i = 0, len = pts.length; i < len; i++) {
    const a = pts[i], b = pts[(i + 1) % len];
    const e1 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const e2 = [p[0] - a[0], p[1] - a[1], p[2] - a[2]];
    const c = [
      e1[1] * e2[2] - e1[2] * e2[1],
      e1[2] * e2[0] - e1[0] * e2[2],
      e1[0] * e2[1] - e1[1] * e2[0],
    ];
    const d = c[0] * n[0] + c[1] * n[1] + c[2] * n[2];
    if (Math.abs(d) < 1e-9) continue;
    const s = Math.sign(d);
    if (sign === 0) sign = s;
    else if (s !== sign) return false;
  }
  return true;
}
