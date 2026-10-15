// Integration: the agent surface as an agent actually uses it — tools through
// api.call, artefacts on disk, determinism across days, context discipline.
//
// WHY THIS FILE EXISTS. During integration my ad-hoc verification one-liners
// produced three false positives in a row (an IFC terminator that was fine, a
// "duplicate DXF handle" that was my parser's off-by-one, and a "wall-clock date"
// that was absent). Each time the properly-parsed structural assertion in a lane's
// test file was right and my grep was wrong. So the checks that matter live here,
// as exact assertions, instead of in a shell one-liner that someone has to eyeball.
//
// The tests that earn their place are the regression pins for the three real
// integration defects found while assembling the lanes:
//   1. export.obj/export.all failed because writeOBJ returns {obj, mtl} and the
//      API wrote that object straight to disk
//   2. drawingToSVG stamped the wall clock into the title block, so the same
//      document produced different bytes tomorrow
//   3. model.inspect returned an unbounded array field into the agent's context

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildDemo } from '../src/demo.js';
import { Model } from '../src/core/model.js';
import { Session, call, describe, toolNames, mcpTools } from '../src/api/index.js';
import { drawingToSVG, plan } from '../src/core/draw.js';

const tmp = () => mkdtemp(join(tmpdir(), 'atelier-it-'));
const demoSession = (cwd) => Session.demo({ cwd });

