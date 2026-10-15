// 2D drawings: plan, elevation, section — as a small vector IR plus an SVG writer.
//
// THIS IS THE GPU-FREE MODE. An agent asking "what does the plan look like" gets
// exact CAD linework, not a screenshot. No GL context, no framebuffer, no
// rasteriser, works headless on a laptop with the integrated GPU switched off.
// The same IR feeds the DXF writer (src/formats/dxf.js), so drawing a plan and
// exporting it to AutoCAD are the same code path.
//
// IR shape (all coordinates level-local mm, Z-up project):
//   polys : [{ ring, holes, layer, fill, role }]
//   lines : [{ a, b, layer, role, style }]        style: solid|dashed|thin|cut
//   curves: [{ pts, layer, role, style }]         polylines (arcs, circles)
//   texts : [{ at, text, layer, height, align, rot, bold }]
//   dims  : [{ from, to, value_mm, text, axis }]  machine-readable, for agents
//   extents: [[minx,miny],[maxx,maxy]]

import { area2, arcPoints, circleRing, d2 } from './geom.js';
import { buildModel, openingFrame, openingPlacement } from './build.js';
import { wallLength } from './schema.js';
import { sqm } from './units.js';

const PS = { A4: [297, 210], A3: [420, 297], A2: [594, 420], A1: [841, 594], A0: [1189, 841] };

function emptyDrawing(kind) {
  return { kind, polys: [], lines: [], curves: [], texts: [], dims: [], layers: {}, extents: [[Infinity, Infinity], [-Infinity, -Infinity]] };
}

function trackExtents(dr, p) {
  const e = dr.extents;
  if (p[0] < e[0][0]) e[0][0] = p[0];
  if (p[1] < e[0][1]) e[0][1] = p[1];
  if (p[0] > e[1][0]) e[1][0] = p[0];
  if (p[1] > e[1][1]) e[1][1] = p[1];
}
function trackRing(dr, ring) { for (const p of ring) trackExtents(dr, p); }

function drawPoly(dr, model, ring, layer, fill, role, holes = []) {
  dr.polys.push({ ring, holes, layer, fill, role });
  dr.layers[layer] = layerColor(model, layer);
  trackRing(dr, ring);
  for (const h of holes) trackRing(dr, h);
}
function drawLine(dr, model, a, b, layer, role, style = 'solid') {
  if (d2.dist(a, b) < 1) return;
  dr.lines.push({ a, b, layer, role, style });
  dr.layers[layer] = layerColor(model, layer);
  trackExtents(dr, a); trackExtents(dr, b);
}
function drawCurve(dr, model, pts, layer, role, style = 'thin') {
  dr.curves.push({ pts, layer, role, style });
  dr.layers[layer] = layerColor(model, layer);
  trackRing(dr, pts);
}
function drawText(dr, model, at, text, layer, height, opts = {}) {
  dr.texts.push({ at, text, layer, height, align: opts.align || 'center', rot: opts.rot || 0, bold: !!opts.bold });
  dr.layers[layer] = layerColor(model, layer);
  trackExtents(dr, at);
}
function layerColor(model, layer) {
  const t = (model.doc.tags || []).find((x) => x.id === layer);
  return t?.color || '#808080';
}
function visibleTag(model, tag, allow) {
  const t = (model.doc.tags || []).find((x) => x.id === tag);
  if (t && t.visible === false) return false;
  if (allow && !allow.includes(tag)) return false;
  return true;
}

// ------------------------------------------------------------------- PLAN
/**
 * Floor plan at `cutHeight` above the level datum.
 * @param {import('./model.js').Model} model
 * @param {object} opts
 * @param {string} [opts.level] storey id (default: the first level)
 * @param {number} [opts.cutHeight=1200] section height for walls
 * @param {string[]} [opts.tags] restrict to these tags
 * @param {boolean} [opts.dims=true] emit overall + room dimension chains
 * @param {boolean} [opts.rooms=true]
 * @param {boolean} [opts.furniture=true]
 */
