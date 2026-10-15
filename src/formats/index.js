// Format registry. `exportTo` and `importFrom` are the only entry points other
// modules need; src/api/index.js imports the individual writers lazily so a
// missing module degrades to a clean tool error instead of a startup failure.
//
// svg.js and dxf.js live alongside these and are imported on demand.

export const FORMATS = {
  json: { ext: 'json', mime: 'application/json', lossless: true, note: 'native atelier/1 document; the only lossless round trip' },
  ifc: { ext: 'ifc', mime: 'application/x-step', lossless: false, note: 'IFC4 for BIM coordination; openings and spaces survive, styles and exact materials do not' },
  dxf: { ext: 'dxf', mime: 'application/dxf', lossless: false, note: 'AutoCAD R12 linework, one layer per tag; drawings and 3D faces' },
  gltf: { ext: 'gltf', mime: 'model/gltf+json', lossless: false, note: 'glTF 2.0, one mesh per tag, embedded buffer' },
  obj: { ext: 'obj', mime: 'text/plain', lossless: false, note: 'Wavefront OBJ + MTL; tag identity rides in the material name' },
  stl: { ext: 'stl', mime: 'model/stl', lossless: false, note: 'fabrication only: no layers, materials or units' },
  svg: { ext: 'svg', mime: 'image/svg+xml', lossless: false, note: 'vector drawings (plan/elevation/section) on a titled sheet' },
  png: { ext: 'png', mime: 'image/png', lossless: false, note: 'viewport raster; produced by the browser viewer, never headless' },
};

/**
 * Write a model in a named format.
 * @param {string} format one of FORMATS
 * @param {object} model
 * @param {object} [opts] passed through to the writer
 * @returns {Promise<{format: string, ext: string, data: string|Uint8Array, note: string}>}
 */
export async function exportTo(format, model, opts = {}) {
  const key = String(format).toLowerCase();
  if (!FORMATS[key]) throw new Error(`unknown format ${JSON.stringify(format)}; known: ${Object.keys(FORMATS).join(', ')}`);
  if (key === 'json') return { format: key, ext: 'json', data: model.serialize(true), note: FORMATS.json.note };
  if (key === 'svg') {
    const { writeSVG } = await import('./svg.js');
    return { format: key, ext: 'svg', data: await writeSVG(model, opts), note: FORMATS.svg.note };
  }
  const mod = await import(`./${key}.js`);
  const fn = { ifc: 'writeIFC', dxf: 'writeDXF', gltf: 'writeGLTF', obj: 'writeOBJ', stl: 'writeSTL' }[key];
  const out = await mod[fn](model, opts);
  // OBJ returns {obj, mtl}: the caller gets the OBJ and finds the MTL beside it
  if (out && typeof out === 'object' && !(out instanceof Uint8Array) && 'obj' in out) {
    return { format: key, ext: 'obj', data: out.obj, sidecar: { ext: 'mtl', data: out.mtl }, note: FORMATS.obj.note };
  }
  return { format: key, ext: FORMATS[key].ext, data: out, note: FORMATS[key].note };
}

/**
 * Read geometry from a format into `{vertices, faces}` for a `mesh` entity.
 * Drawing formats (dxf, svg) return linework and are reported as such.
 */
export async function importFrom(format, data) {
  const key = String(format).toLowerCase();
  const map = { obj: ['obj', 'readOBJ'], stl: ['stl', 'readSTL'], gltf: ['gltf', 'readGLTF'], dxf: ['dxf', 'readDXF'] };
  if (key === 'json') {
    const { Model } = await import('../core/model.js');
    return { kind: 'document', model: Model.fromJSON(typeof data === 'string' ? data : data.toString('utf8')) };
  }
  if (!map[key]) throw new Error(`cannot import ${JSON.stringify(format)}; known: json, ${Object.keys(map).join(', ')}`);
  const [mod, fn] = map[key];
  const m = await import(`./${mod}.js`);
  if (typeof m[fn] !== 'function') throw new Error(`formats/${mod}.js exports no ${fn}()`);
  const out = await m[fn](data);
  if (key === 'dxf') return { kind: 'linework', layers: out.layers, entities: out.entities };
  return { kind: 'mesh', ...out };
}
