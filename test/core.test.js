// Core: units, geometry primitives, document store, undo journal.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { parseLength, formatLength, parseAngle, toUnit } from '../src/core/units.js';
import {
  intervalSubtract, intervalUnion, earCut, area2, signedArea2, ensureCCW, ensureCW,
  pointInRing, newellNormal, boxFaces, circleRing, d2, applyTransform,
} from '../src/core/geom.js';
import { Model } from '../src/core/model.js';
import { validateDocument, newDocument } from '../src/core/schema.js';

// ------------------------------------------------------------------- units
test('units: parses every notation the audience uses', () => {
  assert.equal(parseLength(3200), 3200);
  assert.equal(parseLength('3200'), 3200);
  assert.equal(parseLength('3.2m'), 3200);
  assert.equal(parseLength('320 cm'), 3200);
  assert.equal(parseLength('10\'6"'), 3200.4);
  assert.equal(parseLength('10ft 6in'), 3200.4);
  assert.ok(Math.abs(parseLength("3'") - 914.4) < 1e-9, 'feet convert within float tolerance');
  assert.equal(parseLength('2.5m', 'mm'), 2500);
  assert.equal(Math.round(parseLength('1in')), 25);
  assert.throws(() => parseLength(''), /empty/);
  assert.throws(() => parseLength('twelve'), /cannot parse/);
  assert.throws(() => parseLength('5 furlongs'), /unknown unit/);
});

test('units: formats back and round-trips', () => {
  assert.equal(formatLength(3200, 'm'), '3.200m');
  assert.equal(formatLength(3200, 'mm'), '3200mm');
  assert.equal(Math.round(toUnit(304.8, 'ft') * 100) / 100, 1);
  assert.equal(parseAngle('90'), 90);
  assert.equal(Math.round(parseAngle(String(Math.PI / 2) + 'rad')), 90);
});

// ------------------------------------------------------------------ geometry
test('geom: signed area is orientation-aware and ensure* fixes winding', () => {
  const square = [[0, 0], [1000, 0], [1000, 1000], [0, 1000]];
  assert.equal(signedArea2(square), 1e6);
  assert.equal(signedArea2([...square].reverse()), -1e6);
  assert.equal(area2([...square].reverse()), 1e6);
  assert.ok(signedArea2(ensureCCW([...square].reverse())) > 0);
  assert.ok(signedArea2(ensureCW(square)) < 0);
});

test('geom: intervalSubtract is the wall-opening workhorse', () => {
  assert.deepEqual(intervalSubtract(1000, []), [[0, 1000]]);
  assert.deepEqual(intervalSubtract(1000, [[200, 400]]), [[0, 200], [400, 1000]]);
  assert.deepEqual(intervalSubtract(1000, [[400, 400]]), [[0, 1000]], 'zero-width cut ignored');
  assert.deepEqual(intervalSubtract(1000, [[-100, 100]]), [[100, 1000]], 'clipped at the start');
  assert.deepEqual(intervalSubtract(1000, [[900, 5000]]), [[0, 900]], 'clipped at the end');
  assert.deepEqual(intervalSubtract(1000, [[0, 1000]]), [], 'fully cut away');
  assert.deepEqual(
    intervalSubtract(1000, [[300, 400], [100, 200]]),
    [[0, 100], [200, 300], [400, 1000]],
    'unsorted input still yields sorted output',
  );
  assert.deepEqual(intervalUnion([[300, 400], [100, 200]]), [[100, 200], [300, 400]]);
  assert.deepEqual(intervalUnion([[100, 300], [200, 400]]), [[100, 400]], 'overlapping merged');
});

test('geom: earCut triangulates the shapes architects actually draw', () => {
  const sum = (tris) => tris.reduce((a, t) => a + Math.abs((t[1][0] - t[0][0]) * (t[2][1] - t[0][1]) - (t[2][0] - t[0][0]) * (t[1][1] - t[0][1])) / 2, 0);

  const square = [[0, 0], [1000, 0], [1000, 1000], [0, 1000]];
  assert.equal(earCut(square).length, 2);
  assert.equal(sum(earCut(square)), 1e6);

  // L shaped room
  const ell = [[0, 0], [3000, 0], [3000, 1000], [1000, 1000], [1000, 3000], [0, 3000]];
  assert.ok(Math.abs(sum(earCut(ell)) - area2(ell)) < 1e-6, 'L shape area preserved');

  // square with a square hole: exactly 8 triangles, area = outer - inner
  const outer = [[0, 0], [4000, 0], [4000, 4000], [0, 4000]];
  const hole = [[1000, 1000], [3000, 1000], [3000, 3000], [1000, 3000]];
  const withHole = earCut(outer, [hole]);
  assert.equal(withHole.length, 8);
  // exact area is the real assertion: a broken clipper emits overlapping
  // triangles whose areas sum to more than the polygon
  assert.ok(Math.abs(sum(withHole) - (16e6 - 4e6)) < 1e-6, `hole area: ${sum(withHole)}`);

  // two holes
  const h2 = [[[500, 500], [1500, 500], [1500, 1500], [500, 1500]], [[2500, 2500], [3500, 2500], [3500, 3500], [2500, 3500]]];
  const two = earCut(outer, h2);
  assert.ok(Math.abs(sum(two) - (16e6 - 1e6 - 1e6)) < 1e-6, 'two holes subtracted exactly');
});

