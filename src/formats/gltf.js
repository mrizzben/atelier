// glTF 2.0 writer — one mesh per tag, everything in a single base64 buffer.
//
// Small-GPU reasons this shape was chosen:
//   * one buffer, one file, no sidecar .bin: nothing to fetch, nothing to fail
//   * one mesh per tag means a viewer can hide a whole discipline with one call
//   * no textures, no skinning, no animation, no extensions
//
// Axis note: atelier is Z-up (IFC convention), glTF is Y-up right-handed, so a
// vertex (x, y, z) becomes (x, z, -y). Getting this wrong makes every exported
// model lie on its side in every viewer.

import { collectFacets, facetsByTag, hexRgb, srgbToLinear, f6 } from './common.js';

/** @returns {string} a .gltf JSON document with an embedded data-URI buffer */
export function writeGLTF(model, opts = {}) {
  const { facets, materials } = collectFacets(model, opts);
  const byTag = facetsByTag(facets);

  const positions = [];
  const normals = [];
  const indices = [];
  const meshes = [];
  const materialIndex = new Map();
  const gltfMaterials = [];

  const toGltf = ([x, y, z]) => [x, z, -y];

  const materialFor = (id) => {
    if (materialIndex.has(id)) return materialIndex.get(id);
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
    materialIndex.set(id, idx);
    return idx;
  };

  let vertexCount = 0;
  for (const [tag, list] of byTag) {
    const primitives = new Map(); // material -> {indices:[]}
    for (const f of list) {
      const mat = materialFor(f.material);
      if (!primitives.has(mat)) primitives.set(mat, []);
      const base = vertexCount;
      for (const p of f.pts) {
        const gp = toGltf(p);
        positions.push(f6(gp[0]), f6(gp[1]), f6(gp[2]));
        const gn = toGltf(f.normal);
        normals.push(f6(gn[0]), f6(gn[1]), f6(gn[2]));
        vertexCount++;
      }
      primitives.get(mat).push(base, base + 1, base + 2);
    }
    // indices are collected after all vertices so the buffer can be laid out contiguously
    const prims = [];
    for (const [mat, tris] of primitives) {
      prims.push({ material: mat, tris });
      indices.push(...tris);
    }
    meshes.push({ tag, prims });
  }

  // ---- buffer layout: positions | normals | indices
  const posBytes = positions.length * 4;
  const nrmBytes = normals.length * 4;
  const idxBytes = indices.length * 4;
  const buf = Buffer.alloc(posBytes + nrmBytes + idxBytes);
  let o = 0;
  for (const v of positions) { buf.writeFloatLE(v, o); o += 4; }
  for (const v of normals) { buf.writeFloatLE(v, o); o += 4; }
  const idxOffset = o;
  for (const v of indices) { buf.writeUInt32LE(v, o); o += 4; }

  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      min[k] = Math.min(min[k], positions[i + k]);
      max[k] = Math.max(max[k], positions[i + k]);
    }
  }
  if (!Number.isFinite(min[0])) { min.fill(0); max.fill(0); }

  const bufferViews = [
    { buffer: 0, byteOffset: 0, byteLength: posBytes, target: 34962 },
    { buffer: 0, byteOffset: posBytes, byteLength: nrmBytes, target: 34962 },
    { buffer: 0, byteOffset: idxOffset, byteLength: idxBytes, target: 34963 },
  ];
  const accessors = [
    { bufferView: 0, componentType: 5126, count: vertexCount, type: 'VEC3', min, max },
    { bufferView: 1, componentType: 5126, count: vertexCount, type: 'VEC3' },
    { bufferView: 2, componentType: 5125, count: indices.length, type: 'SCALAR' },
  ];

  const gltfMeshes = [];
  const nodes = [];
  for (const m of meshes) {
    const primitives = m.prims.map((p) => ({
      attributes: { POSITION: 0, NORMAL: 1 },
      indices: 2,
      material: p.material,
      mode: 4,
    }));
    gltfMeshes.push({ name: m.tag, primitives });
    nodes.push({ name: m.tag, mesh: gltfMeshes.length - 1 });
  }

  const doc = {
    asset: { version: '2.0', generator: 'atelier', copyright: model.doc.project?.name ? `Project: ${model.doc.project.name}` : undefined },
    scene: 0,
    scenes: [{ name: model.doc.project?.name || 'atelier model', nodes: nodes.map((_, i) => i) }],
    nodes,
    meshes: gltfMeshes,
    materials: gltfMaterials,
    accessors,
    bufferViews,
    buffers: [{ byteLength: buf.length, uri: `data:application/octet-stream;base64,${buf.toString('base64')}` }],
  };
  return JSON.stringify(doc);
}

