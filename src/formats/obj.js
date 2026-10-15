// Wavefront OBJ + MTL writer/reader.
//
// OBJ has no scene graph worth the name, so tag identity travels in the material
// name (usemtl A-WALL-EXTR). That is what every DCC tool reads back, and it keeps
// the round trip lossless enough for re-import.

import { collectFacets, facetsByTag, hexRgb, f6 } from './common.js';

/**
 * @returns {{obj: string, mtl: string}}
 */
export function writeOBJ(model, opts = {}) {
  const { facets, materials } = collectFacets(model, opts);
  const byTag = facetsByTag(facets);
  const mtlName = opts.mtlName || 'model.mtl';

  const verts = [];
  const norms = [];
  const faces = [];
  const mtl = ['# atelier materials'];
  const seen = new Set();

  let vi = 1;
  let ni = 1;
  for (const [tag, list] of byTag) {
    for (const f of list) {
      const name = `${tag}__${f.material || 'default'}`.replace(/\s+/g, '_');
      // Three vertices per facet keeps normals flat and the file trivially correct;
      // OBJ does not require a shared pool and welding here would fight flat shading.
      for (const p of f.pts) verts.push(`v ${f6(p[0])} ${f6(p[1])} ${f6(p[2])}`);
      for (let k = 0; k < 3; k++) norms.push(`vn ${f6(f.normal[0])} ${f6(f.normal[1])} ${f6(f.normal[2])}`);
      faces.push(`usemtl ${name}`);
      faces.push(`f ${vi}//${ni} ${vi + 1}//${ni + 1} ${vi + 2}//${ni + 2}`);
      vi += 3;
      ni += 3;

      if (seen.has(name)) continue;
      seen.add(name);
      const m = materials[f.material] || {};
      const [r, g, b] = hexRgb(m.color).map((c) => +(c / 255).toFixed(4));
      const k = (m.metallic ?? 0) * 0.5;
      mtl.push(`newmtl ${name}`);
      mtl.push(`Kd ${r} ${g} ${b}`);
      mtl.push('Ka 0.1 0.1 0.1');
      mtl.push(`Ks ${k} ${k} ${k}`);
      mtl.push(`Ns ${Math.round((1 - (m.roughness ?? 0.8)) * 200)}`);
      if ((m.alpha ?? 1) < 0.999) mtl.push(`d ${f6(m.alpha)}`);
      mtl.push('');
    }
  }

  const header = [
    `# atelier export — ${model.doc.project?.name || 'model'}`,
    '# units: millimetres, Z-up',
    `mtllib ${mtlName}`,
    '',
  ];
  const obj = [...header, ...verts, ...norms, '', ...faces, ''].join('\n');
  return { obj, mtl: mtl.join('\n') + '\n', stats: { vertices: vi - 1, facets: ni / 3 } };
}

/** Read an OBJ (v/vn/f, usemtl ignored beyond grouping) into an indexed mesh. */
export function readOBJ(text) {
  const vertices = [];
  const faces = [];
  const lines = String(text).split(/\r?\n/);
  for (const line of lines) {
    if (!line || line[0] === '#') continue;
    const parts = line.trim().split(/\s+/);
    if (parts[0] === 'v') {
      vertices.push([Number(parts[1]), Number(parts[2]), Number(parts[3])]);
    } else if (parts[0] === 'f') {
      const idx = parts.slice(1).map((tok) => {
        const v = Number(tok.split('/')[0]);
        return v > 0 ? v - 1 : vertices.length + v; // OBJ allows negative (relative) indices
      });
      // fan-triangulate n-gons
      for (let i = 1; i + 1 < idx.length; i++) faces.push([idx[0], idx[i], idx[i + 1]]);
    }
  }
  return { vertices, faces, name: 'obj' };
}
