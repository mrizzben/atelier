// Solid builders: semantic entity -> planar faces (world mm, Z-up).
//
// THE key design decision in this file: there is no CSG kernel.
//
// Architectural geometry is overwhelmingly "profile swept along an axis, minus
// rectangular holes". A wall is a 2D strip extruded vertically; a door or window
// is an interval on the wall's 1D axis. So openings are resolved with 1D
// interval subtraction (intervalSubtract) and the reveals fall out for free.
// That removes an entire BSP/CSG subsystem, keeps every face exactly planar,
// and makes the whole model deterministic and cheap on weak GPUs.
//
// ponytail: joints between wall segments are butt-joined with a t/2 extension
// rather than mitred. Upgrade to mitre joins if angled walls need clean corner
// faces in elevation.

import {
  d2, boxFaces, earCut, ensureCCW, ensureCW, intervalSubtract, newellNormal,
  polyArea3, circleRing,
} from './geom.js';
import { buildComponent } from './components.js';

const DEFAULT_MATERIAL = {
  wall: 'paint-white', slab: 'concrete', column: 'concrete', beam: 'concrete',
  stair: 'concrete', mesh: 'plaster', instance: 'paint-white', space: null,
};

/**
 * Face roles are semantic, so agents can find e.g. every wall reveal.
 *
 * `outward` is the direction the face must point. Builders always know it from
 * their own frame, so they pass it and get an exact winding. Do NOT go back to
 * guessing orientation from an entity centroid: that flips reveal faces (a sill
 * reveal sits below the wall's centroid) and silently corrupts volumes, exports
 * and backface culling. `volumeOf()` in standards.js is the regression oracle.
 */
function face(pts, ent, tag, material, role, outward) {
  let p = pts;
  if (outward) {
    const n = newellNormal(p);
    if (n[0] * outward[0] + n[1] * outward[1] + n[2] * outward[2] < 0) {
      p = [...p].reverse();
    }
  }
  return { pts: p, ent, tag, material, role, area: polyArea3(p), normal: newellNormal(p) };
}

// ------------------------------------------------------------------- walls
function wallFrames(wall) {
  const path = wall.path;
  const cum = [0];
  for (let i = 1; i < path.length; i++) cum.push(cum[i - 1] + d2.dist(path[i - 1], path[i]));
  return { cum, total: cum[cum.length - 1] };
}

function lateralRange(wall) {
  const t = wall.thickness;
  switch (wall.justify) {
    case 'left': return [0, t];
    case 'right': return [-t, 0];
    default: return [-t / 2, t / 2];
  }
}

/**
 * Resolve an opening onto its host wall's segment axis.
 *
 * Single source of truth for "is this opening actually in this wall". Both the
 * 3D builder and the plan drawing call it, so an opening that hangs off the end
 * of its wall cannot appear in one and silently vanish from the other.
 *
 * @returns {{i:number, a:number, b:number, s0:number, s1:number, sill:number,
 *            head:number, segLen:number, through:boolean, clipped:boolean}|null}
 *   null when the opening lies entirely outside its host.
 */
export function openingPlacement(wall, opening) {
  const { cum } = wallFrames(wall);
  let i = 0;
  while (i < wall.path.length - 2 && opening.along > cum[i + 1]) i++;
  const segLen = cum[i + 1] - cum[i];
  const rel = opening.along - cum[i];
  // `along` is measured from the start of the wall path; `edge` says which part
  // of the opening `along` refers to.
  let s0;
  let s1;
  if (opening.edge === 'end') { s0 = rel - opening.width; s1 = rel; }
  else if (opening.edge === 'start') { s0 = rel; s1 = rel + opening.width; }
  else { s0 = rel - opening.width / 2; s1 = rel + opening.width / 2; }
  const a = Math.max(0, s0);
  const b = Math.min(segLen, s1);
  const sill = Math.max(0, opening.sill ?? 0);
  const head = Math.min(wall.height, sill + opening.height);
  if (b - a < 1 || head <= sill) return null;
  return {
    i, a, b, s0, s1, sill, head, segLen,
    through: sill <= 0 && head >= wall.height - 1e-6,
    clipped: a > s0 + 1e-6 || b < s1 - 1e-6,
  };
}

