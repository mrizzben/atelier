// AutoCAD R12 ASCII DXF writer — and a best-effort reader.
//
// Why R12 (AC1009) and not something modern: R12 is the format every CAD tool
// still reads, including the ancient ones on an architect's machine. It is also
// the last version with no dependencies on handles, object ids, layouts or
// subclass markers, which keeps this writer small enough to be obviously right.
//
// Consequences we accept, and the reason each one is here:
//   * R12 has no LWPOLYLINE. Every polyline is POLYLINE with VERTEX records and a
//     SEQEND. Anyone who has hand-written an LWPOLYLINE for "R12" has produced a
//     file that AutoCAD 12 silently drops.
//   * R12 has no true colour. Layer colours are AutoCAD Colour Indices (ACI),
//     matched to the tag colour as closely as a 256-entry palette allows —
//     `$INSUNITS` and the tag colours still survive, the exact RGB does not.
//   * One layer per visible tag, carrying that tag's colour. Nothing goes on
//     layer 0: this model already has a real layer namespace (A-WALL, A-GLAZ,
//     ...) and inventing a second one would break a consultant's layer mapping.
//     AutoCAD creates layer 0 on load if it wants one.
//   * Two modes. `plan` (default) is 2D linework from the same IR that draws the
//     SVG, at the plan cut height. `3d` adds a 3DFACE per facet plus that same
//     linework, so one file shows both the drawing and the massing.
//
// The drawings come from src/core/draw.js — the GPU-free path. No GL context is
// touched to produce a DXF, which is the point of the whole drawing IR.

import { plan, elevation, section } from '../core/draw.js';
import { collectFacets, f6, hexRgb } from './common.js';

/**
 * AutoCAD Colour Index approximations of a small, useful palette.
 * ACI is a fixed palette (colour 1 is red, 8 is dark grey, ...). Architecture
 * tag colours are mostly greys and earth tones, so the greys are listed
 * explicitly rather than left to a nearest-match accident.
 */
const ACI_PALETTE = [
  [1, 0xff0000], [2, 0xffff00], [3, 0x00ff00], [4, 0x00ffff], [5, 0x0000ff],
  [6, 0xff00ff], [7, 0xffffff], [8, 0x808080], [9, 0xc0c0c0],
  [30, 0xff7f00], [40, 0xffd700], [41, 0xa0522d], [42, 0x8b4513],
  [140, 0x5f9ea0], [150, 0x4682b4],
  [250, 0x333333], [251, 0x505050], [252, 0x696969], [253, 0x828282],
  [254, 0xbebebe], [255, 0xf0f0f0],
];

/** Nearest ACI index for a '#rrggbb' tag colour. */
export function aciFor(color) {
  const [r, g, b] = hexRgb(color);
  let best = 7;
  let bestD = Infinity;
  for (const [index, rgb] of ACI_PALETTE) {
    const dr = ((rgb >> 16) & 255) - r;
    const dg = ((rgb >> 8) & 255) - g;
    const db = (rgb & 255) - b;
    const d = dr * dr * 2 + dg * dg * 3 + db * db; // green-weighted: closest to how we see it
    if (d < bestD) { bestD = d; best = index; }
  }
  return best;
}

/** DXF group-code emitter. Every code is written as `code\nvalue`. */
class DxfWriter {
  constructor() {
    this.out = [];
    this.handle = 0;
  }

  g(code, value) { this.out.push(`${code}\n${value}`); }

  nextHandle() { this.handle += 1; return this.handle.toString(16).toUpperCase(); }

  section(name) { this.g(0, 'SECTION'); this.g(2, name); }

  endSection() { this.g(0, 'ENDSEC'); }

  join() { return `${this.out.join('\n')}\n`; }
}

/** Which drawing the 2D part of the export is built from. */
function buildDrawing(model, kind, opts) {
  if (kind === 'elevation') return elevation(model, { dir: opts.dir || 'south', level: opts.level });
  if (kind === 'section') {
    return section(model, { axis: opts.axis || 'x', offset: opts.offset ?? 0, level: opts.level, flip: opts.flip });
  }
  return plan(model, {
    level: opts.level,
    cutHeight: opts.cutHeight ?? 1200,
    tags: opts.tags,
    dims: opts.dims,
    rooms: opts.rooms,
    furniture: opts.furniture,
  });
}

const z3 = (p) => [p[0], p[1], 0];

/**
 * Collect the export as a flat entity list. Keeping the entities as data (not
 * as string fragments) is what lets the reader and the writer share one test.
 */
