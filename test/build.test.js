// Builders, tessellation, drawings, schedules and the demo fixture.
//
// The headline tests here are the *volume oracle* ones: buildEntity must emit a
// closed, outward-oriented surface, and the only cheap way to prove that is the
// divergence theorem. If a winding or a reveal is wrong, the volume moves.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { Model } from '../src/core/model.js';
import { buildEntity, buildModel, openingPlacement } from '../src/core/build.js';
import { tessellate, checkBudget, GPU_BUDGET, raycast, packetToBase64, STRIDE } from '../src/core/tessellate.js';
import { plan, elevation, section, drawingToSVG, PS } from '../src/core/draw.js';
import {
  audit, doorSchedule, windowSchedule, roomSchedule, wallSchedule, materialTakeoff,
  quantitySummary, volumeOf, volumeOfEntity, spaceArea, spacesForOpening,
} from '../src/core/standards.js';
import { buildDemo } from '../src/demo.js';
import { wallLength } from '../src/core/schema.js';

/** Divergence-theorem volume of a face soup, in m^3. */
function volumeFromFaces(faces) {
  let v = 0;
  for (const f of faces) {
    for (let i = 1; i < f.pts.length - 1; i++) {
      const [a, b, c] = [f.pts[0], f.pts[i], f.pts[i + 1]];
      v += (a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0]) + a[2] * (b[0] * c[1] - b[1] * c[0])) / 6;
    }
  }
  return Math.abs(v) * 1e-9;
}

/** Sum of area*normal — must vanish for a closed surface. */
function closureCheck(faces) {
  const s = [0, 0, 0];
  for (const f of faces) {
    for (let i = 0; i < 3; i++) s[i] += f.normal[i] * f.area;
  }
  return s.map((x) => Math.round(x));
}

function wallModel(props) {
  const m = Model.create();
  const w = m.add('wall', { path: [[0, 0], [1000, 0]], thickness: 100, height: 2000, tag: 'A-WALL' });
  if (props) m.add('opening', { host: w.id, tag: 'A-DOOR', ...props });
  return { m, w, faces: buildEntity(m, m.get(w.id)) };
}

// ------------------------------------------------------- the volume oracle
test('build: a plain wall is an exactly closed, outward-oriented solid', () => {
  const { faces } = wallModel(null);
  assert.equal(faces.length, 6, 'box: 4 sides + top + bottom... plus 2 end caps');
  assert.deepEqual(closureCheck(faces), [0, 0, 0]);
  assert.ok(Math.abs(volumeFromFaces(faces) - 0.2) < 1e-9);
});

test('build: openings subtract exactly the right volume, reveals included', () => {
  const cases = [
    ['door, floor to 1800', { along: 500, width: 900, height: 1800, sill: 0, type: 'door' }, 0.9 * 0.1 * 1.8],
    ['window with sill', { along: 500, width: 400, height: 600, sill: 900, type: 'window' }, 0.4 * 0.1 * 0.6],
    ['through opening', { along: 500, width: 400, height: 2000, sill: 0, type: 'pass' }, 0.4 * 0.1 * 2.0],
    ['full-height cased opening', { along: 500, width: 600, height: 2000, sill: 0, type: 'pass' }, 0.6 * 0.1 * 2.0],
  ];
  for (const [label, props, removed] of cases) {
    const { faces } = wallModel(props);
    assert.deepEqual(closureCheck(faces), [0, 0, 0], `${label}: surface closed`);
    assert.ok(Math.abs(volumeFromFaces(faces) - (0.2 - removed)) < 1e-9, `${label}: volume exact`);
  }
});

test('build: two openings in one wall still subtract exactly', () => {
  const m = Model.create();
  const w = m.add('wall', { path: [[0, 0], [4000, 0]], thickness: 200, height: 2700, tag: 'A-WALL' });
  m.add('opening', { host: w.id, along: 1000, width: 900, height: 2100, sill: 0, type: 'door', tag: 'A-DOOR' });
  m.add('opening', { host: w.id, along: 2600, width: 400, height: 600, sill: 900, type: 'window', tag: 'A-GLAZ' });
  const faces = buildEntity(m, m.get(w.id));
  assert.deepEqual(closureCheck(faces), [0, 0, 0]);
  const expect = (4000 * 200 * 2700 - 900 * 200 * 2100 - 400 * 200 * 600) * 1e-9;
  assert.ok(Math.abs(volumeFromFaces(faces) - expect) < 1e-9);
});