function buildWall(model, wall, opts) {
  const { cum } = wallFrames(wall);
  const [lo, hi] = lateralRange(wall);
  const H = wall.height;
  const baseZ = wall.base || 0;
  const mat = wall.material || DEFAULT_MATERIAL.wall;
  const faces = [];
  const n = wall.path.length;

  // Resolve every opening once; drop the ones that fall outside the host.
  const placed = [];
  for (const o of model.openingsOf(wall.id)) {
    const pl = openingPlacement(wall, o);
    if (pl) placed.push({ o, ...pl });
  }

  for (let i = 0; i < n - 1; i++) {
    const A = wall.path[i];
    const B = wall.path[i + 1];
    const segLen = cum[i + 1] - cum[i];
    if (segLen < 1e-6) continue;
    const u = d2.norm(d2.sub(B, A));
    const nv = d2.perp(u); // left normal
    const P = (l, s, z) => [
      A[0] + u[0] * s + nv[0] * l,
      A[1] + u[1] * s + nv[1] * l,
      baseZ + z,
    ];

    // Extend interior ends by t/2 so corners close without mitring.
    const extA = i > 0 ? wall.thickness / 2 : 0;
    const extB = i < n - 2 ? wall.thickness / 2 : 0;
    const domStart = -extA;
    const domLen = segLen + extA + extB;
    const seg = placed
      .filter((p) => p.i === i)
      .map((p) => ({ o: p.o, a: p.a, b: p.b, sill: p.sill, head: p.head, through: p.through }))
      .sort((x, y) => x.a - y.a);

    const toDom = (iv) => [iv[0] - domStart, iv[1] - domStart];
    const fromDom = (iv) => [iv[0] + domStart, iv[1] + domStart];
    // The wall's sole (z=0) and its top (z=H) are interrupted only where an
    // opening actually reaches that level: a floor-to-head door removes the
    // sole, a head-of-wall opening removes the top. Getting this wrong leaves
    // the shell open, which is invisible in the viewport but breaks volumes,
    // glTF and IFC. closureCheck() in test/build.test.js is the guard.
    const allCuts = seg.map((s) => toDom([s.a, s.b]));
    const soleCuts = seg.filter((s) => s.sill <= 0).map((s) => toDom([s.a, s.b]));
    const topCuts = seg.filter((s) => s.head >= H - 1e-6).map((s) => toDom([s.a, s.b]));
    const pieces = intervalSubtract(domLen, allCuts).map(fromDom);
    const solePieces = intervalSubtract(domLen, soleCuts).map(fromDom);
    const topPieces = intervalSubtract(domLen, topCuts).map(fromDom);

    const sidePair = (a, b, z0, z1, role) => {
      if (b - a < 1e-6 || z1 - z0 < 1e-6) return;
      faces.push(face([P(hi, a, z0), P(hi, b, z0), P(hi, b, z1), P(hi, a, z1)], wall.id, wall.tag, mat, role, [nv[0], nv[1], 0]));
      faces.push(face([P(lo, b, z0), P(lo, a, z0), P(lo, a, z1), P(lo, b, z1)], wall.id, wall.tag, mat, role, [-nv[0], -nv[1], 0]));
    };

    // full-height panels between openings
    for (const [a, b] of pieces) sidePair(a, b, 0, H, 'wall-face');

    // top of the wall, split where an opening reaches the top
    for (const [a, b] of topPieces) {
      faces.push(face([P(lo, a, H), P(hi, a, H), P(hi, b, H), P(lo, b, H)], wall.id, wall.tag, mat, 'wall-top', [0, 0, 1]));
    }
    // sole of the wall, split where an opening reaches the floor
    for (const [a, b] of solePieces) {
      faces.push(face([P(lo, b, 0), P(hi, b, 0), P(hi, a, 0), P(lo, a, 0)], wall.id, wall.tag, mat, 'wall-bottom', [0, 0, -1]));
    }

    // panels above/below each opening, plus the reveal surfaces
    for (const s of seg) {
      const { a, b, sill, head } = s;
      if (sill > 0) sidePair(a, b, 0, sill, 'wall-under-window');
      if (head < H) sidePair(a, b, head, H, 'wall-over-opening');
      // jambs face INTO the opening: material sits on the far side of each one
      faces.push(face([P(lo, a, sill), P(hi, a, sill), P(hi, a, head), P(lo, a, head)], wall.id, wall.tag, mat, 'reveal-jamb', [u[0], u[1], 0]));
      faces.push(face([P(lo, b, head), P(hi, b, head), P(hi, b, sill), P(lo, b, sill)], wall.id, wall.tag, mat, 'reveal-jamb', [-u[0], -u[1], 0]));
      if (sill > 0) faces.push(face([P(lo, a, sill), P(lo, b, sill), P(hi, b, sill), P(hi, a, sill)], wall.id, wall.tag, mat, 'reveal-sill', [0, 0, 1]));
      if (head < H) faces.push(face([P(lo, b, head), P(lo, a, head), P(hi, a, head), P(hi, b, head)], wall.id, wall.tag, mat, 'reveal-head', [0, 0, -1]));
    }

    // end caps at the two free ends of the whole wall
    if (i === 0) faces.push(face([P(lo, 0, H), P(hi, 0, H), P(hi, 0, 0), P(lo, 0, 0)], wall.id, wall.tag, mat, 'wall-end', [-u[0], -u[1], 0]));
    if (i === n - 2) faces.push(face([P(lo, segLen, H), P(hi, segLen, H), P(hi, segLen, 0), P(lo, segLen, 0)], wall.id, wall.tag, mat, 'wall-end', [u[0], u[1], 0]));
  }

  if (opts.withHostedComponents !== false) {
    for (const p of placed) {
      if (p.clipped) continue; // a door hanging off the wall end: no leaf
      const comp = p.o.component ? model.doc.components[p.o.component] : null;
      if (!comp) continue;
      // place the component in the wall's frame at the opening centre
      for (const f of placeOpeningComponent(model, wall, p.o, comp)) faces.push(f);
    }
  }
  return faces;
}