/**
 * Read back the subset this writer produces (plus any glTF whose primitives are
 * accessible in the same way). Returns one merged mesh in atelier mm, Z-up.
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
  const buffers = (doc.buffers || []).map((b) => {
    if (!b.uri) return Buffer.alloc(b.byteLength);
    const m = /^data:[^;]+;base64,(.*)$/.exec(b.uri);
    if (!m) throw new Error('glTF: external buffer URIs are not supported');
    return Buffer.from(m[1], 'base64');
  });

  const COMPONENT = { 5120: [Int8Array, 1], 5121: [Uint8Array, 1], 5122: [Int16Array, 2], 5123: [Uint16Array, 2], 5125: [Uint32Array, 4], 5126: [Float32Array, 4] };
  const NUM_COMPONENTS = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };

  function readAccessor(index) {
    const acc = doc.accessors[index];
    const view = doc.bufferViews[acc.bufferView];
    const [Ctor, size] = COMPONENT[acc.componentType];
    const n = NUM_COMPONENTS[acc.type];
    const start = (view.byteOffset || 0) + (acc.byteOffset || 0);
    const stride = view.byteStride || n * size;
    const out = new Array(acc.count * n);
    for (let i = 0; i < acc.count; i++) {
      const base = start + i * stride;
      for (let k = 0; k < n; k++) {
        const at = base + k * size;
        out[i * n + k] = Ctor === Float32Array ? buffers[view.buffer].readFloatLE(at)
          : Ctor === Uint32Array ? buffers[view.buffer].readUInt32LE(at)
            : Ctor === Uint16Array ? buffers[view.buffer].readUInt16LE(at)
              : Ctor === Uint8Array ? buffers[view.buffer].readUInt8(at)
                : Ctor === Int16Array ? buffers[view.buffer].readInt16LE(at)
                  : buffers[view.buffer].readInt8(at);
      }
    }
    return out;
  }

  const vertices = [];
  const faces = [];
  const fromGltf = ([x, y, z]) => [x, -z, y]; // inverse of the Z-up -> Y-up swap
  let offset = 0;

  const walk = (nodeIndex) => {
    const node = doc.nodes[nodeIndex];
    if (node.mesh !== undefined) {
      for (const prim of doc.meshes[node.mesh].primitives) {
        const pos = readAccessor(prim.attributes.POSITION);
        const idx = prim.indices !== undefined ? readAccessor(prim.indices) : null;
        const count = pos.length / 3;
        for (let i = 0; i < count; i++) {
          vertices.push(fromGltf([pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]]));
        }
        if (idx) {
          for (let i = 0; i + 2 < idx.length; i += 3) {
            faces.push([offset + idx[i], offset + idx[i + 1], offset + idx[i + 2]]);
          }
        } else {
          for (let i = 0; i + 2 < count; i += 3) faces.push([offset + i, offset + i + 1, offset + i + 2]);
        }
        offset += count;
      }
    }
    for (const c of node.children || []) walk(c);
  };
  for (const n of doc.scenes?.[doc.scene ?? 0]?.nodes ?? []) walk(n);
  return { vertices, faces, name: doc.asset?.copyright ?? 'gltf' };
}