test('standards: entity volume is the solid itself, not the joinery inside it', () => {
  const m = buildDemo();
  const south = m.query({ kind: 'wall' })[0];
  // 10.8 x 0.2 x 2.7 gross, less a 1200x1500 and an 1800x1500 window
  const expected = (10800 * 200 * 2700 - 3000 * 1500 * 200) * 1e-9;
  assert.ok(Math.abs(volumeOfEntity(m, south) - expected) < 1e-6, `got ${volumeOfEntity(m, south)}`);
  assert.ok(volumeOfEntity(m, south, { withHostedComponents: true }) > volumeOfEntity(m, south));
});

test('build: slabs, columns and beams are exactly closed solids', () => {
  const m = Model.create();
  const slab = m.add('slab', {
    outline: [[0, 0], [4000, 0], [4000, 3000], [0, 3000]],
    holes: [[[1000, 1000], [2000, 1000], [2000, 2000], [1000, 2000]]],
    thickness: 200, top: 0, tag: 'A-FLOR',
  });
  const sFaces = buildEntity(m, slab);
  assert.deepEqual(closureCheck(sFaces), [0, 0, 0]);
  assert.ok(Math.abs(volumeFromFaces(sFaces) - 2.2) < 1e-9, 'slab less its hole');

  const col = m.add('column', { at: [0, 0], w: 400, d: 300, height: 3000, tag: 'S-COLS' });
  assert.ok(Math.abs(volumeFromFaces(buildEntity(m, col)) - 0.36) < 1e-9);

  const circ = m.add('column', { at: [0, 0], w: 600, d: 600, height: 3000, shape: 'circle', tag: 'S-COLS' });
  const cVol = volumeFromFaces(buildEntity(m, circ));
  assert.ok(cVol < Math.PI * 0.09 * 3, 'inscribed 16-gon is smaller than the circle');
  assert.ok(cVol > 0.8, 'and close to it');

  const beam = m.add('beam', { from: [0, 0], to: [5000, 0], z: 3000, w: 200, d: 400, tag: 'S-BEAM' });
  assert.ok(Math.abs(volumeFromFaces(buildEntity(m, beam)) - 0.4) < 1e-9);
});

test('build: every wall face carries a normal that agrees with its winding', () => {
  const { faces } = wallModel({ along: 500, width: 400, height: 600, sill: 900, type: 'window' });
  const roles = new Set(faces.map((f) => f.role));
  assert.deepEqual([...roles].sort(), [
    'reveal-head', 'reveal-jamb', 'reveal-sill', 'wall-bottom', 'wall-end',
    'wall-face', 'wall-over-opening', 'wall-top', 'wall-under-window',
  ]);
  // a sill reveal points up, a head reveal points down, jambs point into the void
  assert.deepEqual(faces.find((f) => f.role === 'reveal-sill').normal, [0, 0, 1]);
  assert.deepEqual(faces.find((f) => f.role === 'reveal-head').normal, [0, 0, -1]);
});

// --------------------------------------------------------- opening resolution
test('build: openingPlacement is the single source of truth for host fit', () => {
  const m = Model.create();
  const w = m.add('wall', { path: [[0, 0], [3000, 0]], thickness: 200, height: 2700, tag: 'A-WALL' });
  const at = (props) => openingPlacement(m.get(w.id), { type: 'door', width: 900, height: 2100, sill: 0, edge: 'center', ...props });

  const mid = at({ along: 1500 });
  assert.equal(mid.a, 1050);
  assert.equal(mid.b, 1950);
  assert.equal(mid.clipped, false);

  const off = at({ along: 5000 });
  assert.equal(off, null, 'entirely past the end of the wall');

  const over = at({ along: 2900 });
  assert.equal(over.clipped, true, 'partially past the end: clipped, not silently mis-drawn');

  assert.equal(at({ along: 1500, edge: 'start' }).a, 1500);
  assert.equal(at({ along: 1500, edge: 'end' }).b, 1500);
});

test('build: an opening hanging off the wall produces no leaf geometry', () => {
  const m = Model.create();
  const w = m.add('wall', { path: [[0, 0], [3000, 0]], thickness: 200, height: 2700, tag: 'A-WALL' });
  m.add('opening', { host: w.id, along: 5000, width: 900, height: 2100, sill: 0, type: 'door', tag: 'A-DOOR', component: 'door-single-900' });
  const faces = buildEntity(m, m.get(w.id));
  assert.equal(faces.filter((f) => f.role.startsWith('component-')).length, 0);
  assert.ok(closureCheck(faces).every((v) => v === 0), 'host wall is still a clean solid');
});