export function plan(model, opts = {}) {
  const levelId = opts.level || model.doc.levels[0].id;
  const cut = opts.cutHeight ?? 1200;
  const tags = opts.tags ?? null;
  const dr = emptyDrawing('plan');
  dr.level = levelId;
  dr.cutHeight = cut;

  const onLevel = model.doc.entities.filter((e) => e.level === levelId);

  // ---- walls: poche footprints, jamb lines, opening graphics
  for (const wall of onLevel.filter((e) => e.kind === 'wall')) {
    if (!visibleTag(model, wall.tag, tags)) continue;
    const openings = model.openingsOf(wall.id).filter((o) => visibleTag(model, o.tag, null));
    const segs = wallSegments(wall);
    const placed = [];
    for (const o of openings) {
      const pl = openingPlacement(wall, o);
      if (pl) placed.push({ o, ...pl });
    }
    for (const [si, s] of segs.entries()) {
      const cuts = [];
      for (const p of placed) {
        if (p.i !== si) continue;
        if (p.sill <= cut && cut <= p.head) cuts.push([p.a, p.b]);
        // an opening entirely above the cut plane is drawn dashed, not cut open
        else if (p.sill > cut) drawLine(dr, model, s.at(p.a), s.at(p.b), wall.tag, 'opening-above', 'dashed');
      }
      // poche rectangles between openings
      for (const [a, b] of subtract(s.len, cuts)) {
        drawPoly(dr, model, rect(s, a, b, s.lo, s.hi), wall.tag, true, 'wall-poche');
      }
    }
    // opening graphics + identifiers
    for (const p of placed) {
      const o = p.o;
      if (p.clipped) continue; // drawn only where the opening really sits in the wall
      const sill = p.sill;
      const head = p.head;
      if (!(sill <= cut && cut <= head)) continue;
      const fr = openingFrame(model, wall, o);
      const dir = fr.dir;
      const half = o.width / 2;
      const thick = wall.thickness;
      const a = [fr.at[0] - dir[0] * half, fr.at[1] - dir[1] * half];
      const b = [fr.at[0] + dir[0] * half, fr.at[1] + dir[1] * half];
      drawLine(dr, model, a, b, o.tag, 'opening-jamb', 'thin');
      if (o.type === 'window' || (o.component || '').includes('window') || sill > 0) {
        // three parallel glazing lines across the wall
        for (const f of [-thick / 3, 0, thick / 3]) {
          const off = [fr.normal[0] * f, fr.normal[1] * f];
          drawLine(dr, model, [a[0] + off[0], a[1] + off[1]], [b[0] + off[0], b[1] + off[1]], o.tag, 'glazing', 'thin');
        }
      } else if (o.type !== 'pass') {
        // door leaf + swing arc, drawn the way a plan is drawn: leaf shown
        // perpendicular to the wall, arc from the opposite jamb to the leaf tip.
        const ang = (Math.atan2(dir[1], dir[0]) * 180) / Math.PI;
        const swingRight = (o.swing || o.params?.swing) === 'right';
        const hinge = swingRight ? b : a;
        const leafTo = [hinge[0] + fr.normal[0] * o.width, hinge[1] + fr.normal[1] * o.width];
        drawLine(dr, model, hinge, leafTo, o.tag, 'door-leaf', 'solid');
        drawCurve(dr, model,
          arcPoints(hinge[0], hinge[1], o.width, ang + (swingRight ? 180 : 0), ang + 90, 12),
          o.tag, 'door-swing', 'thin');
      }
      const labelAt = [fr.at[0] + fr.normal[0] * (thick / 2 + 220), fr.at[1] + fr.normal[1] * (thick / 2 + 220)];
      drawText(dr, model, labelAt, o.id, 'A-ANNO', 180, { align: 'center' });
      dr.dims.push({ from: a, to: b, value_mm: o.width, text: `${o.width}`, axis: 'opening' });
    }
  }

  // ---- slabs, columns, beams, stairs, furniture, rooms
  for (const e of onLevel) {
    if (!visibleTag(model, e.tag, tags)) continue;
    switch (e.kind) {
      case 'slab': {
        const above = (e.top ?? 0) - (e.thickness ?? 0) > 0;
        drawPoly(dr, model, e.outline, e.tag, false, above ? 'slab-above' : 'slab-outline', e.holes || []);
        break;
      }
      case 'column': {
        const ring = e.shape === 'circle' ? circleRing(e.at[0], e.at[1], e.w / 2, 16) : rectAt(e.at, e.w, e.d);
        drawPoly(dr, model, ring, e.tag, true, 'column');
        break;
      }
      case 'beam': {
        const A = e.from, B = e.to;
        const u = d2.norm(d2.sub(B, A));
        const n = d2.perp(u);
        const h = e.w / 2;
        drawPoly(dr, model, [
          [A[0] + n[0] * h, A[1] + n[1] * h], [B[0] + n[0] * h, B[1] + n[1] * h],
          [B[0] - n[0] * h, B[1] - n[1] * h], [A[0] - n[0] * h, A[1] - n[1] * h],
        ], e.tag, false, 'beam-above');
        break;
      }
      case 'stair': {
        const dir = d2.norm(d2.rot([1, 0], e.dir || 0));
        const n = d2.perp(dir);
        const L = e.tread * e.count;
        const corners = [[0, -e.width / 2], [L, -e.width / 2], [L, e.width / 2], [0, e.width / 2]]
          .map(([s, l]) => [e.at[0] + dir[0] * s + n[0] * l, e.at[1] + dir[1] * s + n[1] * l]);
        drawPoly(dr, model, corners, e.tag, false, 'stair-outline');
        for (let i = 1; i < e.count; i++) {
          const s = e.tread * i;
          drawLine(dr, model,
            [e.at[0] + dir[0] * s + n[0] * (e.width / 2), e.at[1] + dir[1] * s + n[1] * (e.width / 2)],
            [e.at[0] + dir[0] * s - n[0] * (e.width / 2), e.at[1] + dir[1] * s - n[1] * (e.width / 2)],
            e.tag, 'stair-tread', 'thin');
        }
        const midS = L / 2;
        drawLine(dr, model,
          [e.at[0] + dir[0] * (midS - 300) , e.at[1] + dir[1] * (midS - 300)],
          [e.at[0] + dir[0] * (midS + 300), e.at[1] + dir[1] * (midS + 300)], 'A-ANNO', 'stair-direction', 'solid');
        drawText(dr, model, [e.at[0] + dir[0] * (midS + 500), e.at[1] + dir[1] * (midS + 500)], `UP ${e.count}R @ ${e.rise}`, 'A-ANNO', 150);
        break;
      }
      case 'instance': {
        if (opts.furniture === false) break;
        const comp = model.doc.components[e.component];
        if (!comp) break;
        const w = (e.params?.w ?? comp.params?.w ?? comp.params?.len ?? 600);
        const d = (e.params?.d ?? comp.params?.d ?? comp.params?.depth ?? 600);
        const r = ((e.rot || 0) * Math.PI) / 180;
        const cos = Math.cos(r), sin = Math.sin(r);
        const local = [[-w / 2, -d / 2], [w / 2, -d / 2], [w / 2, d / 2], [-w / 2, d / 2]];
        const ring = local.map(([x, y]) => [e.pos[0] + x * cos - y * sin, e.pos[1] + x * sin + y * cos]);
        drawPoly(dr, model, ring, e.tag, false, 'furniture');
        if (opts.furnitureLabels) drawText(dr, model, [e.pos[0], e.pos[1]], comp.name, 'A-ANNO', 130);
        break;
      }
      case 'space': {
        if (opts.rooms === false) break;
        const a = Math.abs(area2(e.outline)) - (e.holes || []).reduce((s, h) => s + Math.abs(area2(h)), 0);
        drawPoly(dr, model, e.outline, e.tag, false, 'room', e.holes || []);
        const c = ringCentroidOuter(e.outline);
        if (c) {
          drawText(dr, model, c, (e.name || e.number || e.id), 'A-ANNO', 200, { bold: true });
          drawText(dr, model, [c[0], c[1] - 260], `${sqm(a).toFixed(1)} m2`, 'A-ANNO', 160);
          dr.dims.push({ from: c, to: c, value_mm: a, text: `${sqm(a).toFixed(2)} m2`, axis: 'area', space: e.id, name: e.name });
        }
        break;
      }
      case 'mesh': {
        const bb = meshFootprint(e);
        if (bb) drawPoly(dr, model, bb, e.tag, false, 'mesh-outline');
        break;
      }
      default: break;
    }
  }

  if (opts.dims !== false) addOverallDims(dr, model);
  return finalise(dr);
}

