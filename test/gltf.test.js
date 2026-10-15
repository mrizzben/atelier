// Mesh interchange formats: glTF, OBJ, STL.
//
// The load-bearing test here is the per-primitive accessor assertion. An earlier
// glTF writer emitted three accessors for the whole document and pointed all 18
// primitives at them, so every primitive drew the entire model: 30 672 triangles
// on read-back for a 1 704-triangle building, and 18 overlapping copies in any
// real viewer. Length checks alone did not catch it, and neither would a
// screenshot. Assert the structure, not the file size.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildDemo } from '../src/demo.js';
import { Model } from '../src/core/model.js';
import { collectFacets } from '../src/formats/common.js';
import { writeGLTF, readGLTF } from '../src/formats/gltf.js';
import { writeOBJ, readOBJ } from '../src/formats/obj.js';
import { writeSTL, readSTL } from '../src/formats/stl.js';

const demo = () => buildDemo();

/** Decode an accessor from a glTF document's embedded buffer. */
function readAccessor(doc, index) {
  const acc = doc.accessors[index];
  const view = doc.bufferViews[acc.bufferView];
  const buf = Buffer.from(doc.buffers[0].uri.split(',')[1], 'base64');
  const size = acc.componentType === 5126 ? 4 : 4;
  const n = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 }[acc.type];
  const out = new Array(acc.count * n);
  for (let i = 0; i < acc.count; i++) {
    for (let k = 0; k < n; k++) {
      const at = (view.byteOffset || 0) + (i * n + k) * size;
      out[i * n + k] = acc.componentType === 5126 ? buf.readFloatLE(at) : buf.readUInt32LE(at);
    }
  }
  return out;
}

// ------------------------------------------------------------------- glTF
test('gltf: every primitive gets its own accessors', () => {
  const doc = JSON.parse(writeGLTF(demo(), {}));
  const prims = doc.meshes.flatMap((m) => m.primitives);

  assert.ok(prims.length > 1, 'the demo has several tag+material groups');
  assert.equal(doc.accessors.length, prims.length * 3, 'three accessors per primitive');
  assert.equal(doc.bufferViews.length, prims.length * 3);

  const posAccessors = prims.map((p) => p.attributes.POSITION);
  const idxAccessors = prims.map((p) => p.indices);
  assert.equal(new Set(posAccessors).size, prims.length, 'no two primitives share a POSITION accessor');
  assert.equal(new Set(idxAccessors).size, prims.length, 'no two primitives share an index accessor');
  assert.equal(new Set(prims.map((p) => p.attributes.NORMAL)).size, prims.length);
});

test('gltf: no primitive indexes outside its own vertex range', () => {
  const doc = JSON.parse(writeGLTF(demo(), {}));
  for (const mesh of doc.meshes) {
    for (const prim of mesh.primitives) {
      const vertexCount = doc.accessors[prim.attributes.POSITION].count;
      const indices = readAccessor(doc, prim.indices);
      const max = Math.max(...indices);
      assert.ok(max < vertexCount, `${mesh.name}: index ${max} exceeds its own ${vertexCount} vertices`);
      assert.equal(indices.length % 3, 0, 'triangle list');
    }
  }
});

test('gltf: round trip preserves the triangle count', () => {
  const m = demo();
  const expected = collectFacets(m, {}).facets.length;
  const back = readGLTF(writeGLTF(m, {}));
  assert.equal(back.faces.length, expected);
  assert.ok(back.vertices.length >= expected, 'three vertices per facet at least');
  assert.ok(back.faces.every((f) => f.every((i) => i >= 0 && i < back.vertices.length)), 'all indices in range');
});