/**
 * Locate an opening on its host wall in world space.
 * `_model` is accepted positionally so every builder shares the same call shape.
 */
export function openingFrame(_model, wall, opening) {
  const { cum } = wallFrames(wall);
  const target = opening.along;
  let i = 0;
  while (i < cum.length - 2 && target > cum[i + 1]) i++;
  const A = wall.path[i];
  const B = wall.path[i + 1];
  const u = d2.norm(d2.sub(B, A));
  const nv = d2.perp(u);
  const s = target - cum[i];
  const cx = A[0] + u[0] * s;
  const cy = A[1] + u[1] * s;
  const z = (wall.base || 0) + (opening.sill ?? 0);
  return { at: [cx, cy], dir: u, normal: nv, rot: (Math.atan2(u[1], u[0]) * 180) / Math.PI, z, wall };
}

/**
 * Emit one component part list as faces, transforming each vertex with `tf`.
 * Parts arrive as boxes ({faces: quad[]}); this is the single place that
 * unwraps that shape, so a generator change cannot desynchronise the builders.
 */
function componentFaces(parts, tf, entId, tag, fallbackMaterial) {
  const out = [];
  for (const part of parts) {
    const material = part.material || fallbackMaterial;
    for (const quad of part.faces) {
      out.push(face(quad.map(tf), entId, tag, material, `component-${part.role}`));
    }
  }
  return out;
}

function placeOpeningComponent(model, wall, opening, comp) {
  const fr = openingFrame(model, wall, opening);
  const elev = model.levelById(wall.level)?.elevation ?? 0;
  const parts = buildComponent(comp, { w: opening.width, h: opening.height, ...(opening.params || {}) }, model.doc);
  const r = (fr.rot * Math.PI) / 180;
  const cos = Math.cos(r), sin = Math.sin(r);
  const tf = ([x, y, z]) => [
    fr.at[0] + x * cos - y * sin,
    fr.at[1] + x * sin + y * cos,
    elev + fr.z + z,
  ];
  return componentFaces(parts, tf, opening.id, opening.tag, DEFAULT_MATERIAL.instance);
}