function collect(model, opts) {
  const mode = opts.mode === '3d' ? '3d' : 'plan';
  const kind = opts.kind || 'plan';
  const entities = [];
  const layerColor = new Map();

  const useLayer = (name, color) => { if (!layerColor.has(name)) layerColor.set(name, color); };
  // One layer per visible tag, so a consultant's layer mapping is preserved even
  // when a tag happens to draw nothing in this particular view.
  for (const tag of model.doc.tags || []) {
    if (opts.visibleOnly === false || tag.visible !== false) useLayer(tag.id, tag.color || '#808080');
  }

  const drawing = buildDrawing(model, kind, opts);
  for (const [layer, color] of Object.entries(drawing.layers)) useLayer(layer, color);

  for (const poly of drawing.polys) {
    entities.push({ type: 'POLYLINE', layer: poly.layer, closed: true, points: poly.ring.map(z3) });
    // A hole is a second closed loop on the same layer. R12 cannot express a
    // ring-with-holes in one entity (that is what HATCH/REGION are for, both
    // post-R12), and a DXF consumer reading linework wants both loops.
    for (const hole of poly.holes || []) {
      entities.push({ type: 'POLYLINE', layer: poly.layer, closed: true, points: hole.map(z3) });
    }
  }
  for (const line of drawing.lines) {
    entities.push({ type: 'LINE', layer: line.layer, a: z3(line.a), b: z3(line.b) });
  }
  for (const curve of drawing.curves) {
    entities.push({ type: 'POLYLINE', layer: curve.layer, closed: false, points: curve.pts.map(z3) });
  }
  for (const text of drawing.texts) {
    entities.push({ type: 'TEXT', layer: text.layer, at: z3(text.at), text: text.text, height: text.height, rot: text.rot || 0, align: text.align });
  }
  // `drawing.dims` is deliberately not emitted: R12 dimension entities need a
  // DIMSTYLE table, a block definition and a dimension line, and draw.js has
  // already drawn the same information as lines and texts. A duplicate set of
  // DIMENSIONs would double up in a consultant's drawing.

  if (mode === '3d') {
    const { facets } = collectFacets(model, opts);
    for (const facet of facets) {
      useLayer(facet.tag, model.doc.tags?.find((t) => t.id === facet.tag)?.color || '#808080');
      const [a, b, c] = facet.pts;
      entities.push({ type: '3DFACE', layer: facet.tag, points: [a, b, c, c] });
    }
  }

  return { layers: layerColor, entities, mode, kind, drawing };
}

function extentsOf(entities) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  const track = (p) => {
    for (let i = 0; i < 3; i++) {
      if (!Number.isFinite(p[i])) continue;
      if (p[i] < min[i]) min[i] = p[i];
      if (p[i] > max[i]) max[i] = p[i];
    }
  };
  for (const e of entities) {
    if (e.type === 'LINE') { track(e.a); track(e.b); }
    else if (e.type === 'TEXT') track(e.at);
    else for (const p of e.points) track(p);
  }
  if (!Number.isFinite(min[0])) return [[0, 0, 0], [1000, 1000, 0]];
  return [min, max];
}

function emitHeader(w, extents, handleSeed) {  w.section('HEADER');
  const varReals = (name, p) => {
    w.g(9, name);
    w.g(10, f6(p[0]));
    w.g(20, f6(p[1]));
    w.g(30, f6(p[2]));
  };
  w.g(9, '$ACADVER'); w.g(1, 'AC1009');
  // $INSUNITS is an R13+ variable. R12 readers ignore it; modern readers honour
  // it and stop guessing that a 10800-unit building is 10800 inches.
  w.g(9, '$INSUNITS'); w.g(70, 4);
  varReals('$EXTMIN', extents[0]);
  varReals('$EXTMAX', extents[1]);
  w.g(9, '$LIMMIN'); w.g(10, f6(extents[0][0])); w.g(20, f6(extents[0][1]));
  w.g(9, '$LIMMAX'); w.g(10, f6(extents[1][0])); w.g(20, f6(extents[1][1]));
  w.g(9, '$HANDSEED'); w.g(5, handleSeed);
  w.endSection();
}

function emitLtypeTable(w) {
  w.g(0, 'TABLE'); w.g(2, 'LTYPE'); w.g(70, 2);
  w.g(0, 'LTYPE'); w.g(5, w.nextHandle()); w.g(2, 'CONTINUOUS'); w.g(70, 0);
  w.g(3, 'Solid line'); w.g(72, 65); w.g(73, 0); w.g(40, f6(0));
  w.g(0, 'LTYPE'); w.g(5, w.nextHandle()); w.g(2, 'DASHED'); w.g(70, 0);
  w.g(3, 'Dashed __ __ __'); w.g(72, 65); w.g(73, 2); w.g(40, f6(12.7));
  w.g(49, f6(12.7)); w.g(49, f6(-6.35));
  w.g(0, 'ENDTAB');
}