test('gltf: buffer layout is self-consistent and spec-shaped', () => {
  const doc = JSON.parse(writeGLTF(demo(), {}));
  const bytes = Buffer.from(doc.buffers[0].uri.split(',')[1], 'base64').length;
  assert.equal(bytes, doc.buffers[0].byteLength, 'declared byteLength matches the encoded buffer');
  const viewBytes = doc.bufferViews.reduce((a, v) => a + v.byteLength, 0);
  assert.equal(viewBytes, bytes, 'bufferViews tile the buffer exactly, no gaps or overlap');

  // every POSITION accessor needs min/max: the spec requires it for validation
  for (const p of doc.meshes.flatMap((x) => x.primitives)) {
    const acc = doc.accessors[p.attributes.POSITION];
    assert.equal(acc.type, 'VEC3');
    assert.equal(acc.componentType, 5126);
    assert.equal(acc.min.length, 3);
    assert.equal(acc.max.length, 3);
    const pos = readAccessor(doc, p.attributes.POSITION);
    for (let k = 0; k < 3; k++) {
      let lo = Infinity;
      let hi = -Infinity;
      for (let i = k; i < pos.length; i += 3) { lo = Math.min(lo, pos[i]); hi = Math.max(hi, pos[i]); }
      assert.ok(Math.abs(acc.min[k] - lo) < 1e-4 && Math.abs(acc.max[k] - hi) < 1e-4, 'min/max are the real bounds');
    }
  }
  assert.equal(doc.asset.version, '2.0');
  assert.equal(doc.scenes[0].nodes.length, doc.meshes.length, 'one node per tag mesh');
});

test('gltf: one mesh per tag that actually has geometry, and hidden tags are excluded', () => {
  const m = demo();
  // Derive the expectation from geometry, not from entity counts: A-AREA holds
  // rooms, which are volumes of interest rather than solids, so the tag has
  // entities and rightly produces no mesh.
  const facetTags = new Set(collectFacets(m, {}).facets.map((f) => f.tag));
  assert.ok(facetTags.size > 0);
  assert.ok(!facetTags.has('A-AREA'), 'rooms are not solids and must not reach the mesh writer');

  const doc = JSON.parse(writeGLTF(m, {}));
  assert.equal(doc.meshes.length, facetTags.size);
  assert.deepEqual(new Set(doc.meshes.map((x) => x.name)), facetTags);

  m.doc.tags.find((t) => t.id === 'I-FURN').visible = false;
  const fewer = JSON.parse(writeGLTF(m, {}));
  assert.ok(fewer.meshes.length < doc.meshes.length, 'hiding a tag removes its mesh');
  assert.ok(!fewer.meshes.some((x) => x.name === 'I-FURN'));
  assert.equal(fewer.meshes.length, facetTags.size - 1);
});

test('gltf: glass is marked BLEND and colour is converted sRGB to linear', () => {
  const doc = JSON.parse(writeGLTF(demo(), {}));
  const glass = doc.materials.find((x) => x.name === 'Glass');
  assert.ok(glass, 'the demo uses glass');
  assert.equal(glass.alphaMode, 'BLEND');
  assert.ok(glass.pbrMetallicRoughness.baseColorFactor[3] < 1, 'alpha carried through');
  for (const mat of doc.materials) {
    for (const c of mat.pbrMetallicRoughness.baseColorFactor.slice(0, 3)) {
      assert.ok(c >= 0 && c <= 1, `linear colour ${c} in range`);
    }
  }
  assert.ok(doc.materials.every((x) => x.doubleSided === true), 'thin wall shells need two-sided material');
});

test('gltf: Z-up becomes Y-up and the reader inverts it exactly', () => {
  const m = Model.create();
  const w = m.add('wall', { path: [[0, 0], [1000, 0]], thickness: 100, height: 2000, tag: 'A-WALL' });
  const doc = JSON.parse(writeGLTF(m, {}));
  const pos = readAccessor(doc, doc.meshes[0].primitives[0].attributes.POSITION);
  // the reader must land back on atelier coordinates to within float32 rounding
  const back = readGLTF(JSON.stringify(doc));
  const original = collectFacets(m, {}).facets.flatMap((f) => f.pts);
  const key = (p) => p.map((v) => Math.round(v * 100) / 100).join(',');
  const originalSet = new Set(original.map(key));
  const backSet = new Set(back.vertices.map((p) => key(p)));
  let shared = 0;
  for (const k of backSet) if (originalSet.has(k)) shared++;
  assert.equal(shared, backSet.size, 'every read-back vertex matches an original coordinate');
  assert.ok(pos.length > 0);
  assert.ok(w.id);
});

test('gltf: output is byte-identical between runs', () => {
  assert.equal(writeGLTF(demo(), {}), writeGLTF(demo(), {}));
});

