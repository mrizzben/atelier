// Document schema for the atelier/1 format, plus normalisation and validation.
//
// Vocabulary (shared by every tool, agent or human):
//   level     storey: { id, name, elevation (mm, +up), height }
//   tag       layer equivalent: { id, name, color, visible }
//   material  { id, name, color '#rrggbb', roughness 0..1, metallic 0..1 }
//   component parametric catalog item: { id, name, category, gen, params }
//   entity    anything drawn: wall, opening, slab, column, beam, stair,
//             space (room), instance (component placement), mesh, group
//
// All lengths in mm, angles in degrees, Z-up. See src/core/units.js.

export const FORMAT = 'atelier/1';

export const KIND_PREFIX = {
  wall: 'W', opening: 'O', slab: 'S', column: 'C', beam: 'B', stair: 'T',
  space: 'R', instance: 'I', mesh: 'M', group: 'G',
};

export const KINDS = Object.keys(KIND_PREFIX);

/** Per-kind required numeric fields and their defaults. */
const SPEC = {
  wall: {
    required: ['path'],
    defaults: { thickness: 200, height: 2700, justify: 'center', base: 0, openings: [] },
  },
  opening: {
    required: ['host', 'width'],
    // NOTE: the sub-type is `type`, not `kind` — `kind` is reserved for the
    // entity kind itself, and letting them collide silently lost geometry
    // before this was caught.
    defaults: { height: 2100, sill: 0, along: 0, shape: 'rect', edge: 'center', type: 'door' },
  },
  slab: {
    required: ['outline'],
    defaults: { holes: [], thickness: 200, top: 0, slope: null },
  },
  column: {
    required: ['at'],
    defaults: { w: 300, d: 300, shape: 'rect', base: 0, height: 2700 },
  },
  beam: {
    required: ['from', 'to'],
    defaults: { z: 2700, w: 200, d: 400 },
  },
  stair: {
    required: ['at'],
    defaults: { dir: 0, width: 1000, rise: 178, tread: 280, count: 16, base: 0 },
  },
  space: {
    required: ['outline'],
    defaults: { height: 2700, program: 'unspecified' },
  },
  instance: {
    required: ['component'],
    defaults: { pos: [0, 0, 0], rot: 0, params: {} },
  },
  mesh: {
    required: ['vertices', 'faces'],
    defaults: { source: 'imported' },
  },
  group: {
    required: ['children'],
    defaults: {},
  },
};

const UNITLESS = new Set(['path', 'outline', 'holes', 'at', 'from', 'to', 'pos', 'openings', 'children']);

export class SchemaError extends Error {
  constructor(message, { kind, field } = {}) {
    super(message);
    this.name = 'SchemaError';
    this.kind = kind;
    this.field = field;
  }
}

/**
 * Normalise a raw entity object into a valid entity (without an id).
 * Unknown keys are preserved under `meta` so agents can stash their own data.
 */
export function normaliseEntity(kind, props = {}) {
  const spec = SPEC[kind];
  if (!spec) throw new SchemaError(`unknown entity kind ${JSON.stringify(kind)}`, { kind });
  for (const f of spec.required) {
    if (props[f] === undefined || props[f] === null) {
      throw new SchemaError(`${kind}: missing required field "${f}"`, { kind, field: f });
    }
  }
  const out = { kind, ...spec.defaults, ...props };
  out.tag = props.tag ?? defaultTagFor(kind);
  return out;
}

export function defaultTagFor(kind) {
  return {
    wall: 'A-WALL', opening: 'A-DOOR', slab: 'A-FLOR', column: 'S-COLS',
    beam: 'S-BEAM', stair: 'A-FLOR-STRS', space: 'A-AREA', instance: 'I-FURN',
    mesh: 'A-MESH', group: 'A-GRUP',
  }[kind] || 'A-GENL';
}