// ------------------------------------------------- export sidecars and the set
test('api: export.obj writes the OBJ and its MTL sidecar', async () => {
  const dir = await tmp();
  try {
    const session = demoSession(dir);
    const res = await call('export.obj', { path: 'model.obj' }, session);
    assert.equal(res.ok, true, JSON.stringify(res.error));
    assert.equal(res.data.path, 'model.obj');
    assert.equal(res.data.sidecar, 'model.mtl');

    const obj = await readFile(join(dir, 'model.obj'), 'utf8');
    const mtl = await readFile(join(dir, 'model.mtl'), 'utf8');
    assert.match(obj, /^# atelier export/m);
    assert.match(obj, /^mtllib model\.mtl$/m, 'the OBJ must reference the sidecar it wrote');
    assert.match(mtl, /^newmtl /m);
    assert.ok((obj.match(/^f /gm) || []).length > 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('api: export.all writes every artefact with no failures', async () => {
  const dir = await tmp();
  try {
    const session = demoSession(dir);
    const res = await call('export.all', { dir: 'issue', level: 'L1', scale: 1 / 75, paper: 'A3' }, session);
    assert.equal(res.ok, true, JSON.stringify(res.error));
    assert.deepEqual(res.data.failures, [], 'a non-empty failures list is a failed issue, not a warning');

    const expected = ['model.json', 'model.ifc', 'plan.dxf', 'model.gltf', 'model.obj', 'model.mtl', 'model.stl',
      'plan.svg', 'elevation-south.svg', 'elevation-east.svg', 'section.svg', 'schedules.json'];
    for (const f of expected) {
      const s = await stat(join(dir, 'issue', f));
      assert.ok(s.size > 0, `${f} must be a non-empty file`);
    }
    assert.ok(res.data.written.includes('issue/model.mtl'), 'the sidecar is reported as written');

    const schedules = JSON.parse(await readFile(join(dir, 'issue', 'schedules.json'), 'utf8'));
    assert.equal(schedules.rooms.length, 5);
    assert.equal(schedules.doors.length, 5);
    assert.equal(schedules.audit.advisory, true, 'the audit must stay labelled advisory');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('api: an artefact that cannot be written is reported, not thrown', async () => {
  const dir = await tmp();
  try {
    const session = demoSession(dir);
    const res = await call('export.obj', { path: '../escape/model.obj' }, session);
    assert.equal(res.ok, false);
    assert.match(res.error.message, /escapes the session root/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// -------------------------------------------------- determinism across days
test('api: drawings never contain the wall clock, only the document date', async () => {
  const dir = await tmp();
  try {
    const session = demoSession(dir);
    session.model.doc.project.created = '2020-02-02T00:00:00.000Z';

    const res = await call('view.svg', { kind: 'plan', scale: 0.02 }, session);
    assert.equal(res.ok, true);
    const today = new Date().toISOString().slice(0, 10);
    assert.ok(!res.data.svg.includes(today), `the sheet must not stamp today (${today})`);
    assert.ok(res.data.svg.includes('2020-02-02'), 'the sheet carries the document creation date');

    // and the same document draws identically afterwards
    const again = await call('view.svg', { kind: 'plan', scale: 0.02 }, session);
    assert.equal(again.data.svg, res.data.svg, 'byte-identical on re-render');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('core: drawingToSVG is date-free unless a date is given', () => {
  const m = buildDemo();
  const undated = drawingToSVG(plan(m), {});
  const today = new Date().toISOString().slice(0, 10);
  assert.ok(!undated.includes(today));
  assert.ok(!/\d{4}-\d{2}-\d{2}/.test(undated.replace(/&#?\w+;/g, '')), 'no date-like text anywhere');
  assert.ok(drawingToSVG(plan(m), { date: '1999-12-31' }).includes('1999-12-31'), 'an explicit issue date is honoured');
  assert.equal(undated, drawingToSVG(plan(m), {}), 'same document, same sheet');
});

test('api: every writer is deterministic for the same document', async () => {
  const dir = await tmp();
  try {
    const session = demoSession(dir);
    for (const [tool, path] of [['export.json', 'a.json'], ['export.ifc', 'a.ifc'], ['export.dxf', 'a.dxf'],
      ['export.gltf', 'a.gltf'], ['export.obj', 'a.obj'], ['export.stl', 'a.stl'], ['export.svg', 'a.svg'],
      ['export.svg', 'b.svg']]) {
      const first = await call(tool, { path, kind: 'plan', scale: 0.02 }, session);
      assert.equal(first.ok, true, `${tool}: ${JSON.stringify(first.error)}`);
      const second = await call(tool, { path: path.replace('a.', 'c.'), kind: 'plan', scale: 0.02 }, session);
      assert.equal(second.ok, true, `${tool}: ${JSON.stringify(second.error)}`);
      const [x, y] = await Promise.all([readFile(join(dir, path)), readFile(join(dir, path.replace('a.', 'c.')))]);
      assert.deepEqual(x, y, `${tool} is not byte-deterministic`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------- context discipline
test('api: model.inspect caps large arrays so a mesh cannot flood the context', async () => {
  const dir = await tmp();
  try {
    const session = demoSession(dir);
    const vertices = Array.from({ length: 5000 }, (_, i) => [i * 10, 0, 0]);
    const faces = Array.from({ length: 4998 }, (_, i) => [i, i + 1, i + 2]);
    const added = await call('model.patch', { ops: [{ op: 'add', kind: 'mesh', vertices, faces, tag: 'A-MESH' }] }, session);
    assert.equal(added.ok, true);

    const res = await call('model.inspect', { id: added.data.ids[0] }, session);
    const bytes = JSON.stringify(res.data).length;
    assert.ok(bytes < 4000, `inspect payload must stay small, got ${bytes} bytes`);
    assert.equal(res.data.entity.vertices.length, 8, 'a short prefix, not the whole array');
    assert.deepEqual(res.data.trimmed.map((t) => t.field).sort(), ['faces', 'vertices']);
    assert.equal(res.data.trimmed.find((t) => t.field === 'vertices').count, 5000);
    assert.match(res.data.trimmed[0].hint, /model\.save/, 'the hint says how to get the rest');

    // a normal entity is untouched
    const wall = session.model.query({ kind: 'wall' })[0];
    const w = await call('model.inspect', { id: wall.id }, session);
    assert.deepEqual(w.data.trimmed, []);
    assert.equal(w.data.entity.path.length, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('api: view.svg refuses to inline a large drawing and asks for a path', async () => {
  const dir = await tmp();
  try {
    const session = demoSession(dir);
    // the composed multi-view sheet is ~600 KB, well over the inline guard
    const big = await call('view.svg', { kind: 'elevation', dir: 'south' }, session);
    assert.equal(big.ok, true);
    if (big.data.bytes >= 400000) {
      assert.equal(big.data.svg, undefined, 'a large drawing is not inlined');
      assert.match(big.data.note, /pass `path`/);
    }
    const toFile = await call('view.svg', { kind: 'elevation', dir: 'south', path: 'e.svg' }, session);
    assert.equal(toFile.ok, true);
    assert.ok((await stat(join(dir, 'e.svg'))).size > 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------ tool contract
test('api: the tool registry is internally consistent and MCP-ready', () => {
  const names = toolNames();
  assert.equal(names.length, describe().length);
  assert.equal(new Set(names).size, names.length, 'no duplicate tool names');
  assert.equal(mcpTools().length, names.length);
  assert.ok(mcpTools().every((t) => t.name.startsWith('atelier.')), 'namespaced for MCP');

  for (const t of describe()) {
    assert.ok(t.description && t.description.length > 10, `${t.name} needs a real description`);
    assert.equal(t.inputSchema.type, 'object', `${t.name} needs an object inputSchema`);
    assert.ok(t.inputSchema.properties, `${t.name} needs declared properties`);
  }
});

test('api: failures come back as data with a code and a hint, never a throw', async () => {
  const dir = await tmp();
  try {
    const session = demoSession(dir);
    const cases = [
      ['nope.nothing', {}, 'unknown_tool'],
      ['model.inspect', { id: 'W-9999' }, 'not_found'],
      ['opening.add', { host: 'W-9999', width: 900 }, 'no_host'],
      ['component.place', { component: 'nope', pos: [0, 0] }, 'no_component'],
      ['export.ifc', {}, 'missing path'],
    ];
    for (const [tool, args, expect] of cases) {
      const res = await call(tool, args, session);
      assert.equal(res.ok, false, `${tool} should fail`);
      assert.ok(res.error.code || res.error.message, `${tool} needs a coded error`);
      if (expect !== 'missing path') assert.equal(res.error.code, expect, `${tool}: ${JSON.stringify(res.error)}`);
      else assert.match(res.error.message, /path/i);
    }
    // and the session is still usable afterwards
    const still = await call('view.budget', {}, session);
    assert.equal(still.ok, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('api: a failed patch leaves the document byte-identical', async () => {
  const dir = await tmp();
  try {
    const session = demoSession(dir);
    const before = session.model.serialize();
    const res = await call('model.patch', { ops: [
      { op: 'add', kind: 'wall', path: [[0, 0], [5000, 0]], thickness: 200, height: 2700, tag: 'A-WALL' },
      { op: 'add', kind: 'wall', path: [[0, 0]], thickness: 200, height: 2700, tag: 'A-WALL' },
    ] }, session);
    assert.equal(res.ok, false);
    assert.equal(res.error.opIndex, 1, 'the failing op must be identified');
    assert.equal(session.model.serialize(), before, 'nothing applied');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('api: A-AREA produces no mesh in the mesh writers, because rooms are not solids', async () => {
  const dir = await tmp();
  try {
    const session = demoSession(dir);
    assert.ok(session.model.ofKind('space').length > 0);
    const res = await call('export.gltf', { path: 'm.gltf' }, session);
    assert.equal(res.ok, true);
    const doc = JSON.parse(await readFile(join(dir, 'm.gltf'), 'utf8'));
    assert.ok(!doc.meshes.some((m) => m.name === 'A-AREA'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('api: units parse from agent-shaped strings throughout', async () => {
  const dir = await tmp();
  try {
    const session = new Session({ cwd: dir, model: Model.create({ name: 'units' }) });
    const w = await call('wall.add', { path: [[0, 0], ['3.2m', 0]], thickness: '200', height: "9'" }, session);
    assert.equal(w.ok, true);
    assert.equal(w.data.length_mm, 3200);
    assert.equal(w.data.thickness, 200);
    assert.ok(Math.abs(w.data.height - 2743.2) < 1e-9, `9 feet is 2743.2 mm, got ${w.data.height}`);
    const wrong = await call('wall.add', { path: [[0, 0], ['12 furlongs', 0]] }, session);
    assert.equal(wrong.ok, false);
    assert.match(wrong.error.message, /unknown unit/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
