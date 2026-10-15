// glTF 2.0 writer — one mesh per tag, one primitive per material within a tag,
// everything in a single base64 buffer.
//
// Small-GPU reasons this shape was chosen:
//   * one buffer, one file, no sidecar .bin: nothing to fetch, nothing to fail
//   * one mesh per tag means a viewer can hide a whole discipline with one call
//   * no textures, no skinning, no animation, no extensions
//
// ACCESSORS ARE PER PRIMITIVE, and that is the whole subtlety of this file. An
// earlier version emitted three accessors for the entire document and pointed all
// 18 primitives at them, so every primitive drew the whole model — 30 672
// triangles on read-back for a 1 704-triangle building, and 18 overlapping copies
// in any real viewer. A shared accessor is only valid when a primitive is meant
// to draw all of it.
//
// Axis note: atelier is Z-up (IFC convention), glTF is Y-up right-handed, so a
// vertex (x, y, z) becomes (x, z, -y). Getting this wrong makes every exported
// model lie on its side in every viewer.

import { collectFacets, facetsByTag, hexRgb, srgbToLinear, f6 } from './common.js';

const toGltf = ([x, y, z]) => [x, z, -y];
const fromGltf = ([x, y, z]) => [x, -z, y]; // exact inverse of toGltf

/** @returns {string} a .gltf JSON document with an embedded data-URI buffer */
export function writeGLTF(model, opts = {}) {
  const { facets, materials } = collectFacets(model, opts);
  const byTag = facetsByTag(facets);

  // ---------------------------------------------------------------- materials
  const materialIndexOf = new Map();
  const gltfMaterials = [];
  const materialFor = (id) => {
    if (materialIndexOf.has(id)) return materialIndexOf.get(id);
    const m = materials[id] || { name: id };
    const [r, g, b] = hexRgb(m.color).map(srgbToLinear);
    gltfMaterials.push({
      name: m.name || id || 'default',
      pbrMetallicRoughness: {
        baseColorFactor: [f6(r), f6(g), f6(b), f6(m.alpha ?? 1)],
        metallicFactor: f6(m.metallic ?? 0),
        roughnessFactor: f6(m.roughness ?? 0.8),
      },
      alphaMode: (m.alpha ?? 1) < 0.999 ? 'BLEND' : 'OPAQUE',
      doubleSided: true, // walls are thin shells: single-sided culling shows holes
    });
    const idx = gltfMaterials.length - 1;
    materialIndexOf.set(id, idx);
    return idx;
  };

  // ------------------------------------------- one primitive per tag+material
  const prims = [];
  for (const [tag, list] of byTag) {
    const bucketOf = new Map();
    for (const f of list) {
      const material = materialFor(f.material);
      let p = bucketOf.get(material);
      if (!p) {
        p = { tag, material, positions: [], normals: [], indices: [] };
        bucketOf.set(material, p);
        prims.push(p);
      }
      const base = p.positions.length / 3; // three vertices per facet: flat normals
      for (const pt of f.pts) {
        const g = toGltf(pt);
        p.positions.push(g[0], g[1], g[2]);
      }
      const gn = toGltf(f.normal);
      for (let k = 0; k < 3; k++) p.normals.push(gn[0], gn[1], gn[2]);
      p.indices.push(base, base + 1, base + 2);
    }
  }

  // ------------------------------------------------------- buffer and views
  // One bufferView per attribute per primitive, all 4-byte aligned. Float32 and
  // uint32 both need 4-byte alignment, so contiguous blocks need no padding.
  const bufferViews = [];
  const accessors = [];
  const chunks = [];
  let byteOffset = 0;

  for (const p of prims) {
    const vertexCount = p.positions.length / 3;

    const posView = bufferViews.length;
    bufferViews.push({ buffer: 0, byteOffset, byteLength: p.positions.length * 4, target: 34962 });
    chunks.push({ offset: byteOffset, values: p.positions, kind: 'f' });
    byteOffset += p.positions.length * 4;

    const nrmView = bufferViews.length;
    bufferViews.push({ buffer: 0, byteOffset, byteLength: p.normals.length * 4, target: 34962 });
    chunks.push({ offset: byteOffset, values: p.normals, kind: 'f' });
    byteOffset += p.normals.length * 4;

    const idxView = bufferViews.length;
    bufferViews.push({ buffer: 0, byteOffset, byteLength: p.indices.length * 4, target: 34963 });
    chunks.push({ offset: byteOffset, values: p.indices, kind: 'u' });
    byteOffset += p.indices.length * 4;

    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < p.positions.length; i += 3) {
      for (let k = 0; k < 3; k++) {
        min[k] = Math.min(min[k], p.positions[i + k]);
        max[k] = Math.max(max[k], p.positions[i + k]);
      }
    }
    if (!Number.isFinite(min[0])) { min.fill(0); max.fill(0); }

    p.posAccessor = accessors.length;
    accessors.push({ bufferView: posView, componentType: 5126, count: vertexCount, type: 'VEC3', min, max });
    p.nrmAccessor = accessors.length;
    accessors.push({ bufferView: nrmView, componentType: 5126, count: vertexCount, type: 'VEC3' });
    p.idxAccessor = accessors.length;
    accessors.push({ bufferView: idxView, componentType: 5125, count: p.indices.length, type: 'SCALAR' });
  }

  const buf = Buffer.alloc(byteOffset);
  for (const c of chunks) {
    if (c.kind === 'f') for (const v of c.values) { buf.writeFloatLE(v, c.offset); c.offset += 4; }
    else for (const v of c.values) { buf.writeUInt32LE(v, c.offset); c.offset += 4; }
  }

  // --------------------------------------------- meshes (one per tag) + nodes
  const meshes = [];
  const nodes = [];
  const meshIndexOfTag = new Map();
  for (const p of prims) {
    let mi = meshIndexOfTag.get(p.tag);
    if (mi === undefined) {
      mi = meshes.length;
      meshIndexOfTag.set(p.tag, mi);
      meshes.push({ name: p.tag, primitives: [] });
    }
    meshes[mi].primitives.push({
      attributes: { POSITION: p.posAccessor, NORMAL: p.nrmAccessor },
      indices: p.idxAccessor,
      material: p.material,
      mode: 4,
    });
  }
  for (const m of meshes) nodes.push({ name: m.name, mesh: meshes.indexOf(m) });

  const doc = {
    asset: {
      version: '2.0',
      generator: 'atelier',
      copyright: model.doc.project?.name ? `Project: ${model.doc.project.name}` : undefined,
    },
    scene: 0,
    scenes: [{ name: model.doc.project?.name || 'atelier model', nodes: nodes.map((_, i) => i) }],
    nodes,
    meshes,
    materials: gltfMaterials,
    accessors,
    bufferViews,
    buffers: [{ byteLength: buf.length, uri: `data:application/octet-stream;base64,${buf.toString('base64')}` }],
  };
  return JSON.stringify(doc);
}