function rect(s, a, b, lo, hi) {
  return [s.at(a, lo), s.at(b, lo), s.at(b, hi), s.at(a, hi)];
}
function rectAt(at, w, d) {
  return [[at[0] - w / 2, at[1] - d / 2], [at[0] + w / 2, at[1] - d / 2], [at[0] + w / 2, at[1] + d / 2], [at[0] - w / 2, at[1] + d / 2]];
}
function subtract(len, cuts) {
  const cs = cuts.slice().sort((x, y) => x[0] - y[0]);
  const out = [];
  let c = 0;
  for (const [a, b] of cs) {
    if (a > c + 1) out.push([c, a]);
    c = Math.max(c, b);
  }
  if (c < len - 1) out.push([c, len]);
  return out;
}
function meshFootprint(m) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const v of m.vertices || []) {
    x0 = Math.min(x0, v[0]); y0 = Math.min(y0, v[1]);
    x1 = Math.max(x1, v[0]); y1 = Math.max(y1, v[1]);
  }
  if (x0 === Infinity) return null;
  return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
}

/** Segment frames of a wall footprint, matching build.js geometry. */
export function wallSegments(wall) {
  const [lo, hi] = wall.justify === 'left' ? [0, wall.thickness]
    : wall.justify === 'right' ? [-wall.thickness, 0] : [-wall.thickness / 2, wall.thickness / 2];
  const out = [];
  let cum = 0;
  const n = wall.path.length;
  for (let i = 0; i < n - 1; i++) {
    const A = wall.path[i], B = wall.path[i + 1];
    const len = d2.dist(A, B);
    if (len < 1e-6) continue;
    const u = d2.norm(d2.sub(B, A));
    const nv = d2.perp(u);
    const extA = i > 0 ? wall.thickness / 2 : 0;
    const extB = i < n - 2 ? wall.thickness / 2 : 0;
    out.push({
      cum, len, lo, hi, thickness: wall.thickness,
      at: (s, l = 0) => [A[0] + u[0] * s + nv[0] * l, A[1] + u[1] * s + nv[1] * l],
      atExt: (s, l = 0) => [A[0] + u[0] * s + nv[0] * l, A[1] + u[1] * s + nv[1] * l],
      extA, extB, dir: u, normal: nv,
    });
    cum += len;
  }
  return out;
}