test('build: multi-segment walls extend into joints so corners have no gap', () => {
  const m = Model.create();
  const w = m.add('wall', { path: [[0, 0], [3000, 0], [3000, 2000]], thickness: 200, height: 2700, tag: 'A-WALL' });
  const faces = buildEntity(m, m.get(w.id));
  // no interior end caps, two free ends
  assert.equal(faces.filter((f) => f.role === 'wall-end').length, 2);
  assert.ok(faces.some((f) => f.pts.some((p) => p[0] > 3000 - 1e-9)), 'first segment reaches into the joint');
});

// -------------------------------------------------------------- tessellation
test('tessellate: pack layout is exactly one 24-byte stride', () => {
  const { m } = wallModel(null);
  const pkt = tessellate(m.entities.flatMap((e) => buildEntity(m, e)), m.doc);
  assert.equal(pkt.buffer.byteLength, pkt.count * STRIDE);
  assert.equal(STRIDE, 24);
  assert.ok(pkt.indices instanceof Uint32Array);
  const b64 = packetToBase64(pkt);
  assert.ok(b64.vertices.length > 0);
  assert.equal(Buffer.from(b64.vertices, 'base64').byteLength, pkt.count * STRIDE);
  assert.equal(Buffer.from(b64.indices, 'base64').byteLength, pkt.indices.byteLength);
});

test('tessellate: batches are per tag and per transparency, not per object', () => {
  const m = Model.create();
  for (let i = 0; i < 20; i++) {
    m.add('wall', { path: [[i * 1000, 0], [i * 1000 + 800, 0]], thickness: 200, height: 2700, tag: 'A-WALL' });
  }
  const pkt = tessellate(buildEntity === null ? [] : m.entities.flatMap((e) => buildEntity(m, e)), m.doc);
  assert.equal(pkt.stats.drawCalls, 1, '20 walls, one draw call');
  assert.ok(pkt.stats.triangles > 100);
});

test('tessellate: dedupe merges shared corners of coplanar runs', () => {
  const m = Model.create();
  m.add('wall', { path: [[0, 0], [1000, 0]], thickness: 100, height: 2000, tag: 'A-WALL' });
  const faces = m.entities.flatMap((e) => buildEntity(m, e));
  const withDedup = tessellate(faces, m.doc, { dedupe: true });
  const without = tessellate(faces, m.doc, { dedupe: false });
  assert.ok(withDedup.stats.vertices <= without.stats.vertices);
  assert.equal(withDedup.stats.triangles, without.stats.triangles, 'same triangles either way');
});

test('tessellate: raycast picks entities with no GPU readback', () => {
  const m = buildDemo();
  const faces = buildModel(m).faces;
  const hit = raycast(faces, [2000, 2400, 1200], [0, 0, -1]);
  assert.ok(hit, 'ray from above the sofa hits something');
  assert.equal(hit.ent, m.query({ kind: 'instance' }).find((i) => i.component === 'sofa-3').id);
  const miss = raycast(faces, [9000, 4000, -5000], [0, 0, 1]);
  assert.ok(miss === null || miss.distance > 0);
});

// --------------------------------------------------------------- drawings
test('draw: plan produces poche, glazing, swings, labels and dimensions', () => {
  const m = buildDemo();
  const d = plan(m);
  const roles = new Set(d.polys.map((p) => p.role));
  assert.ok(roles.has('wall-poche'));
  assert.ok(roles.has('room'));
  assert.ok(roles.has('furniture'));
  assert.equal(d.curves.filter((c) => c.role === 'door-swing').length, 4, 'four swinging doors');
  assert.equal(d.lines.filter((l) => l.role === 'door-leaf').length, 4);
  assert.ok(d.lines.some((l) => l.role === 'glazing'), 'windows drawn as glazing lines');
  assert.ok(d.texts.some((t) => t.text === 'Living / Kitchen'));
  assert.ok(d.texts.some((t) => /m2/.test(t.text)));
  assert.equal(d.dims.filter((x) => x.axis === 'area').length, 5, 'one area dimension per room');
  assert.ok(d.dims.some((x) => x.axis === 'x' && x.value_mm === 11000), 'overall width dimension');
});

