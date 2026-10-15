// STL writer/reader — fabrication and 3D printing.
//
// Binary by default: an ASCII STL of the demo flat is ~50x larger for no gain,
// and every slicer reads binary.
//
// STL has no notion of layers, materials or units, so a multi-material model
// collapses into one soup. That is the format's limit, not a bug here — say so
// rather than inventing a convention.

import { collectFacets, f6 } from './common.js';

/**
 * @param {object} opts `binary` (default true), `solidName`, plus the standard
 *   `visibleOnly` / `level` filters.
 * @returns {Uint8Array|string}
 */
export function writeSTL(model, opts = {}) {
  const { facets } = collectFacets(model, opts);
  const binary = opts.binary !== false;
  const name = (opts.solidName || model.doc.project?.name || 'atelier').slice(0, 79);

  if (!binary) {
    const out = [`solid ${name}`];
    for (const f of facets) {
      out.push(`  facet normal ${f6(f.normal[0])} ${f6(f.normal[1])} ${f6(f.normal[2])}`);
      out.push('    outer loop');
      for (const p of f.pts) out.push(`      vertex ${f6(p[0])} ${f6(p[1])} ${f6(p[2])}`);
      out.push('    endloop');
      out.push('  endfacet');
    }
    out.push(`endsolid ${name}`);
    return out.join('\n') + '\n';
  }

  const buf = Buffer.alloc(84 + facets.length * 50);
  buf.write(`atelier ${name}`.padEnd(80, ' ').slice(0, 80), 0, 'ascii');
  buf.writeUInt32LE(facets.length, 80);
  let o = 84;
  for (const f of facets) {
    for (let k = 0; k < 3; k++) { buf.writeFloatLE(f.normal[k], o); o += 4; }
    for (const p of f.pts) {
      for (let k = 0; k < 3; k++) { buf.writeFloatLE(p[k], o); o += 4; }
    }
    buf.writeUInt16LE(0, o);
    o += 2;
  }
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

/**
 * Read binary or ASCII STL.
 * @param {Uint8Array|Buffer|string} input
 * @returns {{vertices: number[][], faces: number[][], name: string, binary: boolean}}
 */
export function readSTL(input) {
  if (typeof input === 'string') return readAscii(input);
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input.buffer ?? input, input.byteOffset ?? 0, input.byteLength ?? input.length);
  // Heuristic: a binary STL declares its triangle count at byte 80 and the file
  // is exactly 84 + 50n bytes. Anything else is an ASCII file with a BOM.
  if (buf.length >= 84) {
    const n = buf.readUInt32LE(80);
    if (buf.length === 84 + n * 50) {
      const vertices = [];
      const faces = [];
      let o = 84;
      for (let i = 0; i < n; i++) {
        o += 12; // skip the stored normal; recomputed from the winding on build
        const base = vertices.length;
        for (let k = 0; k < 3; k++) {
          vertices.push([buf.readFloatLE(o), buf.readFloatLE(o + 4), buf.readFloatLE(o + 8)]);
          o += 12;
        }
        o += 2;
        faces.push([base, base + 1, base + 2]);
      }
      return { vertices, faces, name: buf.toString('ascii', 0, 80).trim(), binary: true };
    }
  }
  return readAscii(buf.toString('utf8'));
}

function readAscii(text) {
  const vertices = [];
  const faces = [];
  let current = [];
  for (const line of String(text).split(/\r?\n/)) {
    const t = line.trim();
    if (t.startsWith('solid ')) continue;
    if (t.startsWith('vertex')) {
      const [, x, y, z] = t.split(/\s+/);
      vertices.push([Number(x), Number(y), Number(z)]);
      current.push(vertices.length - 1);
    } else if (t.startsWith('endfacet')) {
      if (current.length === 3) faces.push(current);
      current = [];
    }
  }
  return { vertices, faces, name: 'ascii-stl', binary: false };
}