/** Tag list seeded into a new document (AIA-ish CAD layer names). */
export const DEFAULT_TAGS = [
  ['A-WALL', 'Walls', '#8a8a8a'],
  ['A-WALL-EXTR', 'Exterior walls', '#6f6f6f'],
  ['A-WALL-INTR', 'Interior partitions', '#a0a0a0'],
  ['A-DOOR', 'Doors', '#b5651d'],
  ['A-GLAZ', 'Windows', '#3f7fbf'],
  ['A-FLOR', 'Floors and slabs', '#c9c2b4'],
  ['A-FLOR-STRS', 'Stairs', '#9c8f7a'],
  ['A-ROOF', 'Roof', '#7a5c48'],
  ['A-AREA', 'Rooms', '#d9e6c5'],
  ['S-COLS', 'Columns', '#555555'],
  ['S-BEAM', 'Beams', '#666666'],
  ['I-FURN', 'Furniture', '#c58f5a'],
  ['I-CASE', 'Casework and joinery', '#b07a3f'],
  ['P-FIXT', 'Plumbing fixtures', '#8fb8c9'],
  ['E-LITE', 'Lighting', '#e0d08a'],
  ['A-MESH', 'Imported meshes', '#7f7fb0'],
  ['A-ANNO', 'Annotation', '#202020'],
];

export function defaultTags() {
  return DEFAULT_TAGS.map(([id, name, color]) => ({ id, name, color, visible: true }));
}

export const DEFAULT_MATERIALS = {
  'concrete': { name: 'Concrete', color: '#c8c8c4', roughness: 0.9 },
  'plaster': { name: 'Plaster', color: '#f2efe9', roughness: 0.85 },
  'brick': { name: 'Brick', color: '#a8674f', roughness: 0.9 },
  'timber': { name: 'Timber', color: '#c19a6b', roughness: 0.7 },
  'oak': { name: 'Oak', color: '#b8874f', roughness: 0.6 },
  'steel': { name: 'Steel', color: '#9aa0a6', roughness: 0.4, metallic: 0.8 },
  'aluminium': { name: 'Aluminium', color: '#c0c5c9', roughness: 0.35, metallic: 0.9 },
  'glass': { name: 'Glass', color: '#a9cfe0', roughness: 0.05, metallic: 0.0, alpha: 0.35 },
  'gypsum': { name: 'Gypsum board', color: '#f7f5f2', roughness: 0.95 },
  'tile': { name: 'Tile', color: '#dfe3e4', roughness: 0.25 },
  'terrazzo': { name: 'Terrazzo', color: '#ded6c8', roughness: 0.35 },
  'paint-white': { name: 'Paint, white', color: '#fbfaf7', roughness: 0.85 },
  'paint-warm': { name: 'Paint, warm grey', color: '#d8d2c8', roughness: 0.85 },
  'fabric': { name: 'Fabric', color: '#7d8b93', roughness: 0.95 },
  'brass': { name: 'Brass', color: '#c8a75b', roughness: 0.3, metallic: 0.9 },
  'water': { name: 'Water', color: '#8fc3d6', roughness: 0.02, alpha: 0.4 },
};

export function defaultMaterials() {
  return Object.fromEntries(
    Object.entries(DEFAULT_MATERIALS).map(([id, m]) => [id, { id, metallic: 0, alpha: 1, category: 'generic', cost_per_m2: 0, ...m }]),
  );
}