/**
 * Read back a glTF written by this module, plus any glTF whose primitives use
 * plain non-interleaved or strided accessors. Returns one merged mesh in atelier
 * millimetres, Z-up.
 */
export function readGLTF(text) {
  let doc = text;
  if (typeof text === 'string') {
    try {
      doc = JSON.parse(text);
    } catch (e) {
      throw new Error(`glTF: not valid JSON (${e.message})`);
    }
  }
  if (!doc || !Array.isArray(doc.buffers)) throw new Error('glTF: no buffers array');

  const buffers = doc.buffers.map((b) => {
    if (!b.uri) return Buffer.alloc(b.byteLength);
    const m = /^data:[^;]+;base64,(.*)$/.exec(b.uri);
    if (!m) throw new Error('glTF: external buffer URIs are not supported');
    return Buffer.from(m[1], 'base64');
  });

  const COMPONENT = {
    5120: ['readInt8', 1], 5121: ['readUInt8', 1], 5122: ['readInt16LE', 2],
    5123: ['readUInt16LE', 2], 5125: ['readUInt32LE', 4], 5126: ['readFloatLE', 4],
  };
  const NUM_COMPONENTS = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };

  function readAccessor(index) {
    const acc = doc.accessors[index];
    const view = doc.bufferViews[acc.bufferView];
    const [reader, size] = COMPONENT[acc.componentType];
    const n = NUM_COMPONENTS[acc.type];
    const start = (view.byteOffset || 0) + (acc.byteOffset || 0);
    const stride = view.byteStride || n * size;
    const buf = buffers[view.buffer];
    const out = new Array(acc.count * n);
    for (let i = 0; i < acc.count; i++) {
      const base = start + i * stride;
      for (let k = 0; k < n; k++) out[i * n + k] = buf[reader](base + k * size);
    }
    return out;
  }

  const vertices = [];
  const faces = [];
  let offset = 0;

  const walk = (nodeIndex) => {
    const node = doc.nodes[nodeIndex];
    if (node.mesh !== undefined) {
      for (const prim of doc.meshes[node.mesh].primitives) {
        const pos = readAccessor(prim.attributes.POSITION);
        const idx = prim.indices !== undefined ? readAccessor(prim.indices) : null;
        const count = pos.length / 3;
        for (let i = 0; i < count; i++) {
          // bound the sub-array read: an accessor can legitimately be shared
          // between primitives, and vertices beyond this primitive's index range
          // belong to another one
          const maxIndex = idx ? Math.max(...idx) : count - 1;
          if (i > maxIndex) break;
          vertices.push(fromGltf([pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]]));
        }
        const emitted = idx ? Math.min(Math.max(...idx) + 1, count) : count;
        if (idx) {
          for (let i = 0; i + 2 < idx.length; i += 3) faces.push([offset + idx[i], offset + idx[i + 1], offset + idx[i + 2]]);
        } else {
          for (let i = 0; i + 2 < emitted; i += 3) faces.push([offset + i, offset + i + 1, offset + i + 2]);
        }
        offset += emitted;
      }
    }
    for (const c of node.children || []) walk(c);
  };
  const scene = doc.scenes?.[doc.scene ?? 0];
  for (const n of scene?.nodes ?? []) walk(n);
  return { vertices, faces, name: doc.asset?.copyright ?? 'gltf' };
}