// ------------------------------------------------------------------- slabs
function slopeFn(slab) {
  const top = slab.top ?? 0;
  const s = slab.slope;
  if (!s || !s.angle) return () => top;
  const dir = d2.norm(d2.rot([1, 0], s.dir || 0));
  const pivot = s.pivot || [0, 0];
  const t = Math.tan((s.angle * Math.PI) / 180);
  const base = top - t * d2.dot(pivot, dir);
  return (x, y) => base + t * (x * dir[0] + y * dir[1]);
}

function buildSlab(_model, slab) {
  const outer = ensureCCW(slab.outline);
  const holes = (slab.holes || []).map(ensureCW).filter((h) => h.length >= 3);
  const th = slab.thickness;
  const zf = slopeFn(slab);
  const tag = slab.tag;
  const mat = slab.material || DEFAULT_MATERIAL.slab;
  const tris = earCut(outer, holes);
  const faces = [];
  for (const [a, b, c] of tris) {
    const zt = [zf(a[0], a[1]), zf(b[0], b[1]), zf(c[0], c[1])];
    faces.push(face([[a[0], a[1], zt[0]], [b[0], b[1], zt[1]], [c[0], c[1], zt[2]]], slab.id, tag, mat, 'slab-top'));
    faces.push(face([[c[0], c[1], zt[2] - th], [b[0], b[1], zt[1] - th], [a[0], a[1], zt[0] - th]], slab.id, tag, mat, 'slab-bottom'));
  }
  for (const ring of [outer, ...holes]) {
    for (let i = 0; i < ring.length; i++) {
      const p = ring[i], q = ring[(i + 1) % ring.length];
      faces.push(face(
        [[p[0], p[1], zf(p[0], p[1]) - th], [q[0], q[1], zf(q[0], q[1]) - th], [q[0], q[1], zf(q[0], q[1])], [p[0], p[1], zf(p[0], p[1])]],
        slab.id, tag, mat, 'slab-edge',
      ));
    }
  }
  return faces;
}

// ------------------------------------------------------ columns, beams, etc.
function buildColumn(_model, c) {
  const base = c.base || 0;
  const h = c.height;
  const tag = c.tag;
  const mat = c.material || DEFAULT_MATERIAL.column;
  if (c.shape === 'circle') {
    const r = c.w / 2;
    // ponytail: fixed 16-gon. Adaptive by screen size if profiles ever dominate.
    const ring = circleRing(c.at[0], c.at[1], r, 16);
    const faces = [];
    for (let i = 0; i < ring.length; i++) {
      const p = ring[i], q = ring[(i + 1) % ring.length];
      faces.push(face([[p[0], p[1], base], [q[0], q[1], base], [q[0], q[1], base + h], [p[0], p[1], base + h]], c.id, tag, mat, 'column-side'));
    }
    faces.push(face(ring.map(([x, y]) => [x, y, base + h]), c.id, tag, mat, 'column-cap'));
    faces.push(face([...ring].reverse().map(([x, y]) => [x, y, base]), c.id, tag, mat, 'column-base'));
    return faces;
  }
  return boxFaces([c.at[0], c.at[1], base + h / 2], [c.w, c.d, h])
    .map((pts) => face(pts, c.id, tag, mat, 'column'));
}