function ringCentroidOuter(ring) {
  if (!ring?.length) return null;
  let a = 0, cx = 0, cy = 0;
  for (let i = 0, n = ring.length; i < n; i++) {
    const p = ring[i], q = ring[(i + 1) % n];
    const f = p[0] * q[1] - q[0] * p[1];
    a += f;
    cx += (p[0] + q[0]) * f;
    cy += (p[1] + q[1]) * f;
  }
  if (Math.abs(a) < 1e-9) return null;
  return [cx / (3 * a), cy / (3 * a)];
}

function addOverallDims(dr, model) {
  const bb = dr.extents;
  if (!Number.isFinite(bb[0][0])) return;
  const w = bb[1][0] - bb[0][0];
  const h = bb[1][1] - bb[0][1];
  const off = 900;
  const y = bb[0][1] - off;
  const x = bb[1][0] + off;
  drawLine(dr, model, [bb[0][0], y], [bb[1][0], y], 'A-ANNO', 'dim', 'thin');
  drawLine(dr, model, [bb[0][0], y - 120], [bb[0][0], y + 120], 'A-ANNO', 'dim-tick', 'thin');
  drawLine(dr, model, [bb[1][0], y - 120], [bb[1][0], y + 120], 'A-ANNO', 'dim-tick', 'thin');
  drawText(dr, model, [(bb[0][0] + bb[1][0]) / 2, y + 220], `${Math.round(w)}`, 'A-ANNO', 250);
  dr.dims.push({ from: [bb[0][0], y], to: [bb[1][0], y], value_mm: Math.round(w), text: `${Math.round(w)}`, axis: 'x' });

  drawLine(dr, model, [x, bb[0][1]], [x, bb[1][1]], 'A-ANNO', 'dim', 'thin');
  drawLine(dr, model, [x - 120, bb[0][1]], [x + 120, bb[0][1]], 'A-ANNO', 'dim-tick', 'thin');
  drawLine(dr, model, [x - 120, bb[1][1]], [x + 120, bb[1][1]], 'A-ANNO', 'dim-tick', 'thin');
  drawText(dr, model, [x + 220, (bb[0][1] + bb[1][1]) / 2], `${Math.round(h)}`, 'A-ANNO', 250, { rot: 90 });
  dr.dims.push({ from: [x, bb[0][1]], to: [x, bb[1][1]], value_mm: Math.round(h), text: `${Math.round(h)}`, axis: 'y' });
}