/** Parametric catalog. Each `gen` is implemented in src/core/components.js. */
export const DEFAULT_COMPONENTS = [
  { id: 'door-single-900', name: 'Single door 900', category: 'door', gen: 'door', params: { w: 900, h: 2100, leaf: 40, swing: 'left' } },
  { id: 'door-single-1000', name: 'Single door 1000 (accessible)', category: 'door', gen: 'door', params: { w: 1000, h: 2100, leaf: 40, swing: 'left' } },
  { id: 'door-double-1800', name: 'Double door 1800', category: 'door', gen: 'door', params: { w: 1800, h: 2100, leaf: 40, double: true } },
  { id: 'window-fixed-1200', name: 'Fixed window 1200x1500', category: 'window', gen: 'window', params: { w: 1200, h: 1500, frame: 60, mullions: 0, sill: 900 } },
  { id: 'window-sliding-1800', name: 'Sliding window 1800x1500', category: 'window', gen: 'window', params: { w: 1800, h: 1500, frame: 60, mullions: 1, sill: 900 } },
  { id: 'counter-run', name: 'Base cabinet run', category: 'casework', gen: 'cabinetRun', params: { depth: 600, height: 900, toe: 100, doors: 3 } },
  { id: 'upper-run', name: 'Wall cabinet run', category: 'casework', gen: 'cabinetRun', params: { depth: 350, height: 720, toe: 0, doors: 3, wall: true } },
  { id: 'wardrobe', name: 'Wardrobe', category: 'casework', gen: 'cabinetRun', params: { depth: 600, height: 2400, toe: 0, doors: 2 } },
  { id: 'sofa-3', name: 'Sofa, 3 seat', category: 'furniture', gen: 'sofa', params: { w: 2200, d: 900, h: 750 } },
  { id: 'table-dining-6', name: 'Dining table for 6', category: 'furniture', gen: 'table', params: { w: 1800, d: 900, h: 750 } },
  { id: 'chair', name: 'Chair', category: 'furniture', gen: 'chair', params: { w: 480, d: 520, h: 880 } },
  { id: 'bed-double', name: 'Double bed', category: 'furniture', gen: 'bed', params: { w: 1500, d: 2000, h: 900 } },
  { id: 'wc', name: 'WC', category: 'fixture', gen: 'wc', params: { w: 380, d: 700, h: 800 } },
  { id: 'basin', name: 'Wash basin', category: 'fixture', gen: 'basin', params: { w: 600, d: 450, h: 850 } },
  { id: 'shower-900', name: 'Shower 900', category: 'fixture', gen: 'shower', params: { w: 900, d: 900, h: 2100 } },
  { id: 'bathtub', name: 'Bathtub', category: 'fixture', gen: 'tub', params: { w: 1700, d: 750, h: 560 } },
  { id: 'fridge', name: 'Refrigerator', category: 'appliance', gen: 'box', params: { w: 700, d: 700, h: 1800 } },
  { id: 'box', name: 'Generic box', category: 'generic', gen: 'box', params: { w: 1000, d: 1000, h: 1000 } },
];

export function defaultComponents() {
  return Object.fromEntries(DEFAULT_COMPONENTS.map((c) => [c.id, { material: null, ...c }]));
}

/** A new, empty document with one storey. */
export function newDocument({ name = 'Untitled', unit = 'mm', levels } = {}) {
  return {
    format: FORMAT,
    project: {
      name,
      units: unit,
      north: 0,
      jurisdiction: 'IBC-2021',
      description: '',
      author: '',
      created: new Date().toISOString(),
    },
    levels: levels ?? [{ id: 'L1', name: 'Level 1', elevation: 0, height: 2700 }],
    tags: defaultTags(),
    materials: defaultMaterials(),
    components: defaultComponents(),
    entities: [],
    scenes: [
      { id: 'SC-1', name: 'Overview', camera: { mode: 'iso', target: [0, 0, 0], distance: 12000, azimuth: 315, elevation: 30 }, style: { mode: 'shaded', edges: true }, sections: [], hiddenTags: [], time: null },
    ],
  };
}

// ------------------------------------------------------------- validation
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isPt = (p) => Array.isArray(p) && p.length >= 2 && isNum(p[0]) && isNum(p[1]);

/**
 * Structural validation. Returns `{ ok, errors, warnings, issues }`.
 * `errors` make the document unusable; `warnings` are legal but suspicious.
 */