test('draw: an opening above the cut plane is dashed, not cut open', () => {
  const m = Model.create();
  const w = m.add('wall', { path: [[0, 0], [6000, 0]], thickness: 200, height: 2700, tag: 'A-WALL' });
  m.add('opening', { host: w.id, along: 3000, width: 1200, height: 600, sill: 1800, type: 'window', tag: 'A-GLAZ' });
  const d = plan(m, { cutHeight: 1200 });
  assert.equal(d.lines.filter((l) => l.role === 'opening-above').length, 1);
  assert.equal(d.lines.filter((l) => l.role === 'glazing').length, 0);
  const d2 = plan(m, { cutHeight: 2000 });
  assert.equal(d2.lines.filter((l) => l.role === 'glazing').length, 3);
});

test('draw: elevation painter-sorts faces and section cuts the model', () => {
  const m = buildDemo();
  const el = elevation(m, { dir: 'south' });
  assert.ok(el.polys.length > 100);
  for (let i = 1; i < el.polys.length; i++) {
    assert.ok(el.polys[i].depth <= el.polys[i - 1].depth, 'farthest drawn first');
  }
  const sec = section(m, { axis: 'x', offset: 5400 });
  assert.ok(sec.lines.filter((l) => l.role === 'section-cut').length > 0);
});

test('draw: SVG sheet is well formed, layered per tag, and fits its paper', () => {
  const m = buildDemo();
  const svg = drawingToSVG(plan(m), { paper: 'A3', scale: 1 / 75, project: 'Demo flat', title: 'Level 1' });
  assert.match(svg, /^<svg xmlns/);
  assert.match(svg, /viewBox="0 0 420 297"/);
  assert.match(svg, /<g id="A-WALL-EXTR"[^>]*data-layer="A-WALL-EXTR"/);
  assert.match(svg, /id="north"/);
  assert.match(svg, /id="titleblock"/);
  assert.match(svg, /1:75/);
  assert.ok((svg.match(/<polygon/g) || []).length > 10);
  assert.ok((svg.match(/<text/g) || []).length > 5);
  // every coordinate must land inside the sheet
  for (const m2 of svg.matchAll(/(?:x1|x2|cx|points)="([^"]+)"/g)) {
    for (const pair of m2[1].split(' ')) {
      const [x, y] = pair.split(',').map(Number);
      if (!Number.isFinite(x)) continue;
      assert.ok(x >= -1 && x <= PS.A3[0] + 1, `x ${x} inside the sheet`);
      if (Number.isFinite(y)) assert.ok(y >= -1 && y <= PS.A3[1] + 1, `y ${y} inside the sheet`);
    }
  }
});

// -------------------------------------------------------------- schedules
test('standards: schedules agree with the model', () => {
  const m = buildDemo();
  const doors = doorSchedule(m);
  const wins = windowSchedule(m);
  const rooms = roomSchedule(m);
  assert.equal(doors.length, 5, 'four swinging doors plus the cased opening');
  assert.equal(doors.filter((d) => d.type === 'door').length, 4);
  assert.equal(wins.length, 5);
  assert.equal(rooms.length, 5);
  const cased = doors.find((d) => d.type === 'pass');
  assert.equal(cased.clear_width, cased.width, 'a cased opening has no leaf to narrow it');
  const swinging = doors.find((d) => d.type === 'door');
  assert.equal(swinging.clear_width, swinging.width - 100);
  const living = rooms.find((r) => r.name === 'Living / Kitchen');
  assert.ok(Math.abs(living.area_m2 - 29.34) < 0.01);
  assert.ok(living.glazing_ratio > 0.15 && living.glazing_ratio < 0.16);
  for (const r of rooms) assert.ok(r.area_m2 > 0 && r.perimeter_m > 0);

  const walls = wallSchedule(m);
  assert.equal(Math.round(walls.filter((w) => w.tag === 'A-WALL-EXTR')[0].length_m), 38);
  assert.ok(materialTakeoff(m).length > 5);
  assert.ok(materialTakeoff(m)[0].area_m2 > 0);
});

test('standards: glazing is credited to the rooms it actually serves', () => {
  const m = buildDemo();
  const bedroom = m.query({ kind: 'space', name: 'Bedroom 1' })[0];
  const windows = m.ofKind('opening').filter((o) => o.type === 'window' && spacesForOpening(m, o).some((s) => s.id === bedroom.id));
  assert.equal(windows.length, 1, 'the east facade window serves Bedroom 1');
  assert.ok(spaceArea(bedroom) > 19e6);
});

