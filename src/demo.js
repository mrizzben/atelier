// The canonical demo model: a two-bedroom flat, built only through the public
// patch API exactly the way an agent would build it.
//
// This is the fixture for tests, GPU budget checks, drawing snapshots and the
// `npm run demo` walkthrough. Keep it realistic: architects judge a design tool
// by whether the plan looks like a plan.

import { Model } from './core/model.js';

const EXT = 200; // exterior wall thickness
const INT = 100; // partition
const H = 2700;

/** Component category -> tag. */
const CAT_TAG = { door: 'A-DOOR', window: 'A-GLAZ', casework: 'I-CASE', furniture: 'I-FURN', fixture: 'P-FIXT', appliance: 'P-FIXT', generic: 'I-FURN' };

export function buildDemo({ name = 'Demo flat — Two bedroom' } = {}) {
  const m = Model.create({ name });
  m.doc.project.description = 'Two-bedroom flat, 10.8 x 8.2 m envelope. Built entirely from agent patches.';
  m.doc.project.author = 'atelier demo';
  // fixed timestamp: the fixture must serialise byte-identically every run
  m.doc.project.created = '2026-01-01T00:00:00.000Z';

  const wall = (path, thickness = INT, tag = thickness > INT ? 'A-WALL-EXTR' : 'A-WALL-INTR') => m.add('wall', { path, thickness, height: H, tag });

  // ---------------------------------------------------------------- shell
  const shell = [
    wall([[0, 0], [10800, 0]], EXT),           // south
    wall([[10800, 0], [10800, 8200]], EXT),     // east
    wall([[10800, 8200], [0, 8200]], EXT),      // north
    wall([[0, 8200], [0, 0]], EXT),             // west
  ];
  const [south, east, north, west] = shell;

  // ------------------------------------------------------------ partitions
  const spine = wall([[6200, 0], [6200, 8200]]);        // living | bedrooms
  const westCorridor = wall([[0, 5000], [6200, 5000]]); // living | hall + bath
  const bathWall = wall([[3600, 5000], [3600, 8200]]);  // hall | bath
  const bedDivider = wall([[6200, 4600], [10800, 4600]]);
  void bedDivider;

  // ------------------------------------------------------------- openings
  // entry: up the west wall, measured from the north-west corner
  m.add('opening', { host: west.id, along: 1500, width: 1000, height: 2100, sill: 0, type: 'door', tag: 'A-DOOR', component: 'door-single-1000' });
  // living room glazing on the south facade
  m.add('opening', { host: south.id, along: 1500, width: 1200, height: 1500, sill: 900, type: 'window', tag: 'A-GLAZ', component: 'window-fixed-1200' });
  m.add('opening', { host: south.id, along: 4200, width: 1800, height: 1500, sill: 900, type: 'window', tag: 'A-GLAZ', component: 'window-sliding-1800' });
  // bedroom glazing on the east facade
  m.add('opening', { host: east.id, along: 1500, width: 1200, height: 1500, sill: 900, type: 'window', tag: 'A-GLAZ', component: 'window-fixed-1200' });
  m.add('opening', { host: east.id, along: 6500, width: 1200, height: 1500, sill: 900, type: 'window', tag: 'A-GLAZ', component: 'window-fixed-1200' });
  // bathroom window, small and high
  m.add('opening', { host: north.id, along: 900, width: 600, height: 600, sill: 1500, type: 'window', tag: 'A-GLAZ', component: 'window-fixed-1200' });
  // bedroom doors off the spine wall
  m.add('opening', { host: spine.id, along: 2000, width: 900, height: 2100, sill: 0, type: 'door', tag: 'A-DOOR', component: 'door-single-900' });
  m.add('opening', { host: spine.id, along: 6500, width: 900, height: 2100, sill: 0, type: 'door', tag: 'A-DOOR', component: 'door-single-900' });
  // cased opening living <-> hall, and the bathroom door
  // (bathWall runs 5000..8200, so `along` is measured from y = 5000)
  m.add('opening', { host: westCorridor.id, along: 2500, width: 1200, height: 2100, sill: 0, type: 'pass', tag: 'A-DOOR' });
  m.add('opening', { host: bathWall.id, along: 1500, width: 800, height: 2100, sill: 0, type: 'door', tag: 'A-DOOR', component: 'door-single-900' });

  // ---------------------------------------------------------------- slab
  m.add('slab', {
    outline: [[0, 0], [10800, 0], [10800, 8200], [0, 8200]],
    thickness: 200, top: 0, tag: 'A-FLOR',
  });

  // ---------------------------------------------------------------- rooms
  const room = (outline, rname, number, program) => m.add('space', { outline, name: rname, number, program, height: H, tag: 'A-AREA' });
  const inset = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
  room(inset(100, 100, 6150, 4950), 'Living / Kitchen', '01', 'habitable');
  room(inset(100, 5050, 3550, 8150), 'Hall', '02', 'circulation');
  room(inset(3650, 5050, 6150, 8150), 'Bathroom', '03', 'wet');
  room(inset(6250, 100, 10700, 4550), 'Bedroom 1', '04', 'habitable');
  room(inset(6250, 4650, 10700, 8150), 'Bedroom 2', '05', 'habitable');

  // ------------------------------------------------------------ component
  const place = (component, x, y, rot = 0, extra = {}, z = 0) => {
    const comp = m.doc.components[component];
    if (!comp) throw new Error(`demo references unknown component ${component}`);
    return m.add('instance', { component, pos: [x, y, z], rot, tag: CAT_TAG[comp.category] || 'I-FURN', ...extra });
  };

  // living / kitchen
  place('sofa-3', 2000, 2400, 0);
  place('table-dining-6', 4600, 1300, 0);
  place('chair', 4100, 1300, 90);
  place('chair', 4100, 1900, 90);
  place('chair', 5100, 1300, -90);
  place('chair', 5100, 1900, -90);
  place('counter-run', 1700, 4700, 180, { params: { len: 2400, doors: 4 } });
  place('upper-run', 1700, 4780, 180, { params: { len: 2400, doors: 3 } }, 1450);
  place('fridge', 3050, 4720, 180);

  // bedroom 1
  place('bed-double', 8800, 1900, 180);
  place('wardrobe', 10500, 900, 90, { params: { len: 1800 } });
  // bedroom 2
  place('bed-double', 8800, 6300, 180);
  place('wardrobe', 6900, 7900, 0, { params: { len: 1800 } });

  // bathroom
  place('wc', 4000, 7900, 180);
  place('basin', 4300, 5200, 0);
  place('shower-900', 5700, 7800, 180);

  // ---------------------------------------------------------------- scenes
  m.doc.scenes.push(
    { id: 'SC-2', name: 'Plan — Level 1', camera: { mode: 'top', target: [5400, 4100, 0], distance: 16000 }, style: { mode: 'shaded', edges: true }, sections: [], hiddenTags: ['A-ROOF'], time: null },
    { id: 'SC-3', name: 'Afternoon sun', camera: { mode: 'iso', target: [5400, 4100, 0], distance: 22000, azimuth: 225, elevation: 22 }, style: { mode: 'shaded', edges: true }, sections: [], hiddenTags: [], time: '2026-06-21T15:00' },
  );

  return m;
}

export const DEMO_ENVELOPE = { width: 10800, depth: 8200, height: H };