// -------------------------------------------------------------- ELEVATION
const ELEV_DIRS = {
  north: { right: [1, 0], depth: [0, 1] },
  south: { right: [-1, 0], depth: [0, -1] },
  east: { right: [0, -1], depth: [1, 0] },
  west: { right: [0, 1], depth: [-1, 0] },
};

/**
 * Elevation looking `dir`. Faces are painter-sorted by depth and filled with
 * their material colour, so hidden surfaces disappear for free — no depth
 * buffer, no GPU, and the result is a real drawing rather than a screenshot.
 */
export function elevation(model, opts = {}) {
  const dirName = opts.dir || 'south';
  const basis = ELEV_DIRS[dirName] || ELEV_DIRS.south;
  const dr = emptyDrawing('elevation');
  dr.dir = dirName;
  const { faces } = buildModel(model, { levels: opts.level ? [opts.level] : undefined, respectTagVisibility: true });

  const project = (p) => [p[0] * basis.right[0] + p[1] * basis.right[1], p[2]];
  const depthOf = (p) => p[0] * basis.depth[0] + p[1] * basis.depth[1];

  const items = [];
  for (const f of faces) {
    const pts2 = f.pts.map(project);
    let depth = 0;
    for (const p of f.pts) depth += depthOf(p);
    depth /= f.pts.length;
    items.push({ f, pts2, depth });
  }
  items.sort((a, b) => b.depth - a.depth); // farthest first

  const matColor = (id) => model.doc.materials[id]?.color || '#cccccc';
  for (const it of items) {
    const flat = shade(matColor(it.f.material), it.f.normal, basis);
    dr.polys.push({ ring: it.pts2, holes: [], layer: it.f.tag, fill: flat, role: 'elevation-face', depth: it.depth });
    dr.layers[it.f.tag] = layerColor(model, it.f.tag);
    trackRing(dr, it.pts2);
  }
  // ground line
  if (Number.isFinite(dr.extents[0][0])) {
    const y0 = 0;
    drawLine(dr, model, [dr.extents[0][0] - 500, y0], [dr.extents[1][0] + 500, y0], 'A-ANNO', 'ground', 'cut');
  }
  for (const l of model.doc.levels) {
    const z = l.elevation;
    if (z === 0) continue;
    drawLine(dr, model, [dr.extents[0][0] - 300, z], [dr.extents[0][0] - 100, z], 'A-ANNO', 'level-datum', 'thin');
    drawText(dr, model, [dr.extents[0][0] - 900, z], `${l.name} +${z}`, 'A-ANNO', 200);
  }
  return finalise(dr);
}

