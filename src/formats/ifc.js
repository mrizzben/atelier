// IFC4 (ISO 10303-21, "STEP physical file") writer.
//
// This is the highest-value export in the whole repo: architects coordinate in
// IFC. The plan SVG is for a human; the IFC is the artefact a consultant can
// load into their own tool.
//
// What makes this file valid rather than merely plausible:
//   * every statement is a typed, semicolon-terminated instance and every #N
//     reference is defined exactly once (a test parses both).
//   * the spatial structure Project > Site > Building > Storey is complete and
//     every product is in an IfcRelContainedInSpatialStructure. A product that
//     is not contained in a storey does not appear in any BIM application, so
//     "almost contained" is the same as missing.
//   * walls are IfcWallStandardCase with a real swept solid: an
//     IfcRectangleProfileDef placed by an IfcAxis2Placement3D that carries the
//     wall's rotation, extruded along the wall axis. Walls here are paths, not
//     rectangles, so an axis-aligned-only writer would misplace every angled
//     or bent wall.
//   * openings are IfcOpeningElement void solids linked with IfcRelVoidsElement,
//     and the door/window that fills one is an IfcDoor / IfcWindow linked with
//     IfcRelFillsElement. That is the part of IFC a receiver schedules from.
//   * GlobalIds come from stableGuid(): never Math.random, never Date.now. Two
//     exports of the same model are byte-identical, and a model edited and
//     re-exported keeps its identity in another consultant's file.
//
// OwnerHistory is `$` everywhere. IfcRoot.OwnerHistory is OPTIONAL in IFC4 (it
// was made optional precisely because it was always the same person), so leaving
// it out is legal and avoids emitting IfcPerson, IfcOrganization, IfcApplication
// and IfcOwnerHistory for every single product.
//
// Deliberately NOT implemented — see the note at the bottom of this file.

import { openingPlacement, buildEntity } from '../core/build.js';
import { buildComponent } from '../core/components.js';
import {
  d2, ensureCCW, ensureCW, newellNormal, signedArea2, vcross, vdot, vlen, vnorm, vsub,
} from '../core/geom.js';
import { stableGuid } from './common.js';

/** Mirrors build.js DEFAULT_MATERIAL, which is not exported. */
const DEFAULT_MATERIAL = {
  wall: 'paint-white', slab: 'concrete', column: 'concrete',
  beam: 'concrete', stair: 'concrete', instance: 'paint-white',
};

/** Mirrors build.js lateralRange(): where the path sits across the wall. */
function lateralRange(wall) {
  const t = wall.thickness;
  switch (wall.justify) {
    case 'left': return [0, t];
    case 'right': return [-t, 0];
    default: return [-t / 2, t / 2];
  }
}

/** Mirrors build.js slopeFn(): a slab top is a plane, optionally tilted. */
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

/**
 * Orthonormal frame of the plane through a ring of 3D points.
 * Needed because an IfcExtrudedAreaSolid profile is always defined in the XY
 * plane of its position: a tilted base has to be expressed in its own frame.
 */
function planeFrame(pts3) {
  const n = newellNormal(pts3);
  if (n[0] === 0 && n[1] === 0 && n[2] === 0) return null;
  const origin = pts3[0];
  let u = null;
  for (let i = 1; i < pts3.length; i++) {
    const e = vsub(pts3[i], origin);
    if (vlen(e) > 1e-9) { u = vnorm(e); break; }
  }
  if (!u) return null;
  return { origin, n, u, w: vnorm(vcross(n, u)) };
}

/** Ring of 3D points -> 2D coordinates in the frame, wound CCW in that frame. */
function projectRing(pts3, frame) {
  const out = pts3.map((p) => {
    const d = vsub(p, frame.origin);
    return [vdot(d, frame.u), vdot(d, frame.w)];
  });
  return signedArea2(out) < 0 ? out.reverse() : out;
}

/** IFC REAL: always has a decimal point, never an exponent. */
function num(v) {
  const x = Math.round(Number(v) * 1e6) / 1e6;
  if (!Number.isFinite(x) || Object.is(x, -0)) return '0.';
  const s = String(x);
  // SPF reals need a '.' and no exponent form; toFixed covers both edge cases.
  if (s.includes('e')) return Number.isInteger(x) ? `${x.toFixed(0)}.` : x.toFixed(6);
  return Number.isInteger(x) ? `${s}.` : s;
}

