// Format writers: IFC4, DXF R12, SVG sheet — and the shared id primitive.
//
// What these tests are for: a writer that is "plausible" is worse than no writer,
// because a consultant loads the file and finds the walls in the wrong place. So
// the assertions are structural and semantic rather than snapshot-y:
//   * every #N reference in the IFC resolves, parentheses balance, and the
//     spatial structure is complete
//   * the number of IfcWallStandardCase equals the number of walls, including a
//     bent wall, and wall placements carry a real rotation
//   * the DXF layer set is exactly the visible tag set and every entity is on a
//     defined layer
//   * the SVG is one sheet with four titled panels, a title block and no
//     non-finite coordinate
//   * every writer is byte-identical across two runs (determinism is a property
//     of the whole repo, not a nicety)
//   * both fixtures: the demo flat, and a deliberately awkward model (sloped
//     slab, circular column, bent wall, slab with two holes, opening on the
//     second segment of that wall) — that combination is where writers break.
//
// Two things are checked by construction rather than by eye: GlobalIds are 22
// characters of the IFC alphabet (stableGuid was returning 86-142 characters
// containing the literal "undefined" before this suite pinned it), and the
// sloped slab's exported swept solid reproduces the volume the model itself
// builds.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { Model } from '../src/core/model.js';
import { buildDemo } from '../src/demo.js';
import { volumeOfEntity } from '../src/core/standards.js';
import { stableGuid } from '../src/formats/common.js';
import { writeIFC } from '../src/formats/ifc.js';
import { writeDXF, readDXF, dxfGroups } from '../src/formats/dxf.js';
import { writeSVG } from '../src/formats/svg.js';
import { PS } from '../src/core/draw.js';

// --------------------------------------------------------------- fixtures
/**
 * The awkward fixture: every shape the writers would quietly get wrong.
 * All tags are document tags, so "one DXF layer per visible tag" stays exact.
 */
function oddModel() {
  const m = Model.create({ name: 'Odd geometry' });
  // Fixed stamp: the IFC header carries the document's creation date, and this
  // fixture must be identical across runs and machines.
  m.doc.project.created = '2026-01-01T00:00:00.000Z';
  m.doc.project.description = 'Stress fixture: sloped slab, round column, bent wall, holed slab.';

  // A wall that turns a corner, with `justify: left` so the path is not the
  // centreline. The second opening sits on the second segment, which is the only
  // way to catch a writer that places one rotation for the whole wall.
  const wall = m.add('wall', {
    path: [[0, 0], [4000, 0], [4000, 3000]], thickness: 200, height: 3000,
    tag: 'A-WALL-EXTR', justify: 'left',
  });
  m.add('opening', { host: wall.id, along: 2000, width: 900, height: 2100, sill: 0, type: 'door', tag: 'A-DOOR', component: 'door-single-900' });
  m.add('opening', { host: wall.id, along: 5200, width: 1200, height: 1500, sill: 900, type: 'window', tag: 'A-GLAZ', component: 'window-fixed-1200' });

  // Sloped slab: a plane section, so the solid is an oblique prism.
  m.add('slab', {
    outline: [[-500, -500], [5000, -500], [5000, 4000], [-500, 4000]],
    thickness: 250, top: 300, tag: 'A-ROOF', slope: { angle: 3, dir: 30, pivot: [1000, 500] },
  });
  // Slab with two holes: the case that broke earCut once already.
  m.add('slab', {
    outline: [[0, 0], [6000, 0], [6000, 5000], [0, 5000]], thickness: 200, top: 0, tag: 'A-FLOR',
    holes: [
      [[1000, 1000], [2000, 1000], [2000, 2000], [1000, 2000]],
      [[3000, 3000], [4500, 3000], [4500, 4200], [3000, 4200]],
    ],
  });

  m.add('column', { at: [6500, 6500], w: 600, d: 600, shape: 'circle', height: 3000, tag: 'S-COLS' });
  m.add('column', { at: [800, 6500], w: 400, d: 400, shape: 'rect', height: 3000, tag: 'S-COLS' });
  m.add('beam', { from: [800, 6500], to: [6500, 6500], z: 2800, w: 200, d: 400, tag: 'S-BEAM' });
  m.add('stair', { at: [8000, 1000], dir: 0, width: 1000, rise: 178, tread: 280, count: 8, tag: 'A-FLOR-STRS' });
  m.add('space', { outline: [[200, 200], [5800, 200], [5800, 4800], [200, 4800]], name: 'Hall', number: '01', program: 'circulation', height: 3000, tag: 'A-AREA' });
  m.add('instance', { component: 'chair', pos: [2000, 2000], rot: 30, tag: 'I-FURN' });
  return m;
}

const FIXTURES = [
  ['demo flat', buildDemo],
  ['awkward model', oddModel],
];

const visibleTags = (m) => m.doc.tags.filter((t) => t.visible !== false).length;