/** Cheap readability shading: light from the viewing side, upper left. */
function shade(hex, normal, basis) {
  const n = normal || [0, 0, 1];
  const facing = n[0] * -basis.depth[0] + n[1] * -basis.depth[1];
  const k = 0.72 + 0.28 * Math.min(1, Math.abs(facing));
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) return hex;
  const v = parseInt(m[1], 16);
  const clamp = (x) => Math.max(0, Math.min(255, Math.round(x)));
  return `#${[(v >> 16) & 255, (v >> 8) & 255, v & 255].map((c) => clamp(c * k).toString(16).padStart(2, '0')).join('')}`;
}

// ---------------------------------------------------------------- SECTION
/**
 * Vertical section on plane x = offset (axis 'x') or y = offset (axis 'y').
 * Cut faces are drawn heavy; geometry behind the plane is drawn thin.
 * ponytail: no poche fill for the cut solids — real section poche needs closed
 * loop extraction. Add when sections ship to clients.
 */
export function section(model, opts = {}) {
  const axis = opts.axis || 'x';
  const offset = opts.offset ?? 0;
  const dr = emptyDrawing('section');
  dr.axis = axis; dr.offset = offset;
  const { faces } = buildModel(model, { levels: opts.level ? [opts.level] : undefined });
  const to2 = (p) => (axis === 'x' ? [p[1], p[2]] : [p[0], p[2]]);
  const coord = (p) => (axis === 'x' ? p[0] : p[1]);
  const lookDir = opts.flip ? -1 : 1;

  for (const f of faces) {
    const segs = slicePoly(f.pts, axis, offset);
    for (const [a, b] of segs) drawLine(dr, model, to2(a), to2(b), f.tag, 'section-cut', 'cut');
    const behind = f.pts.every((p) => (coord(p) - offset) * lookDir >= -0.5);
    if (behind) {
      const pts = f.pts.map(to2);
      for (let i = 0; i < pts.length; i++) drawLine(dr, model, pts[i], pts[(i + 1) % pts.length], f.tag, 'section-projection', 'thin');
    }
  }
  return finalise(dr);
}

function slicePoly(pts, axis, offset) {
  const out = [];
  const get = (p) => (axis === 'x' ? p[0] : p[1]) - offset;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i], q = pts[(i + 1) % pts.length];
    const dp = get(p), dq = get(q);
    if (dp === 0 && dq === 0) continue;
    if ((dp <= 0 && dq > 0) || (dp > 0 && dq <= 0)) {
      const t = dp / (dp - dq);
      out.push([p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t, p[2] + (q[2] - p[2]) * t]);
    }
  }
  return out.length === 2 ? [[out[0], out[1]]] : [];
}

function finalise(dr) {
  for (const k of ['polys', 'lines', 'curves', 'texts']) {
    dr[k] = dr[k].filter((x) => {
      const pts = x.ring || x.pts || [x.a, x.b].filter(Boolean) || [x.at];
      return pts.every((p) => Number.isFinite(p[0]) && Number.isFinite(p[1]));
    });
  }
  dr.dims = dr.dims.filter((d) => Number.isFinite(d.value_mm));
  if (!Number.isFinite(dr.extents[0][0])) dr.extents = [[0, 0], [1000, 1000]];
  return dr;
}

// ------------------------------------------------------------------- SVG
const STROKE = { cut: 0.6, solid: 0.35, thin: 0.18, dashed: 0.18 };
const FILL_LIGHT = { 'wall-poche': 0.55, 'room': 0.05, 'column': 0.7, 'furniture': 0.06, 'slab-outline': 0.03 };

/**
 * Render a drawing IR to SVG paper space.
 * @param {object} drawing
 * @param {object} opts { paper:'A3', scale:1/50, title, subtitle, project, date, north:true, titleBlock:true, margin:20 }
 */