/** IFC STRING: single quoted, apostrophes doubled, no stray newlines. */
function str(v) {
  return `'${String(v ?? '').replace(/'/g, "''").replace(/[\r\n]+/g, ' ')}'`;
}

class IfcWriter {
  constructor(model, opts = {}) {
    this.model = model;
    this.opts = opts;
    this.lines = [];
    this.cache = new Map();
    this.seq = 0;
    // GlobalIds are seeded from a project-scoped namespace, so two different
    // buildings do not produce the same id for "wall:W-0001". Renaming the
    // project (or adding a `project.uuid`) changes every GlobalId in the export
    // — documented in docs/formats.md as the known limitation of this scheme.
    const project = model.doc.project || {};
    this.namespace = String(project.uuid ?? project.name ?? 'atelier');
    this.visibleOnly = opts.visibleOnly !== false;
    const tags = model.doc.tags || [];
    this.hidden = new Set(this.visibleOnly ? tags.filter((t) => t.visible === false).map((t) => t.id) : []);
    this.levels = opts.level ? model.doc.levels.filter((l) => l.id === opts.level) : model.doc.levels;
    this.storeyRef = new Map();
    this.storeyPlacement = new Map();
    this.materialRefs = new Map();
    this.contained = new Map();
    this.contextRef = null;
  }

  // ------------------------------------------------------------ SPF plumbing
  /**
   * Define (or reuse) one STEP instance. Reuse is keyed on the exact statement,
   * so two walls that share a profile share the profile entity — smaller files
   * and, more importantly, one place to fix if a solid is wrong.
   */
  add(type, args) {
    const key = `${type}(${args.join(',')})`;
    const hit = this.cache.get(key);
    if (hit) return hit;
    const ref = `#${++this.seq}`;
    this.cache.set(key, ref);
    this.lines.push(`${ref}= ${type}(${args.join(',')});`);
    return ref;
  }

  guid(prefix, id) { return str(stableGuid(`${this.namespace}|${prefix}:${id}`)); }

  pt(p) { return this.add('IFCCARTESIANPOINT', [`(${p.map(num).join(',')})`]); }
  pt2(p) { return this.add('IFCCARTESIANPOINT', [`(${num(p[0])},${num(p[1])})`]); }
  dir(v) { return this.add('IFCDIRECTION', [`(${v.map(num).join(',')})`]); }
  axis2(loc, ref) { return this.add('IFCAXIS2PLACEMENT2D', [loc, ref ?? '$']); }
  axis3(loc, axis, ref) { return this.add('IFCAXIS2PLACEMENT3D', [loc, axis ?? '$', ref ?? '$']); }
  localPlacement(relTo, relative) { return this.add('IFCLOCALPLACEMENT', [relTo, relative]); }

  /** A profile curve must be closed, so the first point is repeated. */
  closedPolyline(ring2d) {
    const pts = ring2d.map((p) => this.pt2(p));
    pts.push(pts[0]);
    return this.add('IFCPOLYLINE', [`(${pts.join(',')})`]);
  }

  rectangle(xdim, ydim, cx, cy, name) {
    return this.add('IFCRECTANGLEPROFILEDEF', ['.AREA.', name ? str(name) : '$', this.axis2(this.pt2([cx, cy])), num(xdim), num(ydim)]);
  }

  circle(radius, cx, cy, name) {
    return this.add('IFCCIRCLEPROFILEDEF', ['.AREA.', name ? str(name) : '$', this.axis2(this.pt2([cx, cy])), num(radius)]);
  }

  arbitrary(ring2d, holes) {
    const outer = this.closedPolyline(ring2d);
    if (!holes?.length) return this.add('IFCARBITRARYCLOSEDPROFILEDEF', ['.AREA.', '$', outer]);
    const inner = holes.map((h) => this.closedPolyline(h));
    return this.add('IFCARBITRARYPROFILEDEFWITHVOIDS', ['.AREA.', '$', outer, `(${inner.join(',')})`]);
  }

  /** Swept solid: area defined in the XY plane of `position`, moved along local Z. */
  extrude(area, position, dirLocal, depth) {
    const d = vnorm(dirLocal);
    if (d[0] === 0 && d[1] === 0 && d[2] === 0) return null;
    return this.add('IFCEXTRUDEDAREASOLID', [area, position, this.dir(d), num(depth)]);
  }