function buildBeam(_model, b) {
  const tag = b.tag;
  const mat = b.material || DEFAULT_MATERIAL.beam;
  const A = [b.from[0], b.from[1]];
  const B = [b.to[0], b.to[1]];
  const L = d2.dist(A, B);
  if (L < 1e-6) return [];
  const u = d2.norm(d2.sub(B, A));
  const nv = d2.perp(u);
  const z = b.z;
  const hw = b.w / 2, hd = b.d / 2;
  const z0 = z - hd, z1 = z + hd;
  const P = (l, s, zz) => [A[0] + u[0] * s + nv[0] * l, A[1] + u[1] * s + nv[1] * l, zz];
  const faces = [];
  const ring = (s, zz) => [P(-hw, s, zz), P(hw, s, zz)];
  const aBot = ring(0, z0), aTop = ring(0, z1), bBot = ring(L, z0), bTop = ring(L, z1);
  faces.push(face([aBot[0], aBot[1], bBot[1], bBot[0]], b.id, tag, mat, 'beam-bottom'));
  faces.push(face([aTop[0], bTop[0], bTop[1], aTop[1]], b.id, tag, mat, 'beam-top'));
  faces.push(face([aBot[1], aTop[1], bTop[1], bBot[1]], b.id, tag, mat, 'beam-side'));
  faces.push(face([aBot[0], bBot[0], bTop[0], aTop[0]], b.id, tag, mat, 'beam-side'));
  faces.push(face([aBot[0], aTop[0], aTop[1], aBot[1]], b.id, tag, mat, 'beam-end'));
  faces.push(face([bBot[0], bBot[1], bTop[1], bTop[0]], b.id, tag, mat, 'beam-end'));
  return faces;
}

function buildStair(_model, s) {
  const tag = s.tag;
  const mat = s.material || DEFAULT_MATERIAL.stair;
  const dir = d2.norm(d2.rot([1, 0], s.dir || 0));
  const nv = d2.perp(dir);
  const base = s.base || 0;
  const faces = [];
  for (let i = 0; i < s.count; i++) {
    const sMid = s.tread * (i + 0.5);
    const cx = s.at[0] + dir[0] * sMid;
    const cy = s.at[1] + dir[1] * sMid;
    const cz = base + s.rise * (i + 1) - s.rise / 2;
    // axis-aligned box in the stair's own frame
    const half = { w: s.tread / 2, d: s.width / 2 };
    const corners = [[-half.w, -half.d], [half.w, -half.d], [half.w, half.d], [-half.w, half.d]]
      .map(([a, b2]) => [cx + dir[0] * a + nv[0] * b2, cy + dir[1] * a + nv[1] * b2]);
    const z0 = cz - s.rise / 2, z1 = cz + s.rise / 2;
    // simple prism: bottom, top, 4 sides
    faces.push(face([[corners[0][0], corners[0][1], z0], [corners[3][0], corners[3][1], z0], [corners[2][0], corners[2][1], z0], [corners[1][0], corners[1][1], z0]], s.id, tag, mat, 'stair-riser'));
    faces.push(face([[corners[0][0], corners[0][1], z1], [corners[1][0], corners[1][1], z1], [corners[2][0], corners[2][1], z1], [corners[3][0], corners[3][1], z1]], s.id, tag, mat, 'stair-tread'));
    faces.push(face([[corners[0][0], corners[0][1], z0], [corners[1][0], corners[1][1], z0], [corners[1][0], corners[1][1], z1], [corners[0][0], corners[0][1], z1]], s.id, tag, mat, 'stair-side'));
    faces.push(face([[corners[2][0], corners[2][1], z0], [corners[3][0], corners[3][1], z0], [corners[3][0], corners[3][1], z1], [corners[2][0], corners[2][1], z1]], s.id, tag, mat, 'stair-side'));
    faces.push(face([[corners[1][0], corners[1][1], z0], [corners[2][0], corners[2][1], z0], [corners[2][0], corners[2][1], z1], [corners[1][0], corners[1][1], z1]], s.id, tag, mat, 'stair-end'));
    faces.push(face([[corners[3][0], corners[3][1], z0], [corners[0][0], corners[0][1], z0], [corners[0][0], corners[0][1], z1], [corners[3][0], corners[3][1], z1]], s.id, tag, mat, 'stair-end'));
  }
  return faces;
}

function buildInstance(model, inst) {
  const comp = model.doc.components[inst.component];
  if (!comp) return [];
  const elev = model.levelById(inst.level)?.elevation ?? 0;
  const pos = inst.pos || [0, 0, 0];
  const r = ((inst.rot || 0) * Math.PI) / 180;
  const cos = Math.cos(r), sin = Math.sin(r);
  const parts = buildComponent(comp, inst.params || {}, model.doc);
  const tf = ([x, y, z]) => [
    pos[0] + x * cos - y * sin,
    pos[1] + x * sin + y * cos,
    elev + (pos[2] || 0) + z,
  ];
  return componentFaces(parts, tf, inst.id, inst.tag, inst.material || DEFAULT_MATERIAL.instance);
}