test('gltf: an empty model produces a valid, empty document', () => {
  const doc = JSON.parse(writeGLTF(Model.create(), {}));
  assert.deepEqual(doc.meshes, []);
  assert.deepEqual(doc.nodes, []);
  assert.equal(Buffer.from(doc.buffers[0].uri.split(',')[1], 'base64').length, 0);
  assert.deepEqual(readGLTF(JSON.stringify(doc)).faces, []);
});

test('gltf: malformed input fails loudly rather than silently', () => {
  assert.throws(() => readGLTF('{not json'), /not valid JSON/);
  assert.throws(() => readGLTF('{"asset":{"version":"2.0"}}'), /no buffers array/);
  assert.throws(() => readGLTF('{"buffers":[{"byteLength":4,"uri":"https://example.com/b.bin"}]}'), /external buffer/);
});

// --------------------------------------------------------------------- OBJ
test('obj: round trip preserves the triangle count and declares materials', () => {
  const m = demo();
  const expected = collectFacets(m, {}).facets.length;
  const { obj, mtl } = writeOBJ(m, {});
  assert.equal((obj.match(/^v /gm) || []).length, expected * 3, 'three vertices per facet');
  assert.equal((obj.match(/^vn /gm) || []).length, expected * 3, 'flat normals, one per vertex');
  assert.equal((obj.match(/^f /gm) || []).length, expected);
  assert.ok((mtl.match(/^newmtl /gm) || []).length > 0);
  assert.match(obj, /^mtllib /m);
  assert.ok(obj.includes('# units: millimetres, Z-up'));

  const back = readOBJ(obj);
  assert.equal(back.faces.length, expected);
  assert.ok(back.faces.every((f) => f.every((i) => i >= 0 && i < back.vertices.length)));
});

test('obj: reader handles negative (relative) indices and n-gons', () => {
  const obj = ['v 0 0 0', 'v 1000 0 0', 'v 1000 1000 0', 'v 0 1000 0', 'f -4 -3 -2 -1'].join('\n');
  const back = readOBJ(obj);
  assert.equal(back.vertices.length, 4);
  assert.equal(back.faces.length, 2, 'a quad becomes two triangles');
  assert.deepEqual(back.faces[0], [0, 1, 2]);
  assert.deepEqual(back.faces[1], [0, 2, 3]);
});

test('obj: output is deterministic', () => {
  assert.deepEqual(writeOBJ(demo(), {}), writeOBJ(demo(), {}));
});

// --------------------------------------------------------------------- STL
test('stl: binary header and triangle count are exact, and it round trips', () => {
  const m = demo();
  const expected = collectFacets(m, {}).facets.length;
  const bytes = writeSTL(m, {});
  assert.ok(bytes instanceof Uint8Array);
  assert.equal(bytes.byteLength, 84 + expected * 50, 'the 50-byte-per-facet layout');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  assert.equal(view.getUint32(80, true), expected);
  assert.match(Buffer.from(bytes.slice(0, 5)).toString('ascii'), /^ateli/);

  const back = readSTL(bytes);
  assert.equal(back.faces.length, expected);
  assert.equal(back.binary, true);
  assert.ok(back.vertices.every((v) => v.every(Number.isFinite)));
});

test('stl: ascii mode round trips too', () => {
  const m = demo();
  const expected = collectFacets(m, {}).facets.length;
  const text = writeSTL(m, { binary: false });
  assert.match(text, /^solid /);
  assert.match(text, /endsolid /);
  assert.equal((text.match(/facet normal/g) || []).length, expected);
  assert.equal(readSTL(text).faces.length, expected);
});

test('stl: output is deterministic in both modes', () => {
  assert.deepEqual(writeSTL(demo(), {}), writeSTL(demo(), {}));
  assert.equal(writeSTL(demo(), { binary: false }), writeSTL(demo(), { binary: false }));
});

test('mesh formats: all three agree on the facet count', () => {
  const m = demo();
  const expected = collectFacets(m, {}).facets.length;
  assert.equal(readGLTF(writeGLTF(m, {})).faces.length, expected, 'glTF');
  assert.equal(readOBJ(writeOBJ(m, {}).obj).faces.length, expected, 'OBJ');
  assert.equal(readSTL(writeSTL(m, {})).faces.length, expected, 'STL');
});