test('geom: triangulation area is exact for every ring shape we accept', () => {
  const sum = (tris) => tris.reduce((a, x) => a + Math.abs((x[1][0] - x[0][0]) * (x[2][1] - x[0][1]) - (x[2][0] - x[0][0]) * (x[1][1] - x[0][1])) / 2, 0);
  const sq = (x, y, s) => [[x, y], [x + s, y], [x + s, y + s], [x, y + s]];
  const cases = [
    ['square', sq(0, 0, 4000), []],
    ['one hole', sq(0, 0, 4000), [sq(1000, 1000, 2000)]],
    ['two holes', sq(0, 0, 4000), [sq(500, 500, 1000), sq(2500, 2500, 1000)]],
    ['three holes', sq(0, 0, 6000), [sq(500, 500, 1000), sq(2500, 3000, 1000), sq(4500, 1000, 800)]],
    ['two holes in a row', sq(0, 0, 4000), [sq(500, 1500, 1000), sq(2500, 1500, 1000)]],
    ['concave L with a hole', [[0, 0], [3000, 0], [3000, 1000], [1000, 1000], [1000, 3000], [0, 3000]], [sq(1600, 200, 800)]],
    ['triangle', [[0, 0], [1000, 0], [0, 1000]], []],
    ['slanted trapezoid', [[0, 0], [4000, 1000], [4000, 3000], [0, 4000]], []],
    ['irregular pentagon with a hole', [[0, 0], [2000, 0], [2500, 1500], [1500, 3000], [0, 2000]], [sq(500, 500, 600)]],
  ];
  for (const [name, outer, holes] of cases) {
    const want = area2(outer) - holes.reduce((a, h) => a + area2(h), 0);
    const got = sum(earCut(outer, holes));
    assert.ok(Math.abs(got - want) < Math.max(1, want * 1e-9), `${name}: got ${got}, want ${want}`);
  }
  // a hole is subtracted whatever winding it is supplied in
  const outer = sq(0, 0, 4000);
  const hole = sq(1000, 1000, 2000);
  assert.ok(Math.abs(sum(earCut(outer, [hole])) - sum(earCut(outer, [[...hole].reverse()]))) < 1e-6);
});

test('geom: point-in-ring, normals and transforms', () => {
  const ring = [[0, 0], [1000, 0], [1000, 1000], [0, 1000]];
  assert.ok(pointInRing([500, 500], ring));
  assert.ok(!pointInRing([1500, 500], ring));
  assert.deepEqual(newellNormal([[0, 0, 0], [1000, 0, 0], [1000, 1000, 0], [0, 1000, 0]]), [0, 0, 1]);
  assert.equal(boxFaces([0, 0, 0], [1000, 1000, 1000]).length, 6);
  assert.equal(circleRing(0, 0, 500, 16).length, 16);

  const tf = { pos: [100, 200, 300], rot: 90, scale: [1, 1, 1], mirror: false };
  const p = applyTransform([1000, 0, 0], tf);
  assert.ok(Math.abs(p[0] - 100) < 1e-6 && Math.abs(p[1] - 1200) < 1e-6 && p[2] === 300);
  assert.deepEqual(d2.perp([1, 0]), [0, 1], 'left normal of +X is +Y');
});

// -------------------------------------------------------------- document
test('model: a new document validates clean', () => {
  const m = Model.create({ name: 'T' });
  const v = validateDocument(m.doc);
  assert.equal(v.errors.length, 0);
  assert.ok(m.doc.materials.glass, 'ships a material library');
  assert.ok(m.doc.components['door-single-900'], 'ships a component catalog');
  assert.ok(m.doc.tags.some((t) => t.id === 'A-WALL'), 'ships AIA-style tags');
});

test('model: patch is atomic and reports the failing op index', () => {
  const m = Model.create();
  const before = m.serialize();
  const r = m.patch([
    { op: 'add', kind: 'wall', path: [[0, 0], [5000, 0]], thickness: 200, height: 2700, tag: 'A-WALL' },
    { op: 'add', kind: 'wall', path: [[0, 0]], thickness: 200, height: 2700, tag: 'A-WALL' }, // invalid: 1 point
  ]);
  assert.equal(r.ok, false);
  assert.equal(r.error.opIndex, 1);
  assert.equal(m.serialize(), before, 'document restored byte-for-byte');
  assert.equal(m.entities.length, 0);
});