function buildMesh(_model, m) {
  const mat = m.material || DEFAULT_MATERIAL.mesh;
  const faces = [];
  for (const f of m.faces) {
    const pts = f.map((i) => m.vertices[i]);
    if (pts.length >= 3) faces.push(face(pts, m.id, m.tag, mat, 'mesh'));
  }
  return faces;
}

// ------------------------------------------------------------- orientation
/**
 * Meshes arrive with whatever winding their source had, so they are the only
 * kind that needs orienting. Everything else states its normals explicitly.
 */
function orientOutward(faces) {
  if (faces.length === 0) return faces;
  let cx = 0, cy = 0, cz = 0, total = 0;
  for (const f of faces) {
    for (const p of f.pts) { cx += p[0] * f.area; cy += p[1] * f.area; cz += p[2] * f.area; }
    total += f.area * f.pts.length;
  }
  if (total <= 0) return faces;
  cx /= total; cy /= total; cz /= total;
  for (const f of faces) {
    const n = newellNormal(f.pts);
    let fx = 0, fy = 0, fz = 0;
    for (const p of f.pts) { fx += p[0]; fy += p[1]; fz += p[2]; }
    fx /= f.pts.length; fy /= f.pts.length; fz /= f.pts.length;
    const d = n[0] * (fx - cx) + n[1] * (fy - cy) + n[2] * (fz - cz);
    if (d < 0) { f.pts = [...f.pts].reverse(); f.area = polyArea3(f.pts); }
    f.normal = newellNormal(f.pts);
  }
  return faces;
}

// ------------------------------------------------------------------- entry
const BUILDERS = {
  wall: buildWall, slab: buildSlab, column: buildColumn, beam: buildBeam,
  stair: buildStair, instance: buildInstance, mesh: buildMesh,
};

/**
 * Build one entity's faces.
 * @param {import('./model.js').Model} model
 * @returns {object[]} faces (world mm, outward oriented)
 */
export function buildEntity(model, entity, opts = {}) {
  if (entity.kind === 'group') {
    const out = [];
    for (const child of entity.children || []) {
      const e = model.get(child);
      if (e) out.push(...buildEntity(model, e, opts));
    }
    return out;
  }
  if (entity.kind === 'opening') return []; // built by its host wall
  if (entity.kind === 'space') return []; // a volume, not a solid
  const fn = BUILDERS[entity.kind];
  if (!fn) return [];
  const faces = fn(model, entity, opts);
  return entity.kind === 'mesh' ? orientOutward(faces) : faces;
}

/**
 * Build the whole model (or a filtered view of it).
 * @param {object} [opts]
 * @param {string[]} [opts.levels] only these storeys
 * @param {string[]} [opts.kinds]
 * @param {string[]} [opts.ids]
 * @param {boolean} [opts.respectTagVisibility] skip hidden tags (default true)
 */
export function buildModel(model, opts = {}) {
  const { levels, kinds, ids, respectTagVisibility = true } = opts;
  const hiddenTags = new Set((model.doc.tags || []).filter((t) => t.visible === false).map((t) => t.id));
  const idSet = ids ? new Set(ids) : null;
  const kindSet = kinds ? new Set(kinds) : null;
  const levelSet = levels ? new Set(levels) : null;
  const faces = [];
  let skipped = 0;

  for (const e of model.doc.entities) {
    if (e.kind === 'opening') continue;
    if (kindSet && !kindSet.has(e.kind)) continue;
    if (levelSet && !levelSet.has(e.level)) continue;
    if (idSet && !idSet.has(e.id)) {
      // keep hosted components of a selected wall? no: selection is exact.
      skipped++; continue;
    }
    if (respectTagVisibility && hiddenTags.has(e.tag)) continue;
    faces.push(...buildEntity(model, e, opts));
  }
  return { faces, skipped };
}
