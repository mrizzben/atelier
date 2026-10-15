import { Model } from './src/core/model.js';
import { writeIFC } from './src/formats/ifc.js';
import { writeDXF, readDXF } from './src/formats/dxf.js';
import { writeSVG } from './src/formats/svg.js';

export function oddModel() {
  const m = Model.create({ name: 'Odd geometry' });
  m.doc.project.created = '2026-01-01T00:00:00.000Z';
  m.doc.project.description = 'Stress fixture: sloped slab, round column, bent wall, holed slab.';
  const wall = m.add('wall', { path: [[0, 0], [4000, 0], [4000, 3000]], thickness: 200, height: 3000, tag: 'A-WALL-EXTR', justify: 'left' });
  m.add('opening', { host: wall.id, along: 2000, width: 900, height: 2100, sill: 0, type: 'door', tag: 'A-DOOR', component: 'door-single-900' });
  m.add('opening', { host: wall.id, along: 5200, width: 1200, height: 1500, sill: 900, type: 'window', tag: 'A-GLAZ', component: 'window-fixed-1200' });
  m.add('slab', { outline: [[-500, -500], [5000, -500], [5000, 4000], [-500, 4000]], thickness: 250, top: 300, tag: 'A-ROOF', slope: { angle: 3, dir: 0, pivot: [0, 0] } });
  m.add('slab', { outline: [[0, 0], [6000, 0], [6000, 5000], [0, 5000]], thickness: 200, top: 0, tag: 'A-FLOR', holes: [[[1000, 1000], [2000, 1000], [2000, 2000], [1000, 2000]], [[3000, 3000], [4500, 3000], [4500, 4200], [3000, 4200]]] });
  m.add('column', { at: [6500, 6500], w: 600, d: 600, shape: 'circle', height: 3000, tag: 'S-COLS' });
  m.add('column', { at: [800, 6500], w: 400, d: 400, shape: 'rect', height: 3000, tag: 'S-COLS' });
  m.add('beam', { from: [800, 6500], to: [6500, 6500], z: 2800, w: 200, d: 400, tag: 'S-BEAM' });
  m.add('stair', { at: [8000, 1000], dir: 0, width: 1000, rise: 178, tread: 280, count: 8, tag: 'A-FLOR-STRS' });
  m.add('space', { outline: [[200, 200], [5800, 200], [5800, 4800], [200, 4800]], name: 'Hall', number: '01', program: 'circulation', height: 3000, tag: 'A-AREA' });
  m.add('instance', { component: 'chair', pos: [2000, 2000], rot: 30, tag: 'I-FURN' });
  return m;
}

const m = oddModel();
const v = m.validate();
console.log('validate', v.ok, v.errors.length, JSON.stringify(v.warnings.slice(0,3)));
const a = writeIFC(m, {});
const b = writeIFC(m, {});
console.log('ifc bytes', a.length, 'det', a===b, 'walls', (a.match(/IFCWALLSTANDARDCASE\(/g)||[]).length, 'model walls', m.ofKind('wall').length);
console.log('openings', (a.match(/IFCOPENINGELEMENT\(/g)||[]).length, 'doors', (a.match(/IFCDOOR\(/g)||[]).length, 'windows', (a.match(/IFCWINDOW\(/g)||[]).length);
const defs = new Set([...a.matchAll(/^#(\d+)=/gm)].map(x=>x[1]));
console.log('unresolved', [...a.matchAll(/#(\d+)/g)].map(x=>x[1]).filter(r=>!defs.has(r)).length);
const stripped = a.replace(/'(?:[^']|'')*'/g, "''");
console.log('parens', (stripped.match(/\(/g)||[]).length, (stripped.match(/\)/g)||[]).length);
console.log('bad tokens', (a.match(/undefined|NaN|Infinity|null/g)||[]).slice(0,4));
const dxf = writeDXF(m, {});
const r = readDXF(dxf);
console.log('dxf bytes', dxf.length, 'layers', r.layers.length, 'visible tags', m.doc.tags.filter(t=>t.visible!==false).length, 'entities', r.entities.length, 'units', r.units);
const names = new Set(r.layers.map(l=>l.name));
console.log('outside layers', r.entities.filter(e=>!names.has(e.layer)).length);
console.log('dxf3d', (()=>{const d=writeDXF(m,{mode:'3d'}); const rr=readDXF(d); const n2=new Set(rr.layers.map(l=>l.name)); return [d.length, rr.entities.length, rr.entities.filter(e=>!n2.has(e.layer)).length, d===writeDXF(m,{mode:'3d'})];})());
const svg = writeSVG(m, {});
console.log('svg bytes', svg.length, svg.startsWith('<svg'), svg.includes('viewBox="0 0 420 297"'), svg.includes('id="titleblock"'), /NaN|Infinity|undefined/.test(svg), svg===writeSVG(m,{}));
console.log(svg.match(/<g id="view-[a-z-]+"[^>]*>/g));