  shape(identifier, type, items) {
    if (!items.length) return null;
    const rep = this.add('IFCSHAPEREPRESENTATION', [this.contextRef, str(identifier), str(type), `(${items.join(',')})`]);
    return this.add('IFCPRODUCTDEFINITIONSHAPE', ['$', '$', `(${rep})`]);
  }

  contain(storeyRef, ref) {
    if (!this.contained.has(storeyRef)) this.contained.set(storeyRef, []);
    this.contained.get(storeyRef).push(ref);
  }

  associateMaterial(elementRef, materialId) {
    const matRef = this.material(materialId);
    if (!matRef) return;
    this.add('IFCRELASSOCIATESMATERIAL', [this.guid('rel:material', `${elementRef}:${materialId}`), '$', '$', '$', `(${elementRef})`, matRef]);
  }

  material(id) {
    if (!id) return null;
    if (!this.materialRefs.has(id)) {
      const m = this.model.doc.materials?.[id];
      this.materialRefs.set(id, this.add('IFCMATERIAL', [str(m?.name || id), '$', str(m?.category || 'generic')]));
    }
    return this.materialRefs.get(id);
  }

  // ---------------------------------------------------------------- set-up
  context() {
    const world = this.axis3(this.pt([0, 0, 0]), this.dir([0, 0, 1]), this.dir([1, 0, 0]));
    this.contextRef = this.add('IFCGEOMETRICREPRESENTATIONCONTEXT', ['$', str('Model'), '3', '1.E-05', world, '$']);
    return this.contextRef;
  }

  units() {
    const si = (unitType, prefix, name) => this.add('IFCSIUNIT', ['*', `.${unitType}.`, prefix ? `.${prefix}.` : '$', `.${name}.`]);
    const list = [
      si('LENGTHUNIT', 'MILLI', 'METRE'),
      si('AREAUNIT', null, 'SQUARE_METRE'),
      si('VOLUMEUNIT', null, 'CUBIC_METRE'),
      si('PLANEANGLEUNIT', null, 'RADIAN'),
      si('MASSUNIT', 'KILO', 'GRAM'),
    ];
    return this.add('IFCUNITASSIGNMENT', [`(${list.join(',')})`]);
  }