// ------------------------------------------------------------------- helpers
/** All statements as `#id -> {type, args}`. */
function instances(text) {
  const map = new Map();
  for (const line of text.split('\n')) {
    const m = /^#(\d+)= ([A-Z0-9]+)\((.*)\);$/.exec(line);
    if (m) map.set(m[1], { type: m[2], args: m[3] });
  }
  return map;
}

/** Split a STEP argument list on top-level commas. */
function splitArgs(s) {
  const out = [];
  let depth = 0;
  let quote = false;
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      cur += c;
      if (c === "'") {
        if (s[i + 1] === "'") cur += s[++i];
        else quote = false;
      }
      continue;
    }
    if (c === "'") { quote = true; cur += c; continue; }
    if (c === '(') depth++;
    if (c === ')') depth--;
    if (c === ',' && depth === 0) { out.push(cur); cur = ''; continue; }
    cur += c;
  }
  out.push(cur);
  return out;
}

const stripParens = (arg) => (arg ?? '').replace(/^\(/, '').replace(/\)$/, '');
const idsOf = (arg) => stripParens(arg).split(',').filter((x) => x.startsWith('#'));

/** Ratios of an IfcDirection / coordinates of an IfcCartesianPoint. */
function coordsOf(ents, ref) {
  return stripParens(splitArgs(ents.get(ref.replace('#', '')).args)[0]).split(',').map(Number);
}