function emitLayerTable(w, layers) {
  // Sorted by name: the file must not depend on the order tags were created in
  // an agent's session, because two runs of the same document must match.
  const names = [...layers.keys()].sort();
  w.g(0, 'TABLE'); w.g(2, 'LAYER'); w.g(70, names.length);
  for (const name of names) {
    w.g(0, 'LAYER'); w.g(5, w.nextHandle());
    w.g(2, name); w.g(70, 0); w.g(62, aciFor(layers.get(name))); w.g(6, 'CONTINUOUS');
  }
  w.g(0, 'ENDTAB');
}

function emitStyleTable(w) {  w.g(0, 'TABLE'); w.g(2, 'STYLE'); w.g(70, 1);
  w.g(0, 'STYLE'); w.g(5, w.nextHandle()); w.g(2, 'STANDARD'); w.g(70, 0);
  w.g(40, f6(0)); w.g(41, f6(1)); w.g(50, f6(0)); w.g(71, 0); w.g(42, f6(2.5));
  w.g(0, 'ENDTAB');
}

function emitEntity(w, e) {  switch (e.type) {
    case 'LINE':
      w.g(0, 'LINE'); w.g(5, w.nextHandle()); w.g(8, e.layer);
      w.g(10, f6(e.a[0])); w.g(20, f6(e.a[1])); w.g(30, f6(e.a[2]));
      w.g(11, f6(e.b[0])); w.g(21, f6(e.b[1])); w.g(31, f6(e.b[2]));
      break;
    case 'POLYLINE': {
      w.g(0, 'POLYLINE'); w.g(5, w.nextHandle()); w.g(8, e.layer);
      // 66=1 is "vertices follow" and is required in R12. 70 bit 1 is closed.
      w.g(66, 1);
      w.g(10, f6(0)); w.g(20, f6(0)); w.g(30, f6(0));
      w.g(70, e.closed ? 1 : 0);
      for (const p of e.points) {
        w.g(0, 'VERTEX'); w.g(5, w.nextHandle()); w.g(8, e.layer);
        w.g(10, f6(p[0])); w.g(20, f6(p[1])); w.g(30, f6(p[2]));
      }
      w.g(0, 'SEQEND'); w.g(5, w.nextHandle()); w.g(8, e.layer);
      break;
    }
    case '3DFACE': {
      w.g(0, '3DFACE'); w.g(5, w.nextHandle()); w.g(8, e.layer);
      const codes = [[10, 20, 30], [11, 21, 31], [12, 22, 32], [13, 23, 33]];
      // R12 3DFACE is always four corners; a triangle repeats the last one.
      e.points.forEach((p, i) => {
        w.g(codes[i][0], f6(p[0])); w.g(codes[i][1], f6(p[1])); w.g(codes[i][2], f6(p[2]));
      });
      break;
    }
    case 'TEXT': {
      w.g(0, 'TEXT'); w.g(5, w.nextHandle()); w.g(8, e.layer);
      w.g(10, f6(e.at[0])); w.g(20, f6(e.at[1])); w.g(30, f6(e.at[2]));
      w.g(40, f6(e.height));
      w.g(1, e.text);
      if (e.rot) w.g(50, f6(e.rot));
      const hAlign = e.align === 'left' ? 0 : e.align === 'right' ? 2 : 1;
      if (hAlign !== 0) {
        // Centre/middle alignment lives in the *second* alignment point in DXF.
        w.g(72, hAlign); w.g(73, 2);
        w.g(11, f6(e.at[0])); w.g(21, f6(e.at[1])); w.g(31, f6(e.at[2]));
      }
      break;
    }
    default: break;
  }
}

/**
 * Handles this file will consume: one per table record and one per entity record
 * (a POLYLINE spends one on itself, one per VERTEX and one on SEQEND).
 *
 * This has to be computed *before* the header is written, because $HANDSEED
 * advertises the next free handle and a seed below a handle already in use makes
 * a reader allocate a duplicate id.
 */
function handleCount(layers, entities) {
  let n = 3 + layers.size; // 2 LTYPE records, 1 STYLE record, 1 per layer
  for (const e of entities) n += e.type === 'POLYLINE' ? e.points.length + 2 : 1;
  return n;
}