  /**
   * Creation stamp for FILE_NAME. Read from the document, never from the clock:
   * a timestamp from Date.now() would make two exports of the same model differ,
   * and determinism is a tested property of every writer here.
   */
  timestamp() {
    const raw = String(this.opts.timestamp ?? this.model.doc.project?.created ?? '');
    const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})/.exec(raw);
    return m ? m[1] : '';
  }

  projectName() { return this.model.doc.project?.name || 'Untitled'; }

  show(entity) { return !this.hidden.has(entity.tag); }

  levelOf(entity) { return entity.level ?? this.model.doc.levels[0]?.id; }

  // ------------------------------------------------------------ spatial tree
  spatial(project) {
    const up = this.dir([0, 0, 1]);
    const east = this.dir([1, 0, 0]);
    const world = this.axis3(this.pt([0, 0, 0]), up, east);
    const sitePlacement = this.localPlacement('$', world);
    const buildingPlacement = this.localPlacement(sitePlacement, world);
    const name = this.projectName();

    const site = this.add('IFCSITE', [
      this.guid('site', 'site'), '$', str('Site'), '$', '$', sitePlacement, '$', '$',
      '.ELEMENT.', '$', '$', '0.', '$', '$',
    ]);
    const building = this.add('IFCBUILDING', [
      this.guid('building', 'building'), '$', str(name), '$', '$', buildingPlacement, '$', '$',
      '.ELEMENT.', '0.', '$', '$',
    ]);
    this.add('IFCRELAGGREGATES', [this.guid('rel:agg', 'project-site'), '$', '$', '$', project, `(${site})`]);
    this.add('IFCRELAGGREGATES', [this.guid('rel:agg', 'site-building'), '$', '$', '$', site, `(${building})`]);

    const storeys = [];
    for (const level of this.levels) {
      const z = level.elevation || 0;
      const relative = this.axis3(this.pt([0, 0, z]), up, east);
      const placement = this.localPlacement(buildingPlacement, relative);
      const ref = this.add('IFCBUILDINGSTOREY', [
        this.guid('storey', level.id), '$', str(level.name || level.id), '$', '$', placement, '$', '$',
        '.ELEMENT.', num(z),
      ]);
      this.storeyRef.set(level.id, ref);
      this.storeyPlacement.set(level.id, placement);
      storeys.push(ref);
    }
    if (storeys.length) {
      this.add('IFCRELAGGREGATES', [this.guid('rel:agg', 'building-storeys'), '$', '$', '$', building, `(${storeys.join(',')})`]);
    }
  }

  // ---------------------------------------------------------------- elements
  elements() {
    for (const level of this.levels) {
      const storeyRef = this.storeyRef.get(level.id);
      const placement = this.storeyPlacement.get(level.id);
      const on = (kind) => this.model.ofKind(kind).filter((e) => this.levelOf(e) === level.id && this.show(e));
      for (const wall of on('wall')) this.wall(wall, placement, storeyRef);
      for (const slab of on('slab')) this.slab(slab, placement, storeyRef);
      for (const column of on('column')) this.column(column, placement, storeyRef);
      for (const beam of on('beam')) this.beam(beam, placement, storeyRef);
      for (const stair of on('stair')) this.stair(stair, placement, storeyRef);
      for (const space of on('space')) this.space(space, placement, storeyRef);
      for (const instance of on('instance')) this.instance(instance, placement, storeyRef);
      for (const mesh of on('mesh')) this.mesh(mesh, placement, storeyRef);
    }
    // Containment is emitted after the products it references: SPF allows
    // forward references, and building the list first keeps one storey's
    // products together instead of scattering relations through the file.
    for (const storeyRef of [...this.contained.keys()].sort()) {
      const refs = this.contained.get(storeyRef);
      if (!refs.length) continue;
      this.add('IFCRELCONTAINEDINSPATIALSTRUCTURE', [
        this.guid('rel:contains', storeyRef), '$', '$', '$', `(${refs.join(',')})`, storeyRef,
      ]);
    }
  }

  /**
   * Axis placement of a wall segment: local Z is the wall axis (the extrusion
   * direction), local X is the lateral direction (the thickness axis), so local
   * Y falls out as project up. This is the whole reason a bent wall exports
   * correctly — the rotation lives in this one placement.
   */
  segmentFrame(wall, i, alongStart) {
    const A = wall.path[i];
    const B = wall.path[i + 1];
    const u = d2.norm(d2.sub(B, A));
    if (u[0] === 0 && u[1] === 0) return null;
    const nv = d2.perp(u);
    const base = wall.base || 0;
    const loc = [A[0] + u[0] * alongStart, A[1] + u[1] * alongStart, base];
    return {
      u, nv, base,
      start: [A[0] + u[0] * alongStart, A[1] + u[1] * alongStart],
      placement: this.axis3(this.pt(loc), this.dir([u[0], u[1], 0]), this.dir([nv[0], nv[1], 0])),
    };
  }

  /** Wall.body is one extruded rectangle profile per straight segment. */
  wallSolids(wall) {
    const [lo, hi] = lateralRange(wall);
    const H = wall.height;
    const items = [];
    const n = wall.path.length;
    for (let i = 0; i < n - 1; i++) {
      const A = wall.path[i];
      const B = wall.path[i + 1];
      const len = d2.dist(A, B);
      if (len < 1e-6) continue;
      // Interior ends are extended by half the thickness, exactly as the
      // builder does, so the exported corners close the same way the viewport
      // shows them (butt joints, not mitres — see REVIEW.md item 9).
      const extA = i > 0 ? wall.thickness / 2 : 0;
      const extB = i < n - 2 ? wall.thickness / 2 : 0;
      const frame = this.segmentFrame(wall, i, -extA);
      if (!frame) continue;
      const profile = this.rectangle(wall.thickness, H, (lo + hi) / 2, H / 2, 'Wall');
      const solid = this.extrude(profile, frame.placement, [0, 0, 1], len + extA + extB);
      if (solid) items.push(solid);
    }
    return items;
  }

  wall(wall, placement, storeyRef) {
    const items = this.wallSolids(wall);
    const ref = this.add('IFCWALLSTANDARDCASE', [
      this.guid('wall', wall.id), '$', str(wall.name || wall.id), '$', '$',
      placement, this.shape('Body', 'SweptSolid', items) ?? '$', str(wall.id), '.SOLIDWALL.',
    ]);
    this.contain(storeyRef, ref);
    this.associateMaterial(ref, wall.material || DEFAULT_MATERIAL.wall);
    for (const opening of this.wallOpenings(wall)) this.opening(wall, opening, ref);
  }

  wallOpenings(wall) {
    const placed = [];
    for (const o of this.model.openingsOf(wall.id)) {
      if (!this.show(o)) continue;
      const place = openingPlacement(wall, o);
      if (place) placed.push({ opening: o, place });
    }
    // Openings are sorted along the wall so the file reads in wall order. The
    // model's own list is insertion-ordered; sorting makes the output stable
    // even if an agent adds openings out of order.
    return placed.sort((a, b) => a.place.i - b.place.i || a.place.a - b.place.a || String(a.opening.id).localeCompare(String(b.opening.id)));
  }

  /**
   * Void solid for one wall opening, as an extrusion through the wall.
   * `place` is already clipped to the host, so an opening that hangs off the
   * end of its wall voids only the part that is really there.
   */
  opening(wall, { opening, place }, wallRef) {
    const frame = this.segmentFrame(wall, place.i, place.a);
    if (!frame) return;
    const width = place.b - place.a;
    const height = place.head - place.sill;
    if (width <= 0 || height <= 0) return;
    const [lo, hi] = lateralRange(wall);
    const profile = this.rectangle(wall.thickness, height, (lo + hi) / 2, (place.sill + place.head) / 2, 'Opening');
    const solid = this.extrude(profile, frame.placement, [0, 0, 1], width);
    if (!solid) return;

    const shape = this.shape('Body', 'SweptSolid', [solid]);
    const ref = this.add('IFCOPENINGELEMENT', [
      this.guid('opening', opening.id), '$', str(opening.id), '$', '$',
      frame.placement, shape ?? '$', str(opening.id), '.OPENING.',
    ]);
    this.add('IFCRELVOIDSELEMENT', [this.guid('rel:void', opening.id), '$', '$', '$', wallRef, ref]);

    const fill = this.fillType(opening);
    if (!fill) return;
    const comp = opening.component ? this.model.doc.components[opening.component] : null;
    const common = [
      this.guid(fill, opening.id), '$', str(comp?.name || opening.name || opening.id), '$', '$',
      str(comp?.id || opening.type || ''), frame.placement, shape ?? '$', str(opening.id),
      num(height), num(width),
    ];
    const filled = fill === 'door'
      ? this.add('IFCDOOR', [...common, '.DOOR.', `.${(opening.swing || opening.params?.swing) === 'right' ? 'SINGLE_SWING_RIGHT' : 'SINGLE_SWING_LEFT'}.`, '$'])
      : this.add('IFCWINDOW', [...common, '.WINDOW.', '.SINGLE_PANEL.', '$']);
    this.add('IFCRELFILLSELEMENT', [this.guid('rel:fill', opening.id), '$', '$', '$', ref, filled]);
  }

  /**
   * Which product fills an opening. The opening's own `type` wins because it is
   * explicit; a component from the catalog decides when the type is generic.
   * 'pass' and 'hole' are voids with nothing in them, which is why they get an
   * IfcOpeningElement and no fill.
   */
  fillType(opening) {
    const comp = opening.component ? this.model.doc.components[opening.component] : null;
    if (opening.type === 'door' || opening.type === 'window') return opening.type;
    if (comp?.category === 'door' || comp?.category === 'window') return comp.category;
    return null;
  }

  slab(slab, placement, storeyRef) {
    const outline = slab.outline || [];
    if (outline.length < 3) return;
    const th = slab.thickness;
    if (!(th > 0)) return;
    const zf = slopeFn(slab);
    const outer = ensureCCW(outline);
    // The solid is the outline swept from the bottom face to the top face. A
    // sloped top (linear, per slopeFn) makes that an oblique prism, so the base
    // ring lives in a tilted plane and the extrusion runs along that plane's
    // normal — expressed in local coordinates through the plane frame.
    const base = (ring) => ring.map(([x, y]) => [x, y, zf(x, y) - th]);
    const frame = planeFrame(base(outer));
    if (!frame) return;
    const at = this.axis3(this.pt(frame.origin), this.dir(frame.n), this.dir(frame.u));
    const generator = [0, 0, th];
    const local = [vdot(generator, frame.u), vdot(generator, frame.w), vdot(generator, frame.n)];
    const body = this.extrude(this.arbitrary(projectRing(base(outer), frame)), at, local, th);
    if (!body) return;

    const ref = this.add('IFCSLAB', [
      this.guid('slab', slab.id), '$', str(slab.name || slab.id), '$', '$',
      placement, this.shape('Body', 'SweptSolid', [body]) ?? '$', str(slab.id),
      (slab.top ?? 0) > 0 ? '.ROOF.' : '.FLOOR.',
    ]);
    this.contain(storeyRef, ref);
    this.associateMaterial(ref, slab.material || DEFAULT_MATERIAL.slab);

    for (const hole of slab.holes || []) {
      if (!hole || hole.length < 3) continue;
      // The void is the same prism pushed 1 mm past the slab on both faces, so
      // the boolean cannot leave a skin of slab behind on either side.
      const origin = [frame.origin[0] - frame.n[0], frame.origin[1] - frame.n[1], frame.origin[2] - frame.n[2]];
      const holeAt = this.axis3(this.pt(origin), this.dir(frame.n), this.dir(frame.u));
      const voidSolid = this.extrude(this.arbitrary(projectRing(base(hole), frame)), holeAt, [0, 0, 1], th + 2);
      if (!voidSolid) continue;
      const voidRef = this.add('IFCOPENINGELEMENT', [
        this.guid('opening', `${slab.id}:${hole[0][0]},${hole[0][1]}`), '$', str(`${slab.id} hole`), '$', '$',
        holeAt, this.shape('Body', 'SweptSolid', [voidSolid]) ?? '$', str(slab.id), '.OPENING.',
      ]);
      this.add('IFCRELVOIDSELEMENT', [this.guid('rel:void', `${slab.id}:${hole[0][0]},${hole[0][1]}`), '$', '$', '$', ref, voidRef]);
    }
  }

  column(column, placement, storeyRef) {
    const base = column.base || 0;
    const at = this.axis3(this.pt([column.at[0], column.at[1], base]), this.dir([0, 0, 1]), this.dir([1, 0, 0]));
    const profile = column.shape === 'circle'
      ? this.circle(column.w / 2, 0, 0, 'Column')
      : this.rectangle(column.w, column.d, 0, 0, 'Column');
    const solid = this.extrude(profile, at, [0, 0, 1], column.height);
    const ref = this.add('IFCCOLUMN', [
      this.guid('column', column.id), '$', str(column.name || column.id), '$', '$',
      placement, this.shape('Body', 'SweptSolid', solid ? [solid] : []) ?? '$', str(column.id), '.COLUMN.',
    ]);
    this.contain(storeyRef, ref);
    this.associateMaterial(ref, column.material || DEFAULT_MATERIAL.column);
  }

  beam(beam, placement, storeyRef) {
    const A = [beam.from[0], beam.from[1]];
    const B = [beam.to[0], beam.to[1]];
    const len = d2.dist(A, B);
    if (len < 1e-6) return; // a vertical "beam" has no horizontal axis: skip
    const u = d2.norm(d2.sub(B, A));
    const nv = d2.perp(u);
    const at = this.axis3(this.pt([A[0], A[1], beam.z]), this.dir([u[0], u[1], 0]), this.dir([nv[0], nv[1], 0]));
    const solid = this.extrude(this.rectangle(beam.w, beam.d, 0, 0, 'Beam'), at, [0, 0, 1], len);
    const ref = this.add('IFCBEAM', [
      this.guid('beam', beam.id), '$', str(beam.name || beam.id), '$', '$',
      placement, this.shape('Body', 'SweptSolid', solid ? [solid] : []) ?? '$', str(beam.id), '.BEAM.',
    ]);
    this.contain(storeyRef, ref);
    this.associateMaterial(ref, beam.material || DEFAULT_MATERIAL.beam);
  }

  /** One solid per step: a straight run is a stack of disjoint boxes. */
  stair(stair, placement, storeyRef) {
    const dir = d2.norm(d2.rot([1, 0], stair.dir || 0));
    const nv = d2.perp(dir);
    const base = stair.base || 0;
    const items = [];
    for (let i = 0; i < stair.count; i++) {
      const s0 = stair.tread * i;
      const start = [stair.at[0] + dir[0] * s0, stair.at[1] + dir[1] * s0, base + stair.rise * i];
      const at = this.axis3(this.pt(start), this.dir([dir[0], dir[1], 0]), this.dir([nv[0], nv[1], 0]));
      const solid = this.extrude(this.rectangle(stair.width, stair.rise, 0, stair.rise / 2, 'Step'), at, [0, 0, 1], stair.tread);
      if (solid) items.push(solid);
    }
    const ref = this.add('IFCSTAIR', [
      this.guid('stair', stair.id), '$', str(stair.name || stair.id), '$', '$',
      placement, this.shape('Body', 'SweptSolid', items) ?? '$', str(stair.id), '.STRAIGHT_RUN_STAIR.',
    ]);
    this.contain(storeyRef, ref);
    this.associateMaterial(ref, stair.material || DEFAULT_MATERIAL.stair);
  }

  space(space, placement, storeyRef) {
    const outline = space.outline || [];
    if (outline.length < 3) return;
    const ring = ensureCCW(outline);
    const holes = (space.holes || []).filter((h) => h && h.length >= 3).map(ensureCW);
    const at = this.axis3(this.pt([0, 0, 0]), this.dir([0, 0, 1]), this.dir([1, 0, 0]));
    const solid = this.extrude(this.arbitrary(ring, holes), at, [0, 0, 1], space.height);
    const ref = this.add('IFCSPACE', [
      this.guid('space', space.id), '$', str(space.name || space.id), '$', '$',
      placement, this.shape('Body', 'SweptSolid', solid ? [solid] : []) ?? '$', '$',
      '.ELEMENT.', '.INTERNAL.', '$',
    ]);
    this.contain(storeyRef, ref);
    this.associateMaterial(ref, space.material);
  }

  /**
   * A catalog component is exported as its parts: every generator in
   * components.js emits axis-aligned boxes in the component's own frame, so each
   * one is an extruded rectangle and the instance's rotation rides in the
   * product placement. That is exact, not a bounding box.
   */
  instance(instance, placement, storeyRef) {
    const comp = this.model.doc.components?.[instance.component];
    if (!comp) return;
    let parts = [];
    try {
      parts = buildComponent(comp, instance.params || {}, this.model.doc);
    } catch {
      parts = []; // an unknown generator must not take the whole export down
    }
    const r = ((instance.rot || 0) * Math.PI) / 180;
    const pos = instance.pos || [0, 0, 0];
    const at = this.axis3(
      this.pt([pos[0], pos[1], pos[2] || 0]),
      this.dir([0, 0, 1]),
      this.dir([Math.cos(r), Math.sin(r), 0]),
    );
    const product = this.localPlacement(placement, at);
    const items = [];
    for (const part of parts) {
      const box = boxOf(part);
      if (!box) continue;
      const solid = this.extrude(
        this.rectangle(box.size[0], box.size[1], box.center[0], box.center[1], part.role),
        this.axis3(this.pt([0, 0, box.min[2]]), this.dir([0, 0, 1]), this.dir([1, 0, 0])),
        [0, 0, 1],
        box.size[2],
      );
      if (solid) items.push(solid);
    }
    const ref = this.add('IFCBUILDINGELEMENTPROXY', [
      this.guid('instance', instance.id), '$', str(instance.name || comp.name || instance.id), '$',
      str(comp.id), product, this.shape('Body', 'SweptSolid', items) ?? '$', str(instance.id), '.NOTDEFINED.',
    ]);
    this.contain(storeyRef, ref);
    this.associateMaterial(ref, instance.material || DEFAULT_MATERIAL.instance);
  }

  /**
   * Imported geometry as a faceted brep — the honest representation for a mesh.
   * ponytail: one IfcClosedShell for the whole mesh, so a mesh made of several
   * disjoint shells is exported as one (topology-strict receivers may complain).
   * Upgrade path: split the face graph into connected components and emit one
   * IfcClosedShell per component, as an IfcManifoldSolidBrep per part.
   */
  mesh(mesh, placement, storeyRef) {
    const faces = buildEntity(this.model, mesh).filter((f) => f.pts.length >= 3);
    const items = faces.length ? [this.brep(faces)] : [];
    const ref = this.add('IFCBUILDINGELEMENTPROXY', [
      this.guid('mesh', mesh.id), '$', str(mesh.name || mesh.id), '$', str(mesh.source || 'mesh'),
      placement, this.shape('Body', 'Brep', items) ?? '$', str(mesh.id), '.NOTDEFINED.',
    ]);
    this.contain(storeyRef, ref);
    this.associateMaterial(ref, mesh.material);
  }

  brep(faces) {
    const faceRefs = faces.map((f) => {
      const loop = this.add('IFCPOLYLOOP', [`(${f.pts.map((p) => this.pt(p)).join(',')})`]);
      const bound = this.add('IFCFACEOUTERBOUND', [loop, '.T.']);
      return this.add('IFCFACE', [`(${bound})`]);
    });
    const shell = this.add('IFCCLOSEDSHELL', [`(${faceRefs.join(',')})`]);
    return this.add('IFCFACETEDBREP', [shell]);
  }

  // ----------------------------------------------------------------- render
  render() {
    const project = this.add('IFCPROJECT', [
      this.guid('project', 'project'), '$', str(this.projectName()),
      str(this.model.doc.project?.description || ''), '$', '$', '$',
      `(${this.context()})`, this.units(),
    ]);
    this.spatial(project);
    this.elements();

    const head = [
      'ISO-10303-21;',
      'HEADER;',
      `FILE_DESCRIPTION((${str('ViewDefinition [CoordinationView_V2.0]')}),${str('2;1')});`,
      `FILE_NAME(${str(`${this.projectName()}.ifc`)},${str(this.timestamp())},(${str(this.model.doc.project?.author || '')}),(${str('')}),${str('atelier')},${str('atelier')},${str('')});`,
      `FILE_SCHEMA((${str('IFC4')}));`,
      'ENDSEC;',
      'DATA;',
    ];
    return `${[...head, ...this.lines, 'ENDSEC;', 'END-ISO-10303-21;'].join('\n')}\n`;
  }
}