/** All `#N` references in the file, in order. */
function refsOf(text) {
  return [...text.matchAll(/#(\d+)/g)].map((m) => m[1]);
}

/** Every number in a quoted SVG geometry attribute. */
function svgNumbers(svg) {
  const out = [];
  for (const m of svg.matchAll(/\b(?:points|x|y|x1|y1|x2|y2)="([^"]*)"/g)) {
    for (const tok of m[1].trim().split(/[\s,]+/)) {
      if (tok !== '') out.push(tok);
    }
  }
  return out;
}

/** Section names in order, from the group stream. */
function dxfSections(text) {
  const groups = dxfGroups(text);
  const names = [];
  for (let i = 0; i + 1 < groups.length; i++) {
    if (groups[i].code === 0 && groups[i].value === 'SECTION' && groups[i + 1].code === 2) {
      names.push(groups[i + 1].value);
    }
  }
  return names;
}

// ------------------------------------------- the shared id primitive
// stableGuid() is what every IFC GlobalId is built from. It used to index its
// alphabet with a signed xor, so ~half of the 22 iterations appended the literal
// string "undefined" and ids came out 86-142 characters long. IfcRoot.GlobalId
// must be exactly 22 characters of 0-9A-Za-z_$, so every export was invalid. This
// is that property, pinned.
test('formats/common: stableGuid is a 22-character id in the IFC alphabet', () => {
  const seeds = [
    'wall:W-0001', 'project:project', 'site:site', 'building:building', 'storey:L1',
    'slab:S-0001', 'opening:O-0001', 'instance:I-0001', 'mesh:M-0001', 'space:R-0001',
  ];
  for (const seed of seeds) {
    const id = stableGuid(seed);
    assert.equal(id.length, 22, `stableGuid(${JSON.stringify(seed)}) must be 22 characters, got ${id.length}`);
    assert.match(id, /^[0-9A-Za-z_$]{22}$/, `stableGuid(${JSON.stringify(seed)}) must stay inside the IFC alphabet`);
  }

  // Every id the demo actually asks for.
  const demo = buildDemo();
  for (const e of demo.entities) {
    for (const prefix of ['wall', 'slab', 'opening', 'instance', 'space', 'column', 'beam', 'stair']) {
      assert.match(stableGuid(`${prefix}:${e.id}`), /^[0-9A-Za-z_$]{22}$/);
    }
  }

  // 500 generated seeds, plus determinism and separation.
  const seen = new Set();
  for (let i = 0; i < 500; i++) {
    const id = stableGuid(`generated:${i}`);
    assert.equal(id.length, 22);
    assert.equal(id, stableGuid(`generated:${i}`), 'the same seed must give the same id');
    assert.ok(!seen.has(id), `stableGuid collided on seed ${i}`);
    seen.add(id);
  }

  // A whole naming family, which is how real ids arrive: wall:W-0001 ... W-2000.
  // This is the assertion that catches a mixing step with little entropy: with
  // the low bits of the LCG (its degenerate case) it collides immediately and
  // silently corrupts an IFC, because a duplicate GlobalId is element identity.
  const family = new Set();
  for (let i = 1; i <= 2000; i++) family.add(stableGuid(`wall:W-${String(i).padStart(4, '0')}`));
  assert.equal(family.size, 2000, 'a 2000-entity wall family must produce 2000 distinct ids');

  // Sensitive to every character of the seed, including case.
  assert.notEqual(stableGuid('a'), stableGuid('A'));
  assert.notEqual(stableGuid('wall:W-0001'), stableGuid('wall:W-0002'));
  assert.notEqual(stableGuid('a'), stableGuid('b'));

  // A sample large enough to catch a collapsed output space rather than just a
  // length bug. Measured after the top-bits fix: 100000 distinct out of 100000.
  const wide = new Set();
  for (let i = 0; i < 20000; i++) wide.add(stableGuid(`wide:${i}`));
  assert.equal(wide.size, 20000, 'stableGuid must not collide across 20000 seeds');
});

// ------------------------------------------------------------ determinism
// REVIEW.md: every writer must be byte-stable for the same input. It is a single
// property, so it is one loop over every writer and both fixtures.
test('formats: every writer is byte-identical across two runs', () => {
  const calls = {
    ifc: (m) => writeIFC(m, {}),
    'dxf plan': (m) => writeDXF(m, {}),
    'dxf 3d': (m) => writeDXF(m, { mode: '3d' }),
    'dxf elevation': (m) => writeDXF(m, { kind: 'elevation' }),
    svg: (m) => writeSVG(m, {}),
  };
  for (const [label, make] of FIXTURES) {
    for (const [name, fn] of Object.entries(calls)) {
      const m = make();
      const a = fn(m);
      const b = fn(m);
      assert.equal(typeof a, 'string', `${name} must return a string`);
      assert.equal(a, b, `${label}: ${name} is not deterministic`);
      assert.ok(a.length > 0, `${label}: ${name} produced nothing`);
    }
  }
});

// ------------------------------------------------------------------- IFC
test('formats/ifc: the file is IFC4 SPF from header to terminator', () => {
  for (const [label, make] of FIXTURES) {
    const ifc = writeIFC(make(), {});
    assert.ok(ifc.startsWith('ISO-10303-21;'), `${label}: missing ISO-10303-21; opening`);
    for (const part of ['HEADER;', 'FILE_DESCRIPTION', 'FILE_NAME', 'FILE_SCHEMA', 'ENDSEC;', 'DATA;']) {
      assert.ok(ifc.includes(part), `${label}: IFC header is missing ${part}`);
    }
    assert.match(ifc, /FILE_SCHEMA\(\('IFC4'\)\)/, `${label}: schema must be IFC4`);
    assert.ok(ifc.trimEnd().endsWith('END-ISO-10303-21;'), `${label}: the file must end with END-ISO-10303-21;`);
    // Exactly two ENDSEC blocks: header and data.
    assert.equal((ifc.match(/^ENDSEC;$/gm) || []).length, 2, `${label}: expected one ENDSEC per section`);
  }
});

test('formats/ifc: every #N reference resolves and parentheses balance', () => {
  for (const [label, make] of FIXTURES) {
    const ifc = writeIFC(make(), {});
    const defs = instances(ifc);
    const defined = new Set(defs.keys());
    assert.ok(defined.size > 50, `${label}: implausibly small entity table (${defined.size})`);

    const unresolved = refsOf(ifc).filter((r) => !defined.has(r));
    assert.deepEqual(unresolved.slice(0, 5), [], `${label}: ${unresolved.length} references point at nothing`);

    // Each id is defined exactly once.
    const ids = [...ifc.matchAll(/^#(\d+)=/gm)].map((m) => m[1]);
    assert.equal(new Set(ids).size, ids.length, `${label}: an entity id is defined twice`);

    // Parentheses must balance *outside* string literals: a room called
    // "Kitchen (east)" must not be able to fake a balance.
    const bare = ifc.replace(/'(?:[^']|'')*'/g, "''");
    const opens = (bare.match(/\(/g) || []).length;
    const closes = (bare.match(/\)/g) || []).length;
    assert.equal(opens, closes, `${label}: unbalanced parentheses (${opens} vs ${closes})`);

    // Every statement is terminated, and no line is left dangling.
    for (const line of ifc.split('\n')) {
      if (line.startsWith('#') || line.startsWith('FILE_')) {
        assert.ok(line.endsWith(';'), `${label}: unterminated statement: ${line.slice(0, 60)}`);
      }
    }
    assert.ok(!/undefined|NaN|null/.test(ifc), `${label}: IFC contains undefined/null tokens`);
  }
});

test('formats/ifc: one IfcWallStandardCase per wall, and wall rotations are real', () => {
  for (const [label, make] of FIXTURES) {
    const model = make();
    const ifc = writeIFC(model, {});
    const walls = model.ofKind('wall');
    const wallEntities = (ifc.match(/^#\d+= IFCWALLSTANDARDCASE\(/gm) || []).length;
    assert.equal(wallEntities, walls.length, `${label}: ${wallEntities} IfcWallStandardCase for ${walls.length} walls`);

    // Awkward-model specifics: the bent wall is two segments, so its body is two
    // swept solids, and its openings must land on the right segment.
    if (label === 'awkward model') {
      const ents = instances(ifc);
      const wallLine = [...ents.entries()].find(([, v]) => v.type === 'IFCWALLSTANDARDCASE');
      const [, , , , , , shapeRef] = splitArgs(wallLine[1].args);
      const shape = ents.get(shapeRef.replace('#', ''));
      const repRef = idsOf(splitArgs(shape.args)[2])[0];
      const items = idsOf(splitArgs(ents.get(repRef.replace('#', '')).args)[3]);
      assert.equal(items.length, walls[0].path.length - 1, 'a bent wall is one swept solid per segment');
      for (const item of items) {
        assert.equal(ents.get(item.replace('#', '')).type, 'IFCEXTRUDEDAREASOLID', 'wall bodies are swept solids');
      }
      // Two segments, two distinct local Z axes: the rotation is in the file, not
      // in an assumption that walls run along X and Y only.
      const axes = new Set();
      for (const item of items) {
        const solid = ents.get(item.replace('#', ''));
        const posRef = splitArgs(solid.args)[1];
        const axisRef = splitArgs(ents.get(posRef.replace('#', '')).args)[1];
        axes.add(coordsOf(ents, axisRef).join(','));
      }
      assert.equal(axes.size, walls[0].path.length - 1, `each wall segment needs its own extrusion axis, saw ${[...axes].join(' | ')}`);
    }
  }
});

test('formats/ifc: axis placements are orthonormal and walls are rotated, not axis-locked', () => {
  const model = oddModel();
  const ifc = writeIFC(model, {});
  const ents = instances(ifc);
  const ratios = (ref) => coordsOf(ents, ref);
  const placements = [...ents.values()].filter((v) => v.type === 'IFCAXIS2PLACEMENT3D');
  assert.ok(placements.length > 5, 'the file should contain axis placements');

  for (const p of placements) {
    const [locRef, axisRef, refRef] = splitArgs(p.args);
    assert.ok(locRef.startsWith('#'), 'IfcAxis2Placement3D needs a location');
    if (!axisRef.startsWith('#') || !refRef.startsWith('#')) continue;
    const axis = ratios(axisRef);
    const ref = ratios(refRef);
    const len = (v) => Math.hypot(...v);
    // A receiver rejects a placement whose Axis and RefDirection are not unit
    // vectors at right angles, and the solid would be sheared.
    assert.ok(Math.abs(len(axis) - 1) < 1e-6, `Axis must be a unit vector, got |${axis.join(',')}|=${len(axis)}`);
    assert.ok(Math.abs(len(ref) - 1) < 1e-6, `RefDirection must be a unit vector, got |${ref.join(',')}|=${len(ref)}`);
    const dot = axis[0] * ref[0] + axis[1] * ref[1] + axis[2] * ref[2];
    assert.ok(Math.abs(dot) < 1e-6, `Axis and RefDirection must be orthogonal, dot=${dot}`);
  }

  // The bent wall's two segments must not share one placement.
  const axes = new Set();
  for (const p of placements) {
    const axisRef = splitArgs(p.args)[1];
    if (axisRef.startsWith('#')) axes.add(ratios(axisRef).join(','));
  }
  assert.ok(axes.size >= 3, `expected at least three distinct extrusion axes, saw ${axes.size}`);
});

test('formats/ifc: spatial structure, spaces, openings, fills and materials', () => {
  for (const [label, make] of FIXTURES) {
    const model = make();
    const ifc = writeIFC(model, {});
    const count = (re) => (ifc.match(re) || []).length;

    assert.equal(count(/^#\d+= IFCPROJECT\(/gm), 1, `${label}: exactly one IfcProject`);
    assert.equal(count(/^#\d+= IFCSITE\(/gm), 1, `${label}: exactly one IfcSite`);
    assert.equal(count(/^#\d+= IFCBUILDING\(/gm), 1, `${label}: exactly one IfcBuilding`);
    assert.equal(count(/^#\d+= IFCBUILDINGSTOREY\(/gm), model.doc.levels.length, `${label}: one IfcBuildingStorey per level`);
    assert.ok(count(/^#\d+= IFCRELAGGREGATES\(/gm) >= 3, `${label}: project > site > building > storeys must be linked`);
    assert.ok(count(/^#\d+= IFCRELCONTAINEDINSPATIALSTRUCTURE\(/gm) >= 1, `${label}: products must be contained in a storey`);
    assert.ok(count(/^#\d+= IFCOPENINGELEMENT\(/gm) >= 1, `${label}: openings must be exported as voids`);
    assert.ok(count(/^#\d+= IFCRELVOIDSELEMENT\(/gm) >= 1, `${label}: every void must be related to its host`);
    assert.ok(count(/^#\d+= IFCRELASSOCIATESMATERIAL\(/gm) >= 1, `${label}: elements must carry a material`);
    assert.ok(count(/^#\d+= IFCMATERIAL\(/gm) >= 1, `${label}: the material table must be exported`);
    assert.equal(count(/^#\d+= IFCUNITASSIGNMENT\(/gm), 1, `${label}: one unit assignment`);
    assert.ok(/IFCSIUNIT\(\*,\.LENGTHUNIT\.,\.MILLI\.,\.METRE\.\)/.test(ifc), `${label}: lengths are millimetres`);
    assert.ok(/IFCSIUNIT\(\*,\.PLANEANGLEUNIT\.,\$,\.RADIAN\.\)/.test(ifc), `${label}: angles are radians`);
    assert.equal(count(/^#\d+= IFCGEOMETRICREPRESENTATIONCONTEXT\(/gm), 1, `${label}: one representation context`);

    // Every product points at its storey exactly once.
    const ents = instances(ifc);
    const storeys = [...ents.entries()].filter(([, v]) => v.type === 'IFCBUILDINGSTOREY').map(([id]) => `#${id}`);
    const contained = new Set();
    for (const [, v] of ents) {
      if (v.type !== 'IFCRELCONTAINEDINSPATIALSTRUCTURE') continue;
      const args = splitArgs(v.args);
      assert.ok(storeys.includes(args[5]), `${label}: containment references a real storey`);
      for (const id of idsOf(args[4])) {
        assert.ok(!contained.has(id), `${label}: ${id} is contained in two storeys`);
        contained.add(id);
      }
    }
    for (const [id, v] of ents) {
      if (!['IFCWALLSTANDARDCASE', 'IFCSLAB', 'IFCCOLUMN', 'IFCBEAM', 'IFCSTAIR', 'IFCSPACE', 'IFCBUILDINGELEMENTPROXY'].includes(v.type)) continue;
      assert.ok(contained.has(`#${id}`), `${label}: product ${id} (${v.type}) is not contained in a storey`);
    }

    // Doors and windows fill their openings, and nothing else does.
    const fills = [...ents.values()].filter((v) => v.type === 'IFCRELFILLSELEMENT');
    const doorLike = [...ents.values()].filter((v) => v.type === 'IFCDOOR' || v.type === 'IFCWINDOW');
    assert.equal(fills.length, doorLike.length, `${label}: every door/window must fill exactly one opening`);
    const modelDoors = model.ofKind('opening').filter((o) => o.type === 'door' || o.type === 'window').length;
    assert.equal(doorLike.length, modelDoors, `${label}: ${doorLike.length} IfcDoor/IfcWindow for ${modelDoors} door/window openings`);

    // Spaces are exported with a footprint and a containment.
    const spaces = model.ofKind('space').length;
    assert.equal(count(/^#\d+= IFCSPACE\(/gm), spaces, `${label}: one IfcSpace per room`);
    // Slab holes become voids on their slab.
    const holeCount = model.ofKind('slab').reduce((n, s) => n + (s.holes || []).length, 0);
    assert.equal(count(/^#\d+= IFCRELVOIDSELEMENT\(/gm), count(/^#\d+= IFCOPENINGELEMENT\(/gm), `${label}: every opening is used by exactly one void relation`);
    if (label === 'awkward model') {
      assert.equal(count(/^#\d+= IFCOPENINGELEMENT\(/gm), model.ofKind('opening').length + holeCount, 'wall openings plus slab holes');
    }
  }
});

test('formats/ifc: every GlobalId is 22 characters of the IFC alphabet', () => {
  const ROOTS = /^#\d+= (IFC(?:PROJECT|SITE|BUILDING|BUILDINGSTOREY|WALLSTANDARDCASE|SLAB|COLUMN|BEAM|STAIR|SPACE|OPENINGELEMENT|DOOR|WINDOW|BUILDINGELEMENTPROXY|MEMBER|REL[A-Z]+))\((.*)\);$/;
  for (const [label, make] of FIXTURES) {
    const ifc = writeIFC(make(), {});
    const ids = new Set();
    let checked = 0;
    for (const line of ifc.split('\n')) {
      const m = ROOTS.exec(line);
      if (!m) continue;
      const gid = splitArgs(m[2])[0];
      assert.match(gid, /^'[0-9A-Za-z_$]{22}'$/, `${label}: bad GlobalId on ${m[1]}: ${gid}`);
      ids.add(gid);
      checked++;
    }
    assert.ok(checked > 20, `${label}: expected many GlobalIds, checked ${checked}`);
    assert.equal(ids.size, checked, `${label}: GlobalIds must be unique`);
  }
});

test('formats/ifc: the sloped slab sweeps to the volume the model itself builds', () => {
  const model = Model.create({ name: 'slope' });
  model.doc.project.created = '2026-01-01T00:00:00.000Z';
  const slab = model.add('slab', {
    outline: [[0, 0], [4000, 0], [4000, 3000], [0, 3000]], thickness: 250, top: 200,
    tag: 'A-ROOF', slope: { angle: 5, dir: 30, pivot: [1000, 500] },
  });
  const ifc = writeIFC(model, {});
  const ents = instances(ifc);
  const solid = [...ents.entries()].find(([, v]) => v.type === 'IFCEXTRUDEDAREASOLID');
  assert.ok(solid, 'the sloped slab must export a swept solid');

  const [profRef, posRef, dirRef, depthArg] = splitArgs(solid[1].args);
  const [locRef, axisRef, refRef] = splitArgs(ents.get(posRef.replace('#', '')).args);
  const point = coordsOf(ents, locRef);
  const axis = coordsOf(ents, axisRef); // local Z
  const ref = coordsOf(ents, refRef);   // local X
  const w = [
    axis[1] * ref[2] - axis[2] * ref[1],
    axis[2] * ref[0] - axis[0] * ref[2],
    axis[0] * ref[1] - axis[1] * ref[0],
  ]; // local Y = Z x X

  const curveRef = idsOf(splitArgs(ents.get(profRef.replace('#', '')).args)[2])[0];
  const profile = idsOf(splitArgs(ents.get(curveRef.replace('#', '')).args)[0]).map((r) => coordsOf(ents, r));
  assert.ok(profile.length >= 4, 'the slab profile must be a closed ring');
  const world = profile.map((p) => [
    point[0] + ref[0] * p[0] + w[0] * p[1],
    point[1] + ref[1] * p[0] + w[1] * p[1],
    point[2] + ref[2] * p[0] + w[2] * p[1],
  ]);
  // Area vector of the (planar) base ring; a prism's volume is |A . generator|.
  const area = [0, 0, 0];
  for (let i = 0; i < world.length; i++) {
    const a = world[i];
    const b = world[(i + 1) % world.length];
    area[0] += (a[1] * b[2] - a[2] * b[1]) / 2;
    area[1] += (a[2] * b[0] - a[0] * b[2]) / 2;
    area[2] += (a[0] * b[1] - a[1] * b[0]) / 2;
  }
  const local = coordsOf(ents, dirRef);
  const depth = Number(depthArg);
  const generator = [
    (ref[0] * local[0] + w[0] * local[1] + axis[0] * local[2]) * depth,
    (ref[1] * local[0] + w[1] * local[1] + axis[1] * local[2]) * depth,
    (ref[2] * local[0] + w[2] * local[1] + axis[2] * local[2]) * depth,
  ];
  const volume = Math.abs(area[0] * generator[0] + area[1] * generator[1] + area[2] * generator[2]) / 1e9;
  const built = volumeOfEntity(model, slab);
  assert.ok(built > 2.9 && built < 3.1, `fixture sanity: the slab is ${built} m3`);
  // 1e-5 relative: the writer rounds STEP reals to six decimals, which on a
  // 4 m slab is a couple of microns, not a misplaced solid.
  assert.ok(Math.abs(volume - built) / built < 1e-5, `IFC volume ${volume} m3 vs built ${built} m3`);
});

// ------------------------------------------------------------------- DXF
test('formats/dxf: R12 structure — HEADER, TABLES, LAYER, ENTITIES, EOF', () => {
  for (const [label, make] of FIXTURES) {
    const dxf = writeDXF(make(), {});
    assert.deepEqual(dxfSections(dxf), ['HEADER', 'TABLES', 'ENTITIES'], `${label}: sections`);
    assert.match(dxf, /\n0\nEOF\n$/, `${label}: the file must end with the EOF record`);

    const groups = dxfGroups(dxf);
    assert.equal(groups[0].code, 0);
    assert.equal(groups[0].value, 'SECTION');
    // $ACADVER must say R12, $INSUNITS must say millimetres.
    const acadver = groups.findIndex((g) => g.code === 9 && g.value === '$ACADVER');
    assert.equal(groups[acadver + 1].value, 'AC1009', `${label}: $ACADVER must be AC1009 (R12)`);
    const insunits = groups.findIndex((g) => g.code === 9 && g.value === '$INSUNITS');
    assert.equal(groups[insunits + 1].value, '4', `${label}: $INSUNITS must be 4 (millimetres)`);
    for (const v of ['$EXTMIN', '$EXTMAX']) {
      const at = groups.findIndex((g) => g.code === 9 && g.value === v);
      assert.ok(at > 0, `${label}: ${v} must be in the header`);
      for (const off of [1, 2, 3]) {
        if (groups[at + off].code === 9) break;
        assert.ok(Number.isFinite(Number(groups[at + off].value)), `${label}: ${v} must be finite`);
      }
    }
    // Both tables a reader needs to resolve a layer.
    const tables = groups.filter((g) => g.code === 2).map((g) => g.value);
    assert.ok(tables.includes('LAYER') && tables.includes('LTYPE'), `${label}: LAYER and LTYPE tables`);
    assert.ok(!/LWPOLYLINE/.test(dxf), `${label}: R12 has no LWPOLYLINE`);

    // Handles are object ids: they must be unique, gapless, and $HANDSEED must
    // advertise the next free one. A seed below a handle already in use makes a
    // reader hand out a duplicate id, and the first draft of this writer did
    // exactly that — the check is what found it.
    const seedAt = groups.findIndex((g) => g.code === 9 && g.value === '$HANDSEED');
    assert.ok(seedAt > 0, `${label}: $HANDSEED must be in the header`);
    const seed = parseInt(groups[seedAt + 1].value, 16);
    const handles = [];
    groups.forEach((g, i) => {
      if (g.code === 5 && i !== seedAt + 1) handles.push(parseInt(g.value, 16));
    });
    assert.ok(handles.length > 50, `${label}: expected entity handles`);
    assert.equal(new Set(handles).size, handles.length, `${label}: duplicate DXF handles`);
    assert.equal(Math.max(...handles), handles.length, `${label}: handles must run 1..N without gaps`);
    assert.ok(Number.isFinite(seed) && seed > Math.max(...handles), `${label}: $HANDSEED must be above every handle`);
  }
});

test('formats/dxf: the layer table is exactly the visible tag set, and nothing floats', () => {
  for (const [label, make] of FIXTURES) {
    const model = make();
    const dxf = writeDXF(model, {});
    const read = readDXF(dxf);
    const expected = model.doc.tags.filter((t) => t.visible !== false).length;
    assert.equal(read.layers.length, expected, `${label}: one LAYER per visible tag`);
    assert.equal(read.units, 4, `${label}: the reader must see millimetres`);

    // Independent count from the raw group stream, not from readDXF.
    const rows = dxfGroups(dxf).filter((g) => g.code === 0 && g.value === 'LAYER').length;
    assert.equal(rows, expected, `${label}: LAYER records in TABLES`);

    const names = new Set(read.layers.map((l) => l.name));
    assert.equal(names.size, expected, `${label}: layer names must be unique`);
    assert.ok([...names].every((n) => typeof n === 'string' && n.length > 0));
    assert.ok(read.entities.length > 10, `${label}: a drawing with no entities is not a drawing`);
    for (const e of read.entities) {
      assert.ok(names.has(e.layer), `${label}: ${e.type} on undefined layer ${e.layer}`);
      assert.ok(typeof e.layer === 'string' && e.layer.length < 32);
    }

    // Every coordinate in ENTITIES is finite.
    const groups = dxfGroups(dxf);
    const start = groups.findIndex((g) => g.code === 2 && g.value === 'ENTITIES');
    const coords = groups.slice(start).filter((g) => [10, 11, 12, 13, 20, 21, 22, 23, 30, 31, 32, 33].includes(g.code));
    assert.ok(coords.length > 30, `${label}: expected plenty of coordinates`);
    for (const g of coords) {
      assert.ok(Number.isFinite(Number(g.value)), `${label}: coordinate ${g.code} is ${g.value}`);
    }
  }
});

test('formats/dxf: 3D mode adds a 3DFACE per facet and keeps the plan linework', () => {
  for (const [label, make] of FIXTURES) {
    const model = make();
    const plan = readDXF(writeDXF(model, {}));
    const three = readDXF(writeDXF(model, { mode: '3d' }));
    const faces = three.entities.filter((e) => e.type === '3DFACE');
    assert.ok(faces.length > 50, `${label}: expected many 3DFACEs, got ${faces.length}`);
    for (const f of faces) {
      assert.equal(f.points.length, 4, `${label}: R12 3DFACE has four corners`);
      for (const p of f.points) {
        assert.ok(p.every((v) => Number.isFinite(v)), `${label}: 3DFACE coordinate is not finite`);
      }
    }
    // The plan linework is still there, on the same layers.
    assert.equal(three.entities.filter((e) => e.type === 'LINE').length, plan.entities.filter((e) => e.type === 'LINE').length, `${label}: 3D mode keeps the plan lines`);
    assert.equal(three.layers.length, plan.layers.length, `${label}: 3D mode keeps the tag layers`);
  }
});

test('formats/dxf: elevation and section kinds are honoured, and the reader round-trips', () => {
  const model = oddModel();
  const elevation = readDXF(writeDXF(model, { kind: 'elevation', dir: 'south' }));
  const section = readDXF(writeDXF(model, { kind: 'section', axis: 'x', offset: 2000 }));
  const plan = readDXF(writeDXF(model, {}));
  assert.ok(elevation.entities.length > 10, 'an elevation must draw something');
  assert.ok(section.entities.length > 10, 'a section must draw something');
  assert.notEqual(elevation.entities.length, section.entities.length, 'the two views must not be the same drawing');
  assert.ok(plan.entities.every((e) => e.layer), 'every plan entity keeps its layer');

  // A polyline survives the round trip with its vertices and its closed flag.
  const closed = plan.entities.find((e) => e.type === 'POLYLINE' && e.closed);
  assert.ok(closed, 'the plan should contain a closed polyline');
  assert.ok(closed.points.length >= 3);
  const reopened = readDXF(writeDXF(model, {})).entities.find((e) => e.type === 'POLYLINE' && e.closed);
  assert.deepEqual(reopened.points, closed.points, 'the reader must return the writer\'s vertices');

  const unsupported = new Set([...plan.unsupported, ...section.unsupported, ...elevation.unsupported]);
  assert.deepEqual([...unsupported], [], 'our own files must contain no unsupported records');
});

test('formats/dxf: a hidden tag leaves the layer table and the drawing', () => {
  const model = buildDemo();
  const full = readDXF(writeDXF(model, {}));
  const tag = model.doc.tags.find((t) => t.id === 'I-FURN');
  tag.visible = false;
  const hidden = readDXF(writeDXF(model, {}));
  assert.equal(hidden.layers.length, full.layers.length - 1, 'a hidden tag must lose its layer');
  assert.ok(!hidden.layers.some((l) => l.name === 'I-FURN'));
  assert.ok(hidden.entities.length < full.entities.length, 'a hidden tag must lose its geometry');
  assert.ok(!hidden.entities.some((e) => e.layer === 'I-FURN'));
  // visibleOnly:false keeps it, so the switch is real and not an accident.
  const all = readDXF(writeDXF(model, { visibleOnly: false }));
  assert.ok(all.layers.some((l) => l.name === 'I-FURN'), 'visibleOnly:false must keep hidden tags');
});

// ------------------------------------------------------------------- SVG
test('formats/svg: one sheet with four titled panels and a title block', () => {
  for (const [label, make] of FIXTURES) {
    const model = make();
    const svg = writeSVG(model, {});
    assert.ok(svg.startsWith('<svg'), `${label}: an agent parses this as a string, so no XML prolog`);
    assert.ok(svg.includes('viewBox="0 0 420 297"'), `${label}: A3 viewBox`);
    assert.ok(svg.includes('width="420mm"') && svg.includes('height="297mm"'), `${label}: A3 media size`);
    assert.ok(svg.includes('id="titleblock"'), `${label}: a title block is required`);
    assert.ok(svg.includes(model.doc.project.name), `${label}: the title block names the project`);
    assert.ok(/<g id="view-plan"[^>]*data-kind="plan"/.test(svg), `${label}: a plan panel`);
    assert.ok(/<g id="view-elevation-[a-z]+"[^>]*data-kind="elevation"/.test(svg), `${label}: an elevation panel`);
    assert.ok(/<g id="view-section"[^>]*data-kind="section"/.test(svg), `${label}: a section panel`);
    assert.equal((svg.match(/id="view-elevation-/g) || []).length, 2, `${label}: two elevations`);
    assert.equal((svg.match(/<g id="view-/g) || []).length, 4, `${label}: four panels`);
    assert.ok(svg.trimEnd().endsWith('</svg>'));

    // No non-finite coordinate anywhere, and no leftover template garbage.
    const tokens = svgNumbers(svg);
    assert.ok(tokens.length > 500, `${label}: expected a lot of geometry, got ${tokens.length} coordinates`);
    const bad = tokens.filter((t) => !Number.isFinite(Number(t)));
    assert.deepEqual(bad.slice(0, 5), [], `${label}: non-finite SVG coordinates`);
    assert.ok(!/undefined|NaN|Infinity|null/.test(svg), `${label}: SVG contains undefined/NaN/null`);
    // The 2x2 sheet must not have panels overlapping the title block.
    const panels = [...svg.matchAll(/<rect x="([\d.-]+)" y="([\d.-]+)" width="([\d.-]+)" height="([\d.-]+)"/g)]
      .map((m) => m.slice(1).map(Number));
    for (const [, y, , h] of panels) assert.ok(y + h <= 297, `${label}: a panel runs off the sheet`);
  }
});

test('formats/svg: paper, scale and level come from opts', () => {
  const model = oddModel();
  const a2 = writeSVG(model, { paper: 'A2' });
  assert.ok(a2.includes('viewBox="0 0 594 420"'), 'A2 must use its own paper size');
  assert.ok(a2.includes('data-paper="A2"'));

  // A scale that fits is used exactly; one that does not is reduced and stated.
  const small = writeSVG(model, { paper: 'A0', scale: 1 / 500 });
  assert.ok(small.includes('data-scale="1:500"'), 'the requested scale must be honoured when it fits');
  const tight = writeSVG(model, { paper: 'A4', scale: 1 / 20 });
  const stated = Number((tight.match(/data-scale="1:(\d+)"/) || [])[1]);
  assert.ok(stated > 20, `a drawing too big for the sheet must be shrunk and say so, got 1:${stated}`);

  // The plan panel follows `level`, and an unknown level is not silently Level 1.
  const two = oddModel();
  two.doc.levels.push({ id: 'L2', name: 'Upper floor', elevation: 3000, height: 2700 });
  const upper = writeSVG(two, { level: 'L2' });
  assert.ok(upper.includes('Upper floor'), 'the panel title must name the selected storey');
  assert.ok(!upper.includes('Level 1 @'), 'the plan must be the selected storey, not the first one');

  // Every paper size the writer claims to know.
  for (const name of Object.keys(PS)) {
    const svg = writeSVG(model, { paper: name });
    assert.ok(svg.includes(`data-paper="${name}"`), `${name} must be supported`);
  }
});