export function drawingToSVG(drawing, opts = {}) {
  const paper = PS[opts.paper || 'A3'] || PS.A3;
  const [pw, ph] = paper;
  const scale = opts.scale ?? 1 / 50;
  const tb = opts.titleBlock === false ? 0 : 40;
  const margin = opts.margin ?? 15;
  const availW = pw - margin * 2;
  const availH = ph - margin * 2 - tb;

  const bb = drawing.extents;
  const wWorld = Math.max(1, bb[1][0] - bb[0][0]);
  const hWorld = Math.max(1, bb[1][1] - bb[0][1]);
  // fit: never exceed the sheet, but respect the requested scale when it fits
  const fit = Math.min(availW / wWorld, availH / hWorld);
  const s = opts.scale ? Math.min(scale, fit) : fit;
  const drawW = wWorld * s;
  const drawH = hWorld * s;
  const ox = margin + (availW - drawW) / 2;
  const oy = margin + tb + (availH - drawH) / 2;

  const T = (p) => [ox + (p[0] - bb[0][0]) * s, oy + drawH - (p[1] - bb[0][1]) * s];
  const fm = (v) => Number(v.toFixed(3));
  const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const out = [];
  out.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${pw}mm" height="${ph}mm" viewBox="0 0 ${pw} ${ph}">`);
  out.push('<style>text{font-family:Helvetica,Arial,sans-serif}line,polyline,polygon,path{vector-effect:non-scaling-stroke}</style>');
  out.push(`<rect x="0" y="0" width="${pw}" height="${ph}" fill="#ffffff"/>`);

  const byLayer = new Map();
  for (const p of drawing.polys) (byLayer.get(p.layer) || byLayer.set(p.layer, { polys: [], lines: [], curves: [], texts: [] }).get(p.layer)).polys.push(p);
  for (const l of drawing.lines) (byLayer.get(l.layer) || byLayer.set(l.layer, { polys: [], lines: [], curves: [], texts: [] }).get(l.layer)).lines.push(l);
  for (const c of drawing.curves) (byLayer.get(c.layer) || byLayer.set(c.layer, { polys: [], lines: [], curves: [], texts: [] }).get(c.layer)).curves.push(c);
  for (const t of drawing.texts) (byLayer.get(t.layer) || byLayer.set(t.layer, { polys: [], lines: [], curves: [], texts: [] }).get(t.layer)).texts.push(t);

  const color = (l) => drawing.layers[l] || '#808080';
  for (const [layer, group] of byLayer) {
    out.push(`<g id="${esc(layer)}" data-layer="${esc(layer)}">`);
    const c = color(layer);
    for (const p of group.polys.sort((a, b) => (b.depth ?? 0) - (a.depth ?? 0))) {
      const pts = p.ring.map((q) => T(q).map(fm).join(',')).join(' ');
      const fill = p.role === 'elevation-face' ? p.fill : (p.fill ? c : 'none');
      const op = p.role === 'elevation-face' ? '' : ` opacity="${FILL_LIGHT[p.role] ?? 0.1}"`;
      out.push(`<polygon points="${pts}" fill="${fill}"${op} stroke="none"/>`);
      if (p.holes?.length) {
        for (const h of p.holes) out.push(`<polygon points="${h.map((q) => T(q).map(fm).join(',')).join(' ')}" fill="#ffffff" stroke="none"/>`);
      }
    }
    for (const p of group.polys) {
      const pts = p.ring.map((q) => T(q).map(fm).join(',')).join(' ');
      const stroke = p.role === 'elevation-face' ? c : c;
      out.push(`<polygon points="${pts}" fill="none" stroke="${stroke}" stroke-width="${STROKE.thin}"/>`);
    }
    for (const l of group.lines) {
      const a = T(l.a).map(fm), b = T(l.b).map(fm);
      const sw = STROKE[l.style] ?? STROKE.solid;
      const dash = l.style === 'dashed' ? ' stroke-dasharray="3 1.5"' : '';
      out.push(`<line x1="${a[0]}" y1="${a[1]}" x2="${b[0]}" y2="${b[1]}" stroke="${c}" stroke-width="${sw}"${dash}/>`);
    }
    for (const cv of group.curves) {
      const pts = cv.pts.map((q) => T(q).map(fm).join(',')).join(' ');
      const sw = STROKE[cv.style] ?? STROKE.thin;
      out.push(`<polyline points="${pts}" fill="none" stroke="${c}" stroke-width="${sw}"/>`);
    }
    for (const t of group.texts) {
      const at = T(t.at).map(fm);
      const size = Math.max(1.4, t.height * s);
      out.push(`<text x="${at[0]}" y="${at[1]}" font-size="${fm(size)}" fill="${c}" text-anchor="${t.align === 'left' ? 'start' : t.align === 'right' ? 'end' : 'middle'}"${t.bold ? ' font-weight="bold"' : ''}${t.rot ? ` transform="rotate(${-t.rot} ${at[0]} ${at[1]})"` : ''}>${esc(t.text)}</text>`);
    }
    out.push('</g>');
  }

  if (opts.north !== false) out.push(northArrow(pw - margin - 10, margin + 14, drawing.kind));
  if (tb) out.push(titleBlock({ pw, ph, margin, tb, title: opts.title || drawingTitle(drawing), project: opts.project || '', scale: s, drawing, subtitle: opts.subtitle, date: opts.date }));
  out.push('</svg>');
  return out.join('\n');
}