/** Axis-aligned box around one component part, in the component's own frame. */
function boxOf(part) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const quad of part.faces || []) {
    for (const p of quad) {
      for (let i = 0; i < 3; i++) {
        if (p[i] < min[i]) min[i] = p[i];
        if (p[i] > max[i]) max[i] = p[i];
      }
    }
  }
  if (!Number.isFinite(min[0])) return null;
  const size = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
  if (size.some((s) => !(s > 0))) return null;
  return { min, max, size, center: [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2] };
}

/**
 * Write the model as IFC4.
 * @param {import('../core/model.js').Model} model
 * @param {object} [opts] `level`, `visibleOnly`, `timestamp`
 * @returns {string} an ISO 10303-21 STEP file, ifc4 schema
 */
export function writeIFC(model, opts = {}) {
  return new IfcWriter(model, opts).render();
}

// ---------------------------------------------------------------------------
// Deliberately NOT implemented, and why:
//
//   * IfcSurfaceStyle / colours. A style chain (IfcSurfaceStyleRendering >
//     IfcSurfaceStyle > IfcPresentationStyleAssignment > IfcStyledItem) adds
//     six entities per material and buys nothing for coordination. Materials
//     travel as IfcMaterial, which is what schedules and quantity take-off read.
//     Upgrade path: add one IfcStyledItem per representation item, keyed on the
//     material's colour, when a client renders IFC instead of loading it.
//   * Property sets (IfcPropertySet / IfcElementQuantity). Room areas and wall
//     lengths are re-derivable from the geometry, and a wrong Pset is worse than
//     no Pset. Upgrade path: emit IfcRelDefinesByProperties with Qto_* when a
//     receivers' quantity take-off is the use case.
//   * Door leaf and window frame detail. An IfcDoor's representation is the
//     opening's bounding prism, not the parametric leaf: the leaf geometry lives
//     in components.js and is viewport content, not coordination content.
//     Upgrade path: share the component part extruder that `instance()` uses.
//   * Non-rectangular wall openings, and any solid-vs-solid boolean. That is
//     decision D1 in REVIEW.md — no CSG kernel — and ifcWriter must not invent
//     one. Upgrade path: IfcBooleanClippingResult once a kernel exists.
//   * Mitred wall joints. The exported wall bodies use the builder's butt joints
//     (REVIEW.md item 9); receivers do their own joint clean-up on load.
//   * Grille/grid, IfcAnnotation and drawing geometry. IFC is not the drawing
//     format here — DXF and SVG are.
