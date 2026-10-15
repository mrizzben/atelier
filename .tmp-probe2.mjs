import { Model } from './src/core/model.js';
import { writeIFC } from './src/formats/ifc.js';
import { volumeOfEntity } from './src/core/standards.js';

// one sloped slab, nothing else
const m = Model.create({ name: 'slope' });
m.doc.project.created = '2026-01-01T00:00:00.000Z';
const slab = m.add('slab', { outline: [[0, 0], [4000, 0], [4000, 3000], [0, 3000]], thickness: 250, top: 200, tag: 'A-ROOF', slope: { angle: 5, dir: 30, pivot: [1000, 500] } });
const ifc = writeIFC(m, {});
const ents = new Map();
for (const line of ifc.split('\n')) {
  const mm2 = /^#(\d+)= ([A-Z0-9]+)\((.*)\);$/.exec(line);
  if (mm2) ents.set(mm2[1], { type: mm2[2], args: mm2[3] });
}
console.log(ents.get([...ents.keys()].find(k => ents.get(k).type === 'IFCSLAB')).args);
console.log(ents.get([...ents.keys()].find(k => ents.get(k).type === 'IFCEXTRUDEDAREASOLID')).args);
const paren = (arg) => arg.slice(arg.indexOf('(') + 1, arg.lastIndexOf(')'));
const pt = (ref) => paren(ents.get(ref.replace('#', '')).args).split(',').map(Number);
const dirOf = pt;
const ex = [...ents.entries()].find(([, v]) => v.type === 'IFCEXTRUDEDAREASOLID');
const [profRef, posRef, dirRef, depthS] = ex[1].args.split(/,(?![^(]*\))/);
const pos = ents.get(posRef.replace('#',''));
const [locRef, axisRef, refRef] = pos.args.split(',');
const loc = pt(locRef), n = dirOf(axisRef), u = dirOf(refRef);
const cross = (a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
const w = cross(n, u);
const cur = ents.get(ents.get(profRef.replace('#','')).args.split(',')[2].replace('#',''));
const pts = cur.args.replace(/[()]/g,'').split(',').map(r => pt(r));
const world = pts.map(p => [loc[0]+u[0]*p[0]+w[0]*p[1], loc[1]+u[1]*p[0]+w[1]*p[1], loc[2]+u[2]*p[0]+w[2]*p[1]]);
let A = [0,0,0];
for (let i=0;i<world.length;i++){ const a=world[i], b=world[(i+1)%world.length]; A=[A[0]+(a[1]*b[2]-a[2]*b[1])/2, A[1]+(a[2]*b[0]-a[0]*b[2])/2, A[2]+(a[0]*b[1]-a[1]*b[0])/2]; }
const dLocal = dirOf(dirRef); const depth = Number(depthS);
const g = [ (u[0]*dLocal[0]+w[0]*dLocal[1]+n[0]*dLocal[2])*depth, (u[1]*dLocal[0]+w[1]*dLocal[1]+n[1]*dLocal[2])*depth, (u[2]*dLocal[0]+w[2]*dLocal[1]+n[2]*dLocal[2])*depth ];
const Aabs = Math.hypot(...A);
const V = Math.abs(g[0]*A[0]+g[1]*A[1]+g[2]*A[2])/1e9;
console.log('ifc volume', V.toFixed(9), 'model volume', volumeOfEntity(m, slab));
console.log('local dir', dLocal, 'depth', depth, '|g|', Math.hypot(...g));
console.log('loc', loc, 'n', n, 'u', u, 'w', w);
console.log('profile pts', pts.slice(0,3));
console.log('world', world.slice(0,3));
console.log('A', A, 'Aabs', Aabs, 'depth', depth, 'g', g);