function drawingTitle(d) {
  if (d.kind === 'plan') return `Floor plan — ${d.level} @ ${d.cutHeight} mm`;
  if (d.kind === 'elevation') return `Elevation — ${d.dir}`;
  return `Section — ${d.axis} = ${d.offset}`;
}

function northArrow(x, y, kind) {
  if (kind !== 'plan') return '';
  return `<g id="north"><circle cx="${x}" cy="${y}" r="6" fill="none" stroke="#202020" stroke-width="0.3"/>` +
    `<polygon points="${x},${y - 5} ${x - 2},${y + 2} ${x},${y + 0.5} ${x + 2},${y + 2}" fill="#202020"/>` +
    `<text x="${x}" y="${y + 12}" font-size="3.4" text-anchor="middle" fill="#202020">N</text></g>`;
}

function titleBlock({ pw, ph, margin, tb, title, project, scale, drawing, subtitle, date }) {
  const x0 = margin, y0 = ph - margin - tb, w = pw - margin * 2, h = tb;
  const denom = scale > 0 ? Math.round(1 / scale) : 0;
  const rows = [
    ['Project', project || '-'],
    ['Drawing', title],
    ['Scale', `1:${denom}`],
    ['Storey', drawing.level || drawing.dir || drawing.axis || '-'],
    ['Unit', 'mm'],
    // NEVER default this to the wall clock. A derived drawing must be reproducible:
    // stamping today's date makes the same model produce different bytes tomorrow,
    // which breaks revision diffing and every determinism test. Callers pass an
    // issue date; the API passes the document's own creation date, so a given
    // document always draws the same sheet.
    ['Date', date || '-'],
  ];
  const cells = rows.map((r, i) => {
    const cw = w / rows.length;
    const cx = x0 + i * cw;
    return `<g><line x1="${cx}" y1="${y0}" x2="${cx}" y2="${y0 + h}" stroke="#202020" stroke-width="0.2"/>` +
      `<text x="${cx + 2}" y="${y0 + 6}" font-size="2.6" fill="#666">${r[0]}</text>` +
      `<text x="${cx + 2}" y="${y0 + 14}" font-size="4.2" fill="#111">${escapeXml(r[1])}</text></g>`;
  }).join('');
  const sub = subtitle ? `<text x="${x0 + 2}" y="${y0 - 3}" font-size="3.2" fill="#444">${escapeXml(subtitle)}</text>` : '';
  return `<g id="titleblock"><rect x="${x0}" y="${y0}" width="${w}" height="${h}" fill="#ffffff" stroke="#202020" stroke-width="0.4"/>${cells}` +
    `<line x1="${x0}" y1="${y0}" x2="${x0 + w}" y2="${y0}" stroke="#202020" stroke-width="0.4"/>${sub}</g>`;
}

const escapeXml = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Convenience: plan straight to SVG. */
export function planSVG(model, opts = {}) {
  const dr = plan(model, opts);
  return drawingToSVG(dr, opts);
}
export function elevationSVG(model, opts = {}) {
  return drawingToSVG(elevation(model, opts), opts);
}
export function sectionSVG(model, opts = {}) {
  return drawingToSVG(section(model, opts), opts);
}

export { PS, wallLength };