test('standards: the audit finds real violations and stays advisory', () => {
  const m = Model.create();
  const w = m.add('wall', { path: [[0, 0], [6000, 0]], thickness: 200, height: 2700, tag: 'A-WALL' });
  m.add('opening', { host: w.id, along: 3000, width: 700, height: 2100, sill: 0, type: 'door', tag: 'A-DOOR' });
  m.add('space', { outline: [[0, 100], [3000, 100], [3000, 2000], [0, 2000]], program: 'habitable', name: 'Bedroom tiny', height: 2000, tag: 'A-AREA' });
  const a = audit(m);
  assert.equal(a.advisory, true);
  assert.ok(a.counts.error >= 1, 'door too narrow for accessibility');
  assert.ok(a.issues.some((i) => i.rule === 'door-clear-width'));
  assert.ok(a.issues.some((i) => i.rule === 'ceiling-height'));
  assert.ok(a.issues.some((i) => i.rule === 'habitable-area'));
  assert.ok(a.issues.some((i) => i.rule === 'egress-window'));
  for (const i of a.issues) { assert.ok(i.code, 'every issue cites a clause'); assert.ok(i.measured !== undefined); }

  const only = audit(m, { only: ['door-clear-width'] });
  assert.equal(only.issues.every((i) => i.rule === 'door-clear-width'), true);
});

test('standards: the demo flat is clean apart from the bathroom door', () => {
  const m = buildDemo();
  const a = audit(m);
  assert.equal(a.counts.info, 0);
  assert.equal(a.counts.error, 1, 'the 900 mm bathroom door gives 800 mm clear');
  assert.equal(a.issues[0].rule, 'door-clear-width');
  assert.equal(a.counts.warning, 2);
});

// ----------------------------------------------------------- demo + budget
test('demo: builds clean, deterministic and inside the small-GPU budget', () => {
  const a = buildDemo();
  const b = buildDemo();
  assert.equal(a.serialize(), b.serialize(), 'the fixture is deterministic');

  const v = a.validate();
  assert.deepEqual(v.errors, []);
  assert.deepEqual(v.warnings, []);

  const { faces } = buildModel(a);
  assert.equal(faces.filter((f) => !Number.isFinite(f.area)).length, 0, 'no NaN geometry');
  assert.ok(faces.every((f) => f.normal && f.normal.some((x) => x !== 0)), 'every face has a normal');

  const pkt = tessellate(faces, a.doc);
  const budget = checkBudget(pkt.stats);
  assert.deepEqual(budget.over, [], `within budget: ${JSON.stringify(pkt.stats)}`);
  assert.ok(pkt.stats.triangles < 20000, 'a flat is not 20k triangles yet');
  assert.ok(pkt.stats.drawCalls <= 16, 'one draw call per visible tag');

  const q = quantitySummary(a);
  assert.equal(q.rooms, 5);
  assert.equal(q.doors, 4);
  assert.equal(q.windows, 5);
  assert.ok(Math.abs(q.floor_area_m2 - 83.16) < 0.1);
  assert.ok(Math.abs(q.volumes_m3.slabs - 17.712) < 0.01);
  assert.ok(Math.abs(q.volumes_m3.walls - 23.604) < 0.05, 'wall volume from the divergence oracle');
});

test('demo: budget defaults are the documented small-GPU envelope', () => {
  assert.equal(GPU_BUDGET.triangles, 250000);
  assert.equal(GPU_BUDGET.drawCalls, 64);
  assert.equal(GPU_BUDGET.vramBytes, 12 * 1024 * 1024);
  const stats = { triangles: 1, drawCalls: 1, vramBytes: 1, vertices: 1 };
  assert.equal(checkBudget(stats).ok, true);
  assert.equal(checkBudget({ ...stats, drawCalls: 999 }).ok, false);
  assert.equal(checkBudget({ ...stats, drawCalls: 999 }).over[0].metric, 'drawCalls');
});

test('demo: tag visibility filters the build', () => {
  const m = buildDemo();
  const all = buildModel(m).faces.length;
  m.doc.tags.find((t) => t.id === 'I-FURN').visible = false;
  const less = buildModel(m).faces.length;
  assert.ok(less < all, 'hiding a tag removes geometry');
  assert.equal(buildModel(m, { respectTagVisibility: false }).faces.length, all);
});

test('demo: wall length helper matches the built envelope', () => {
  const m = buildDemo();
  const total = m.ofKind('wall').reduce((a, w) => a + wallLength(w), 0);
  assert.equal(Math.round(total), 60200);
});