/**
 * Write a DXF.
 * @param {import('../core/model.js').Model} model
 * @param {object} [opts] `mode:'plan'|'3d'`, `kind:'plan'|'elevation'|'section'`,
 *   `level`, `cutHeight`, `visibleOnly`, plus the elevation/section selectors
 * @returns {string} AutoCAD R12 ASCII DXF
 */
export function writeDXF(model, opts = {}) {
  const { layers, entities } = collect(model, opts);
  const extents = extentsOf(entities);
  const w = new DxfWriter();
  emitHeader(w, extents, (handleCount(layers, entities) + 1).toString(16).toUpperCase());
  w.section('TABLES');
  emitLtypeTable(w);
  emitLayerTable(w, layers);
  emitStyleTable(w);
  w.endSection();
  w.section('ENTITIES');
  for (const e of entities) emitEntity(w, e);
  w.endSection();
  w.g(0, 'EOF');
  return w.join();
}

// ------------------------------------------------------------------ import
/** Split a DXF into {code, value} groups. Exported: the test uses it too. */
export function dxfGroups(text) {
  const rows = String(text).split(/\r?\n/);
  const groups = [];
  for (let i = 0; i + 1 < rows.length; i++) {
    const code = rows[i].trim();
    if (!/^-?\d+$/.test(code)) {
      if (code === '') continue; // blank filler lines are tolerated, they pair nothing
      throw new Error(`DXF: expected a group code, found ${JSON.stringify(rows[i])} at line ${i + 1}`);
    }
    groups.push({ code: Number(code), value: (rows[i + 1] ?? '').trim() });
    i++;
  }
  return groups;
}

/**
 * Read linework back out of a DXF. Best effort, by design: a DXF from the wild
 * may carry any of the forty-odd entity types, and refusing the whole file
 * because one SPLINE is unreadable would be worse than skipping it. Anything we
 * do not model is listed in `unsupported`.
 *
 * @returns {{layers: object[], entities: object[], units: number|null, unsupported: string[]}}
 */
export function readDXF(text) {
  const groups = dxfGroups(text);
  const layers = [];
  const entities = [];
  const unsupported = new Set();
  let units = null;
  let section = null;      // 'HEADER' | 'TABLES' | 'ENTITIES'
  let table = null;        // name of the table being read inside TABLES
  let expectTableName = false;
  let headerVar = null;
  let current = null;      // entity record under construction
  let vertices = null;     // VERTEX accumulator for the current POLYLINE

  const flush = () => {
    if (!current) return;
    // VERTEX records are the authoritative geometry for a POLYLINE; for an
    // LWPOLYLINE the coordinates arrive as repeated 10/20 pairs instead.
    if (current.fromVertexList) current.points = vertices ?? [];
    delete current.fromVertexList;
    entities.push(current);
    current = null;
    vertices = null;
  };
  const start = (record) => { flush(); current = record; };

  for (let i = 0; i < groups.length; i++) {
    const { code, value } = groups[i];
    if (code === 0) {
      headerVar = null;
      if (value === 'SECTION') { section = null; table = null; expectTableName = false; continue; }
      if (value === 'ENDSEC') { flush(); section = null; table = null; continue; }
      if (value === 'EOF') { flush(); continue; }
      if (value === 'TABLE') { expectTableName = true; continue; }
      if (value === 'ENDTAB') { table = null; continue; }
      // A LAYER record inside the LAYER table is a row; the `0 TABLE / 2 LAYER`
      // pair is the table itself and is consumed by expectTableName.
      if (section === 'TABLES' && value === 'LAYER' && table === 'LAYER') {
        layers.push({ name: null, colorIndex: null, linetype: null });
        continue;
      }
      if (section !== 'ENTITIES') {
        // Unknown table/record markers (LTYPE, STYLE, VPORT, ...) are not
        // entities and are not worth reporting.
        continue;
      }
      switch (value) {
        case 'POLYLINE':
          start({ type: 'POLYLINE', layer: null, closed: false, points: [], fromVertexList: true });
          vertices = [];
          break;
        case 'LWPOLYLINE':
          start({ type: 'POLYLINE', layer: null, closed: false, points: [] });
          break;
        case 'VERTEX':
          if (vertices) vertices.push(vertexFrom(groups, i));
          break;
        case 'SEQEND': break;
        case 'LINE': start({ type: 'LINE', layer: null, a: [0, 0, 0], b: [0, 0, 0] }); break;
        case '3DFACE': start({ type: '3DFACE', layer: null, points: [] }); break;
        case 'POINT': start({ type: 'POINT', layer: null, at: [0, 0, 0] }); break;
        case 'CIRCLE': start({ type: 'CIRCLE', layer: null, center: [0, 0, 0], radius: 0 }); break;
        case 'ARC': start({ type: 'ARC', layer: null, center: [0, 0, 0], radius: 0, startAngle: 0, endAngle: 0 }); break;
        case 'TEXT':
        case 'MTEXT': start({ type: 'TEXT', layer: null, at: [0, 0, 0], text: '', height: 0, rot: 0 }); break;
        default: flush(); if (value) unsupported.add(value); break;
      }
      continue;
    }

    // `0 SECTION` is followed by `2 <section name>`; that name opens the section.
    if (code === 2 && section === null) { section = value; continue; }
    if (section === 'HEADER') {
      if (code === 9) headerVar = value;
      else if (headerVar === '$INSUNITS' && code === 70) units = Number(value);
      continue;
    }
    if (section === 'TABLES') {
      if (expectTableName && code === 2) { table = value; expectTableName = false; continue; }
      const last = layers[layers.length - 1];
      if (table === 'LAYER' && last && last.name === null && code === 2) { last.name = value; continue; }
      if (table === 'LAYER' && last && code === 62) { last.colorIndex = Number(value); continue; }
      if (table === 'LAYER' && last && code === 6) { last.linetype = value; continue; }
      continue;
    }
    if (section !== 'ENTITIES' || !current) continue;
    // POLYLINE vertices are read once, by vertexFrom(), never twice here.
    if (current.fromVertexList && (code === 10 || code === 20 || code === 30)) continue;
    applyEntityCode(current, code, value);
  }
  flush();
  return { layers: layers.filter((l) => l.name), entities, units, unsupported: [...unsupported].sort() };
}