export function validateDocument(doc) {
  const issues = [];
  const err = (code, message, id) => issues.push({ level: 'error', code, message, id });
  const warn = (code, message, id) => issues.push({ level: 'warning', code, message, id });

  if (!doc || typeof doc !== 'object') return finish(issues, [{ level: 'error', code: 'doc.missing', message: 'document is not an object' }]);
  if (doc.format !== FORMAT) warn('doc.format', `format is ${JSON.stringify(doc.format)}, expected ${FORMAT}`);
  if (!Array.isArray(doc.entities)) err('doc.entities', 'document has no entities array');

  const levels = doc.levels || [];
  if (!levels.length) err('levels.none', 'document has no levels (storeys)');
  const levelIds = new Set();
  for (const l of levels) {
    if (levelIds.has(l.id)) err('levels.duplicate', `duplicate level id ${l.id}`, l.id);
    levelIds.add(l.id);
    if (!isNum(l.elevation)) err('levels.elevation', `level ${l.id} has non-numeric elevation`, l.id);
    if (!isNum(l.height) || l.height <= 0) err('levels.height', `level ${l.id} needs a positive height`, l.id);
  }

  const tagIds = new Set((doc.tags || []).map((t) => t.id));
  const matIds = new Set(Object.keys(doc.materials || {}));
  const compIds = new Set(Object.keys(doc.components || {}));
  const seen = new Set();
  const byId = new Map();

  for (const e of doc.entities || []) {
    if (!e.id) { err('entity.id', 'entity without an id', e.kind); continue; }
    if (seen.has(e.id)) err('entity.duplicate', `duplicate entity id ${e.id}`, e.id);
    seen.add(e.id);
    byId.set(e.id, e);
    if (!KINDS.includes(e.kind)) err('entity.kind', `entity ${e.id} has unknown kind ${e.kind}`, e.id);
    if (e.level && !levelIds.has(e.level)) err('entity.level', `entity ${e.id} references unknown level ${e.level}`, e.id);
    if (e.tag && !tagIds.has(e.tag)) warn('entity.tag', `entity ${e.id} references unknown tag ${e.tag}`, e.id);
    if (e.material && !matIds.has(e.material)) warn('entity.material', `entity ${e.id} references unknown material ${e.material}`, e.id);

    switch (e.kind) {
      case 'wall': {
        if (!Array.isArray(e.path) || e.path.length < 2 || !e.path.every(isPt)) err('wall.path', `wall ${e.id} needs a path of 2+ points`, e.id);
        if (!(e.thickness > 0)) err('wall.thickness', `wall ${e.id} needs thickness > 0`, e.id);
        if (!(e.height > 0)) err('wall.height', `wall ${e.id} needs height > 0`, e.id);
        if (e.path && wallLength(e) < 1) warn('wall.zero', `wall ${e.id} has near-zero length`, e.id);
        break;
      }
      case 'opening': {
        const host = byId.get(e.host);
        if (!host || host.kind !== 'wall') err('opening.host', `opening ${e.id} host ${e.host} is not a wall in this document`, e.id);
        else {
          const L = wallLength(host);
          if (!(e.width > 0)) err('opening.width', `opening ${e.id} needs width > 0`, e.id);
          if (e.along - e.width / 2 < -1 || e.along + e.width / 2 > L + 1) {
            warn('opening.range', `opening ${e.id} extends beyond its host wall (${Math.round(e.along)}±${e.width / 2} of ${Math.round(L)})`, e.id);
          }
          if (e.sill + e.height > host.height + 1) warn('opening.tall', `opening ${e.id} is taller than the wall (head ${Math.round(e.sill + e.height)} > ${host.height})`, e.id);
        }
        break;
      }
      case 'slab':
      case 'space': {
        if (!Array.isArray(e.outline) || e.outline.length < 3 || !e.outline.every(isPt)) err(`${e.kind}.outline`, `${e.kind} ${e.id} needs a closed outline of 3+ points`, e.id);
        if (e.kind === 'slab' && !(e.thickness > 0)) err('slab.thickness', `slab ${e.id} needs thickness > 0`, e.id);
        break;
      }
      case 'instance': {
        if (!compIds.has(e.component)) err('instance.component', `instance ${e.id} references unknown component ${e.component}`, e.id);
        break;
      }
      case 'mesh': {
        const n = (e.vertices || []).length;
        for (const f of e.faces || []) {
          for (const i of f) if (!(Number.isInteger(i) && i >= 0 && i < n)) { err('mesh.index', `mesh ${e.id} face index out of range`, e.id); break; }
        }
        break;
      }
      case 'group': {
        for (const c of e.children || []) if (!seen.has(c) && !(doc.entities || []).some((x) => x.id === c)) err('group.child', `group ${e.id} references missing child ${c}`, e.id);
        break;
      }
      default: break;
    }
  }
  return finish(issues);
}

function finish(issues, pre = []) {
  const all = [...pre, ...issues];
  const errors = all.filter((i) => i.level === 'error');
  const warnings = all.filter((i) => i.level === 'warning');
  return { ok: errors.length === 0, errors, warnings, issues: all };
}

/** Total centreline length of a wall in mm. */
export function wallLength(wall) {
  let L = 0;
  for (let i = 1; i < wall.path.length; i++) L += Math.hypot(wall.path[i][0] - wall.path[i - 1][0], wall.path[i][1] - wall.path[i - 1][1]);
  return L;
}

export const SPEC_BY_KIND = SPEC;
export { UNITLESS };