test('model: rejects the kind/type collision that silently ate geometry', () => {
  const m = Model.create();
  const w = m.add('wall', { path: [[0, 0], [3000, 0]], thickness: 200, height: 2700, tag: 'A-WALL' });
  assert.throws(
    () => m.add('opening', { host: w.id, along: 1000, width: 900, kind: 'door', tag: 'A-DOOR' }),
    /conflicts with the entity kind/,
  );
  const ok = m.add('opening', { host: w.id, along: 1000, width: 900, type: 'door', tag: 'A-DOOR' });
  assert.equal(ok.type, 'door');
});

test('model: undo/redo restores exact documents', () => {
  const m = Model.create();
  const w = m.add('wall', { path: [[0, 0], [3000, 0]], thickness: 200, height: 2700, tag: 'A-WALL' });
  const s1 = m.serialize();
  m.add('opening', { host: w.id, along: 1000, width: 900, type: 'door', tag: 'A-DOOR' });
  assert.equal(m.entities.length, 2);
  assert.equal(m.undo().ok, true);
  assert.equal(m.serialize(), s1);
  assert.equal(m.redo().ok, true);
  assert.equal(m.entities.length, 2);
  assert.equal(m.canUndo, true);
  assert.equal(m.undo().undone, 'patch');
  assert.equal(m.undo().undone, 'patch', 'the wall add is still on the stack');
  assert.equal(m.entities.length, 0, 'both patches undone');
  assert.equal(m.canUndo, false);
  assert.equal(m.undo().ok, false, 'undo past the start fails cleanly');
});

test('model: deleting a wall cascades to its openings, and undo brings them back', () => {
  const m = Model.create();
  const w = m.add('wall', { path: [[0, 0], [3000, 0]], thickness: 200, height: 2700, tag: 'A-WALL' });
  m.add('opening', { host: w.id, along: 1000, width: 900, type: 'door', tag: 'A-DOOR' });
  assert.equal(m.openingsOf(w.id).length, 1);
  m.remove(w.id);
  assert.equal(m.entities.length, 0, 'opening went with the wall');
  m.undo();
  assert.equal(m.entities.length, 2, 'and came back with it');
});

test('model: opening on a missing wall is rejected by validation', () => {
  const m = Model.create();
  const r = m.patch([{ op: 'add', kind: 'opening', host: 'W-9999', along: 100, width: 900, type: 'door' }]);
  assert.equal(r.ok, false);
  assert.match(r.error.message, /host/);
});

test('model: query, summarize and diff', () => {
  const m = Model.create();
  const wall = (path) => m.add('wall', { path, thickness: 200, height: 2700, tag: 'A-WALL' });
  wall([[0, 0], [4000, 0]]);
  wall([[4000, 0], [4000, 3000]]);
  assert.equal(m.query({ kind: 'wall' }).length, 2);
  assert.equal(m.query({ bbox: [0, 0, 100, 100] }).length, 1);
  const rows = m.summarize({ kind: 'wall' });
  assert.equal(rows[0].length, 4000, 'summarize reports wall length');
  assert.deepEqual(rows[0].openings, 0);

  const other = Model.fromJSON(m.doc);
  other.update(rows[0].id, { thickness: 300 });
  const d = m.diff(other);
  assert.equal(d.counts.changed, 1);
  assert.equal(d.changed[0].fields.thickness.from, 200);
  assert.equal(d.changed[0].fields.thickness.to, 300);
});

test('model: set/push ops mutate document sections and are undoable', () => {
  const m = Model.create();
  assert.equal(m.patch([{ op: 'set', path: 'project.name', value: 'Villa' }]).ok, true);
  assert.equal(m.doc.project.name, 'Villa');
  assert.equal(m.patch([{ op: 'push', path: 'project.notes', value: 'x' }]).ok, false, 'push needs an array');
  assert.equal(m.patch([{ op: 'push', path: 'levels', value: { id: 'L2', name: 'Level 2', elevation: 3000, height: 2700 } }]).ok, true);
  assert.equal(m.doc.levels.length, 2);
  m.undo();
  assert.equal(m.doc.levels.length, 1);
});

test('model: entities default onto the first storey so drawings are never empty', () => {
  const m = Model.create();
  const w = m.add('wall', { path: [[0, 0], [1000, 0]], thickness: 200, height: 2700, tag: 'A-WALL' });
  assert.equal(w.level, 'L1');
});

test('model: history is readable by an agent', () => {
  const m = Model.create();
  m.add('wall', { path: [[0, 0], [1000, 0]], thickness: 200, height: 2700, tag: 'A-WALL' }, { label: 'add south wall' });
  const h = m.history();
  assert.equal(h.length, 1);
  assert.equal(h[0].label, 'add south wall');
  assert.equal(h[0].ops[0], 'add W-0001');
});

test('model: unknown document shapes fail loudly', () => {
  assert.throws(() => Model.fromJSON('{"nope":1}'), /not an atelier document/);
  assert.throws(() => Model.fromJSON('{not json'), /not valid JSON/);
  const empty = newDocument();
  delete empty.entities;
  assert.equal(validateDocument(empty).ok, false);
});