function vertexFrom(groups, at) {
  const p = [0, 0, 0];
  for (let i = at + 1; i < groups.length && groups[i].code !== 0; i++) {
    const { code, value } = groups[i];
    if (code === 10) p[0] = Number(value);
    else if (code === 20) p[1] = Number(value);
    else if (code === 30) p[2] = Number(value);
  }
  return p;
}

function applyEntityCode(e, code, value) {
  const n = Number(value);
  switch (code) {
    case 8: e.layer = value; return;
    case 10:
      if (e.type === 'LINE') e.a[0] = n;
      else if (e.type === 'TEXT') e.at[0] = n;
      else if (e.center) e.center[0] = n;
      else if (e.points) e.points.push([n, 0, 0]);
      return;
    case 20:
      if (e.type === 'LINE') e.a[1] = n;
      else if (e.type === 'TEXT') e.at[1] = n;
      else if (e.center) e.center[1] = n;
      else if (e.points?.length) e.points[e.points.length - 1][1] = n;
      return;
    case 30:
      if (e.type === 'LINE') e.a[2] = n;
      else if (e.type === 'TEXT') e.at[2] = n;
      else if (e.center) e.center[2] = n;
      else if (e.points?.length) e.points[e.points.length - 1][2] = n;
      return;
    case 11: if (e.type === 'LINE') e.b[0] = n; else if (e.points) e.points.push([n, 0, 0]); return;
    case 21: if (e.type === 'LINE') e.b[1] = n; else if (e.points?.length) e.points[e.points.length - 1][1] = n; return;
    case 31: if (e.type === 'LINE') e.b[2] = n; else if (e.points?.length) e.points[e.points.length - 1][2] = n; return;
    case 12: if (e.points) e.points.push([n, 0, 0]); return;
    case 22: if (e.points?.length) e.points[e.points.length - 1][1] = n; return;
    case 32: if (e.points?.length) e.points[e.points.length - 1][2] = n; return;
    case 13: if (e.points) e.points.push([n, 0, 0]); return;
    case 23: if (e.points?.length) e.points[e.points.length - 1][1] = n; return;
    case 33: if (e.points?.length) e.points[e.points.length - 1][2] = n; return;
    case 40: if (e.type === 'TEXT') e.height = n; else if (e.radius !== undefined) e.radius = n; return;
    case 50: if (e.type === 'TEXT') e.rot = n; else if (e.type === 'ARC') e.startAngle = n; return;
    case 51: if (e.type === 'ARC') e.endAngle = n; return;
    case 1: if (e.type === 'TEXT') e.text = value; return;
    case 70: if (e.type === 'POLYLINE') e.closed = (n & 1) === 1; return;
    default: return;
  }
}
