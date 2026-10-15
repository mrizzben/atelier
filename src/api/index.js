// The agent surface: one registry of tools, consumed by the MCP server, the CLI
// and the HTTP/viewer server. Nothing else in the repo invents its own API.
//
// Rules for adding a tool here:
//   1. It must have an `inputSchema` — otherwise an agent cannot discover it.
//   2. It returns plain JSON-able data, or a written file plus a small summary.
//      Never return a whole model (that is what `model.query` is for).
//   3. Failures are returned, not thrown: {ok:false, error:{code,message,hint}}.
//   4. Format writers are imported lazily so a missing writer degrades to a
//      clean error instead of breaking startup.
//
// Every tool is namespaced `atelier.<verb>` when exposed over MCP, but the
// registry keys here are short (`model.query`) and the CLI accepts either.

import { Model } from '../core/model.js';
import { buildModel, buildEntity, openingPlacement } from '../core/build.js';
import { tessellate, checkBudget, raycast, GPU_BUDGET, STRIDE } from '../core/tessellate.js';
import { plan, elevation, section, drawingToSVG } from '../core/draw.js';
import {
  audit, RULES, doorSchedule, windowSchedule, roomSchedule, wallSchedule,
  componentSchedule, materialTakeoff, estimate, quantitySummary, volumeOf,
  volumeOfEntity, spaceArea, spacesForOpening, minBoxDimensions,
} from '../core/standards.js';
import { wallLength, newDocument, validateDocument } from '../core/schema.js';
import { parseLength } from '../core/units.js';
import { buildDemo } from '../demo.js';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve, relative } from 'node:path';

// ---------------------------------------------------------------- session
/**
 * A session is one open document plus the directory relative paths resolve
 * against. The server keeps exactly one and serialises access, which is what
 * makes concurrent agent writes safe: each patch is atomic on its own.
 */
export class Session {
  constructor({ model, cwd = process.cwd(), readOnly = false } = {}) {
    this.model = model ?? Model.create();
    this.cwd = cwd;
    this.readOnly = readOnly;
    this.dirty = false;
    this.createdAt = new Date().toISOString();
  }
  static demo(opts = {}) { return new Session({ ...opts, model: buildDemo() }); }
  resolve(path) {
    const abs = resolve(this.cwd, path);
    if (!abs.startsWith(resolve(this.cwd))) throw new Error(`path escapes the session root: ${path}`);
    return abs;
  }
}

const ok = (data, extra = {}) => ({ ok: true, data, ...extra });
const fail = (code, message, hint) => ({ ok: false, error: { code, message, ...(hint ? { hint } : {}) } });

function wrap(fn) {
  return async (args, session) => {
    try {
      const out = await fn(args ?? {}, session);
      if (out && out.ok === false) return out;
      return out && out.ok === true ? out : ok(out);
    } catch (e) {
      return fail(e.code || e.name || 'tool_error', e.message, e.hint);
    }
  };
}

/** Every length-ish argument goes through here, so "3.2m" and 3200 both work. */
const len = (v, dflt) => (v === undefined || v === null ? dflt : parseLength(v));
const pt = (p) => [len(p[0] ?? p.x), len(p[1] ?? p.y)];
const pts = (arr) => (arr || []).map(pt);

// ---------------------------------------------------------------- helpers
async function loadFormats(name) {
  try {
    return await import(`../formats/${name}.js`);
  } catch (e) {
    const err = new Error(`format module "formats/${name}.js" is unavailable: ${e.message}`);
    err.code = 'format_unavailable';
    err.hint = 'calculate with view.plan / view.budget instead; formats ship separately';
    throw err;
  }
}

async function writeOut(session, path, contents, summary = {}) {
  const abs = session.resolve(path);
  await mkdir(dirname(abs), { recursive: true });
  await writeFile(abs, contents);
  const bytes = typeof contents === 'string' ? Buffer.byteLength(contents) : contents.byteLength;
  return ok({ path: relative(session.cwd, abs), bytes, ...summary });
}

/**
 * Cap array fields before returning an entity to an agent.
 *
 * A mesh entity or a 5000-point slab outline would otherwise put hundreds of
 * kilobytes into the model's context window — a real failure mode of an
 * agent-native tool, not a theoretical one. Arrays over the cap come back as a
 * short prefix plus a count so the agent knows what was elided and can fetch the
 * whole document with model.save or read the file directly.
 */
const INSPECT_ARRAY_CAP = 64;
function trimForInspect(e) {
  const entity = { ...e };
  const trimmed = [];
  for (const [field, value] of Object.entries(e)) {
    if (Array.isArray(value) && value.length > INSPECT_ARRAY_CAP) {
      entity[field] = value.slice(0, 8);
      trimmed.push({ field, count: value.length, hint: 'truncated: use model.save or read the document for the full array' });
    }
  }
  return { entity, trimmed };
}

// ------------------------------------------------------------- the registry
const TOOLS = [];
const tool = (name, description, inputSchema, handler) => {
  TOOLS.push({ name, description, inputSchema, handler: wrap(handler) });
};

const P = (props, required = []) => ({ type: 'object', properties: props, required, additionalProperties: true });
const S = (v) => v;
const STR = (d) => ({ type: 'string', description: d });
const NUM = (d) => ({ type: 'number', description: d });
const LEN = (d) => ({ type: ['number', 'string'], description: `${d} (mm, or '3.2m' / '10\\'6"')` });
const BOOL = (d) => ({ type: 'boolean', description: d });
const ARR = (items, d) => ({ type: 'array', items, description: d });
const PT = { type: 'array', items: NUM('coordinate'), minItems: 2, maxItems: 3, description: '[x, y] in mm' };
const RING = ARR(ARR(NUM('coordinate'), 'a vertex'), 'closed ring of [x, y] vertices, mm');
const IDS = ARR(STR('entity id'), 'entity ids');
const OPS = ARR({ type: 'object' }, 'patch ops: {op:add|update|remove|set|push|pull, ...}');

// ---- orientation / discovery
tool('help', 'List every tool grouped by purpose, plus the model vocabulary. Call this first.', P({}, []), () => ok({
  vocabulary: {
    units: 'millimetres internally; "3.2m", "320 cm", "10\'6\\"" all parse',
    axes: 'Z up, right-handed. X east, Y north. Angles in degrees.',
    entities: ['wall', 'opening', 'slab', 'column', 'beam', 'stair', 'space', 'instance', 'mesh', 'group'],
    notion: 'Entities store intent (a wall has a thickness). Geometry, plans, schedules and exports are all derived.',
    openings: 'An opening belongs to a host wall and is addressed by `along` (mm from the wall start) and `edge` (center|start|end). Its sub-type is `type` (door|window|pass|hole).',
  },
  groups: groupTools(),
}));

tool('skill.list', 'List the domain skill packs (markdown) shipped with atelier.', P({}, []), async () => {
  const { readdir } = await import('node:fs/promises');
  const root = resolve(import.meta.dirname, '../../skills');
  try {
    const entries = await readdir(root, { withFileTypes: true });
    const out = [];
    for (const e of entries) {
      if (e.isDirectory()) out.push({ name: e.name, path: `skills/${e.name}/SKILL.md` });
      else if (e.name.endsWith('.md')) out.push({ name: e.name.replace(/\.md$/, ''), path: `skills/${e.name}` });
    }
    return ok({ skills: out });
  } catch {
    return ok({ skills: [] });
  }
});

tool('skill.read', 'Read a domain skill pack: how to model, design standards, workflows.', P({ name: STR('skill name from skill.list') }, ['name']), async ({ name }, session) => {
  const candidates = [`skills/${name}/SKILL.md`, `skills/${name}.md`, `skills/${name}`, `docs/${name}.md`];
  for (const c of candidates) {
    try {
      const text = await readFile(session.resolve(c), 'utf8');
      return ok({ path: c, markdown: text });
    } catch { /* try the next candidate */ }
  }
  return fail('skill_not_found', `no skill named ${JSON.stringify(name)}`, 'call skill.list');
});

// ---- document lifecycle
tool('model.new', 'Start a new empty document (one storey, full material library and component catalog).',
  P({ name: STR('project name'), levels: ARR({ type: 'object' }, 'storeys: {id,name,elevation,height}') }),
  ({ name, levels }, session) => {
    session.model = new Model(newDocument({ name: name ?? 'Untitled', levels }));
    session.dirty = true;
    return ok({ stats: session.model.stats() });
  });

tool('model.load', 'Open a document from disk or from a JSON string. Replaces the session model.',
  P({ path: STR('path to an .atelier.json'), json: STR('inline document JSON') }),
  async ({ path, json }, session) => {
    const text = json ?? await readFile(session.resolve(path), 'utf8');
    session.model = Model.fromJSON(text);
    session.dirty = false;
    const v = session.model.validate();
    return ok({ stats: session.model.stats(), errors: v.errors.length, warnings: v.warnings.length });
  });

tool('model.save', 'Write the document to disk as JSON.', P({ path: STR('output path') }, ['path']),
  async ({ path }, session) => {
    const text = session.model.serialize(true);
    session.dirty = false;
    return writeOut(session, path, text, { format: 'atelier/1', entities: session.model.entities.length });
  });

tool('model.describe', 'The document schema, units, tag list, material table and component catalog.',
  P({ detail: STR('summary|full') }),
  ({ detail }, session) => {
    const doc = session.model.doc;
    const out = {
      project: doc.project,
      levels: doc.levels,
      tags: doc.tags,
      materials: detail === 'full' ? doc.materials : Object.keys(doc.materials),
      components: detail === 'full' ? doc.components : Object.values(doc.components).map((c) => ({ id: c.id, name: c.name, category: c.category, params: c.params })),
      counts: session.model.stats().byKind,
    };
    return ok(out);
  });

tool('model.stats', 'Entity counts, extents, file size, geometry budget and history depth.', P({}, []),
  (_, session) => {
    const m = session.model;
    const { faces } = buildModel(m, { respectTagVisibility: false });
    const pkt = tessellate(faces, m.doc);
    const budget = checkBudget(pkt.stats);
    return ok({
      ...m.stats(),
      geometry: { faces: faces.length, ...pkt.stats },
      budget: { ok: budget.ok, over: budget.over, limits: GPU_BUDGET },
      historyDepth: m.history(1000).length,
      dirty: session.dirty,
    });
  });

tool('model.validate', 'Structural and reference validation: errors block, warnings are suspicious.', P({}, []),
  (_, session) => ok(session.model.validate()));

tool('model.query', 'Find entities. Filters AND together. Returns compact rows, never whole models.',
  P({
    kind: STR('entity kind'), kinds: ARR(STR('kind'), 'several kinds'), tag: STR('tag id'), level: STR('storey id'),
    ids: IDS, name: STR('substring match on name'), material: STR('material id'),
    bbox: { type: 'array', items: NUM('mm'), minItems: 4, maxItems: 4, description: '[minx,miny,maxx,maxy]' },
    limit: NUM('max rows'),
  }),
  (args, session) => {
    const rows = session.model.summarize(args);
    return ok({ count: rows.length, rows: rows.slice(0, args.limit ?? 200) });
  });

tool('model.inspect', 'Everything known about one entity: raw record, derived measurements, host and children.',
  P({ id: STR('entity id') }, ['id']),
  ({ id }, session) => {
    const m = session.model;
    const e = m.get(id);
    if (!e) return fail('not_found', `no entity ${id}`, 'use model.query');
    const derived = { children: m.childrenOf(id).map((c) => c.id), host: m.parentOf(id)?.id ?? null };
    switch (e.kind) {
      case 'wall': {
        derived.length_mm = Math.round(wallLength(e));
        derived.area_m2 = +(wallLength(e) * e.height / 1e6).toFixed(3);
        derived.volume_m3 = volumeOfEntity(m, e);
        derived.openings = m.openingsOf(id).map((o) => ({ id: o.id, type: o.type, along: o.along, width: o.width, sill: o.sill, height: o.height, fits: !!openingPlacement(e, o) }));
        derived.spaces = (m.ofKind('space')).filter((s) => openingsOfWallTouch(m, e, s)).map((s) => s.name ?? s.id);
        break;
      }
      case 'opening': {
        const host = m.get(e.host);
        derived.fits_host = host ? !!openingPlacement(host, e) : false;
        derived.head_mm = (e.sill ?? 0) + e.height;
        derived.serves = spacesForOpening(m, e).map((s) => s.name ?? s.id);
        derived.clear_width_mm = e.type === 'door' ? e.width - 100 : e.width;
        break;
      }
      case 'slab': derived.volume_m3 = volumeOfEntity(m, e); break;
      case 'space': {
        derived.area_m2 = +spaceArea(e) / 1e6;
        derived.area_m2 = +(spaceArea(e) / 1e6).toFixed(2);
        Object.assign(derived, minBoxDimensions(e.outline));
        break;
      }
      default: break;
    }
    return ok({ entity: trimForInspect(e).entity, derived, trimmed: trimForInspect(e).trimmed });
  });

function openingsOfWallTouch(m, wall, space) {
  return m.openingsOf(wall.id).some((o) => spacesForOpening(m, o).some((s) => s.id === space.id));
}

tool('model.patch', 'Apply raw patch ops atomically. The power tool: add/update/remove/set/push/pull in one transaction.',
  P({ ops: OPS, label: STR('what this change was') }, ['ops']),
  ({ ops, label }, session) => {
    if (session.readOnly) return fail('read_only', 'session is read-only');
    const r = session.model.patch(ops, { label: label ?? 'agent patch' });
    if (r.ok) session.dirty = true;
    return r.ok ? ok({ ids: r.ids, seq: r.seq, changed: session.model.entities.length }) : { ok: false, error: r.error };
  });

for (const [name, note] of [['model.undo', 'Undo the last patch.'], ['model.redo', 'Redo the last undone patch.']]) {
  tool(name, note, P({}, []), (_, session) => {
    const r = session.model[name.split('.')[1]]();
    if (r.ok) session.dirty = true;
    return r;
  });
}

tool('model.history', 'The patch journal: what changed, when, and with what label.', P({ limit: NUM('rows') }),
  ({ limit }, session) => ok({ entries: session.model.history(limit ?? 20) }));

tool('model.diff', 'Compare the session document with another file or JSON string.',
  P({ path: STR('other document path'), json: STR('inline other document') }),
  async ({ path, json }, session) => {
    const other = Model.fromJSON(json ?? await readFile(session.resolve(path), 'utf8'));
    return ok(session.model.diff(other));
  });

// ---- modelling
tool('wall.add', 'Add a wall: a path (2+ points), thickness and height. Solid geometry and plan poche are derived.',
  P({
    path: RING, from: PT, to: PT, thickness: LEN('thickness, default 200'), height: LEN('height, default 2700'),
    tag: STR('tag id, default A-WALL'), material: STR('material id'), level: STR('storey id'),
    justify: STR('center|left|right — where the path sits in the wall'), base: LEN('base height above the storey'), name: STR('name'),
  }),
  (a, session) => {
    const path = a.path ? pts(a.path) : [pt(a.from), pt(a.to)];
    if (!path[0] || !path[1]) return fail('missing_geometry', 'wall.add needs path, or from and to');
    const e = session.model.add('wall', {
      path, thickness: len(a.thickness, 200), height: len(a.height, 2700),
      tag: a.tag ?? (len(a.thickness, 200) >= 200 ? 'A-WALL-EXTR' : 'A-WALL-INTR'),
      material: a.material, justify: a.justify ?? 'center', base: len(a.base, 0), level: a.level, name: a.name,
    }, { label: 'wall.add' });
    session.dirty = true;
    return ok({ id: e.id, length_mm: Math.round(wallLength(e)), thickness: e.thickness, height: e.height });
  });

tool('wall.add_rect', 'Add four walls around a rectangle — the fastest way to close a room.',
  P({ at: PT, width: LEN('outside width'), depth: LEN('outside depth'), thickness: LEN('thickness'), height: LEN('height'), tag: STR('tag'), level: STR('storey') }, ['at', 'width', 'depth']),
  (a, session) => {
    const [x, y] = pt(a.at);
    const w = len(a.width);
    const d = len(a.depth);
    const t = len(a.thickness, 200);
    const corners = [[x, y], [x + w, y], [x + w, y + d], [x, y + d]];
    const ids = [];
    for (let i = 0; i < 4; i++) {
      const e = session.model.add('wall', {
        path: [corners[i], corners[(i + 1) % 4]], thickness: t, height: len(a.height, 2700),
        tag: a.tag ?? 'A-WALL-EXTR', justify: 'right', level: a.level,
      }, { label: 'wall.add_rect' });
      ids.push(e.id);
    }
    session.dirty = true;
    return ok({ ids, note: 'walls sit inside the rectangle (justify: right)' });
  });

tool('opening.add', 'Cut a door, window, cased opening or hole into a wall.',
  P({
    host: STR('host wall id'), type: STR('door|window|pass|hole'), width: LEN('opening width'),
    height: LEN('height, default 2100'), sill: LEN('height above the wall base, default 0 for doors'),
    along: LEN('position along the wall from its start'), edge: STR('center|start|end — what `along` refers to'),
    tag: STR('tag id'), component: STR('component to place in the opening'), swing: STR('left|right'),
    params: { type: 'object', description: 'component parameter overrides' },
  }, ['host', 'width']),
  (a, session) => {
    if (!session.model.get(a.host)) return fail('no_host', `no wall ${a.host}`, 'use model.query {kind:"wall"}');
    const type = a.type ?? 'door';
    const e = session.model.add('opening', {
      host: a.host, type, width: len(a.width), height: len(a.height, 2100),
      sill: len(a.sill, type === 'window' ? 900 : 0), along: len(a.along, 0),
      edge: a.edge ?? 'center', tag: a.tag ?? (type === 'window' ? 'A-GLAZ' : 'A-DOOR'),
      component: a.component ?? (type === 'window' ? 'window-fixed-1200' : type === 'door' ? 'door-single-900' : undefined),
      swing: a.swing, params: a.params,
    }, { label: 'opening.add' });
    session.dirty = true;
    const host = session.model.get(a.host);
    const fits = openingPlacement(host, e);
    return ok({ id: e.id, head_mm: e.sill + e.height, fits_host: !!fits, clipped: fits?.clipped ?? false,
      ...(fits?.clipped ? { warning: 'the opening extends past the end of its wall and will be clipped' } : {}) });
  });

tool('slab.add', 'Add a floor, ceiling or roof slab from an outline, optionally with holes.',
  P({ outline: RING, holes: ARR(RING, 'openings in the slab'), thickness: LEN('thickness'), top: LEN('top face height above the storey'), slope: { type: 'object', description: '{angle, dir, pivot} for a sloped plane' }, tag: STR('tag'), material: STR('material'), level: STR('storey'), name: STR('name') }, ['outline']),
  (a, session) => {
    const e = session.model.add('slab', {
      outline: pts(a.outline), holes: (a.holes ?? []).map(pts), thickness: len(a.thickness, 200),
      top: len(a.top, 0), slope: a.slope ?? null, tag: a.tag ?? 'A-FLOR', material: a.material, level: a.level, name: a.name,
    }, { label: 'slab.add' });
    session.dirty = true;
    return ok({ id: e.id, area_m2: +(Math.abs(ringArea(pts(a.outline))) / 1e6).toFixed(2) });
  });

tool('space.add', 'Add a room: an outline plus program metadata. Drives room schedules, areas and the standards audit.',
  P({ outline: RING, name: STR('room name'), number: STR('room number'), program: STR('habitable|wet|circulation|service|unspecified'), height: LEN('ceiling height'), level: STR('storey') }, ['outline']),
  (a, session) => {
    const e = session.model.add('space', {
      outline: pts(a.outline), name: a.name, number: a.number, program: a.program ?? 'unspecified',
      height: len(a.height, 2700), tag: 'A-AREA', level: a.level,
    }, { label: 'space.add' });
    session.dirty = true;
    return ok({ id: e.id, area_m2: +(spaceArea(e) / 1e6).toFixed(2) });
  });

tool('column.add', 'Add a column.', P({ at: PT, w: LEN('width or diameter'), d: LEN('depth (rect only)'), shape: STR('rect|circle'), height: LEN('height'), base: LEN('base'), tag: STR('tag'), material: STR('material'), level: STR('storey') }, ['at']),
  (a, session) => {
    const e = session.model.add('column', {
      at: pt(a.at), w: len(a.w, 300), d: len(a.d, 300), shape: a.shape ?? 'rect',
      height: len(a.height, 2700), base: len(a.base, 0), tag: a.tag ?? 'S-COLS', material: a.material, level: a.level,
    }, { label: 'column.add' });
    session.dirty = true;
    return ok({ id: e.id });
  });

tool('beam.add', 'Add a beam between two points at a height.', P({ from: PT, to: PT, z: LEN('centreline height'), w: LEN('width'), d: LEN('depth'), tag: STR('tag'), material: STR('material'), level: STR('storey') }, ['from', 'to']),
  (a, session) => {
    const e = session.model.add('beam', {
      from: pt(a.from), to: pt(a.to), z: len(a.z, 2700), w: len(a.w, 200), d: len(a.d, 400),
      tag: a.tag ?? 'S-BEAM', material: a.material, level: a.level,
    }, { label: 'beam.add' });
    session.dirty = true;
    return ok({ id: e.id });
  });

tool('stair.add', 'Add a straight run of stairs. Riser and tread are audited against IBC limits.',
  P({ at: PT, dir: NUM('direction in degrees'), width: LEN('width'), rise: LEN('riser'), tread: LEN('going'), count: NUM('number of risers'), base: LEN('base'), tag: STR('tag'), material: STR('material'), level: STR('storey') }, ['at']),
  (a, session) => {
    const e = session.model.add('stair', {
      at: pt(a.at), dir: a.dir ?? 0, width: len(a.width, 1000), rise: len(a.rise, 178),
      tread: len(a.tread, 280), count: a.count ?? 16, base: len(a.base, 0),
      tag: a.tag ?? 'A-FLOR-STRS', material: a.material, level: a.level,
    }, { label: 'stair.add' });
    session.dirty = true;
    return ok({ id: e.id, run_mm: e.tread * e.count, total_rise_mm: e.rise * e.count, pitch_deg: +(Math.atan2(e.rise, e.tread) * 180 / Math.PI).toFixed(1) });
  });

tool('component.list', 'The parametric catalog: doors, windows, casework, furniture, fixtures.',
  P({ category: STR('door|window|casework|furniture|fixture|appliance|generic') }),
  ({ category }, session) => ok({
    components: Object.values(session.model.doc.components)
      .filter((c) => !category || c.category === category)
      .map((c) => ({ id: c.id, name: c.name, category: c.category, gen: c.gen, params: c.params })),
  }));

tool('component.place', 'Place a catalog component in the model.',
  P({
    component: STR('component id from component.list'), pos: PT, z: LEN('base height above the storey'),
    rot: NUM('rotation about Z in degrees'), params: { type: 'object', description: 'parameter overrides, e.g. {len: 2400}' },
    tag: STR('tag id'), level: STR('storey'), name: STR('name'),
  }, ['component', 'pos']),
  (a, session) => {
    const comp = session.model.doc.components[a.component];
    if (!comp) return fail('no_component', `no component ${a.component}`, 'call component.list');
    const catTag = { door: 'A-DOOR', window: 'A-GLAZ', casework: 'I-CASE', fixture: 'P-FIXT', appliance: 'P-FIXT' }[comp.category] ?? 'I-FURN';
    const e = session.model.add('instance', {
      component: a.component, pos: [pt(a.pos)[0], pt(a.pos)[1], len(a.z, 0)], rot: a.rot ?? 0,
      params: a.params ?? {}, tag: a.tag ?? catTag, level: a.level, name: a.name,
    }, { label: 'component.place' });
    session.dirty = true;
    return ok({ id: e.id, component: e.component, tag: e.tag });
  });

tool('entity.update', 'Change fields on one entity. Derived geometry, drawings and schedules follow automatically.',
  P({ id: STR('entity id'), fields: { type: 'object', description: 'fields to merge, e.g. {thickness: 250}' } }, ['id', 'fields']),
  ({ id, fields }, session) => {
    const e = session.model.update(id, fields, { label: 'entity.update' });
    session.dirty = true;
    return ok({ id: e.id, changed: Object.keys(fields) });
  });

tool('entity.remove', 'Delete entities. Deleting a wall also deletes the openings inside it (undoable).',
  P({ ids: IDS }, ['ids']),
  ({ ids }, session) => {
    const r = session.model.patch(ids.map((id) => ({ op: 'remove', id })), { label: 'entity.remove' });
    if (r.ok) session.dirty = true;
    return r.ok ? ok({ removed: ids }) : { ok: false, error: r.error };
  });

tool('entity.copy', 'Copy entities with a linear array offset — repeated columns, windows, bays.',
  P({ ids: IDS, offset: PT, count: NUM('copies to make'), level: STR('storey for the copies') }, ['ids', 'offset']),
  ({ ids, offset, count, level }, session) => {
    const [dx, dy] = pt(offset);
    const n = Math.max(1, Math.min(count ?? 1, 200));
    const ops = [];
    for (let k = 1; k <= n; k++) {
      for (const id of ids) {
        const src = session.model.get(id);
        if (!src) return fail('not_found', `no entity ${id}`);
        const copy = structuredClone(src);
        delete copy.id;
        if (copy.kind === 'opening') return fail('cannot_copy', 'copy the host wall instead of its openings');
        if (copy.kind === 'wall') copy.path = copy.path.map(([x, y]) => [x + dx * k, y + dy * k]);
        if (copy.kind === 'slab' || copy.kind === 'space') {
          copy.outline = copy.outline.map(([x, y]) => [x + dx * k, y + dy * k]);
          copy.holes = (copy.holes ?? []).map((h) => h.map(([x, y]) => [x + dx * k, y + dy * k]));
        }
        if (copy.at) copy.at = [copy.at[0] + dx * k, copy.at[1] + dy * k];
        if (copy.from) copy.from = [copy.from[0] + dx * k, copy.from[1] + dy * k];
        if (copy.to) copy.to = [copy.to[0] + dx * k, copy.to[1] + dy * k];
        if (copy.pos) copy.pos = [copy.pos[0] + dx * k, copy.pos[1] + dy * k, copy.pos[2] ?? 0];
        if (level) copy.level = level;
        ops.push({ op: 'add', entity: copy });
      }
    }
    const r = session.model.patch(ops, { label: 'entity.copy' });
    if (r.ok) session.dirty = true;
    return r.ok ? ok({ created: r.ids.length, ids: r.ids }) : { ok: false, error: r.error };
  });

tool('entity.transform', 'Translate, rotate or mirror entities about a point.',
  P({ ids: IDS, translate: PT, rotate: NUM('degrees about `about`'), mirror: STR('x|y axis to mirror across'), about: PT }, ['ids']),
  (a, session) => {
    const ids = a.ids;
    const [dx, dy] = a.translate ? pt(a.translate) : [0, 0];
    const ang = a.rotate ?? 0;
    const about = a.about ? pt(a.about) : null;
    const flip = a.mirror;
    const map = ([x, y]) => {
      let px = x + dx;
      let py = y + dy;
      if (about) {
        const ax = about[0] + dx;
        const ay = about[1] + dy;
        if (flip === 'x') px = 2 * ax - px;
        if (flip === 'y') py = 2 * ay - py;
        if (ang) {
          const r = (ang * Math.PI) / 180;
          const vx = px - ax;
          const vy = py - ay;
          px = ax + vx * Math.cos(r) - vy * Math.sin(r);
          py = ay + vx * Math.sin(r) + vy * Math.cos(r);
        }
      }
      return [px, py];
    };
    const ops = [];
    for (const id of ids) {
      const e = session.model.get(id);
      if (!e) return fail('not_found', `no entity ${id}`);
      const patch = {};
      if (e.kind === 'wall') patch.path = e.path.map(map);
      if (e.kind === 'slab' || e.kind === 'space') {
        patch.outline = e.outline.map(map);
        patch.holes = (e.holes ?? []).map((h) => h.map(map));
      }
      if (e.at) patch.at = map(e.at);
      if (e.from) patch.from = map(e.from);
      if (e.to) patch.to = map(e.to);
      if (e.pos) patch.pos = [...map([e.pos[0], e.pos[1]]), e.pos[2] ?? 0];
      if (e.kind === 'instance' && (ang || flip)) patch.rot = (e.rot ?? 0) + ang + (flip ? 180 : 0);
      if (Object.keys(patch).length === 0) return fail('cannot_transform', `${e.kind} cannot be transformed yet`, 'walls, slabs, spaces, columns, beams, stairs and instances support transform');
      ops.push({ op: 'update', id, fields: patch });
    }
    const r = session.model.patch(ops, { label: 'entity.transform' });
    if (r.ok) session.dirty = true;
    return r.ok ? ok({ transformed: ids.length }) : { ok: false, error: r.error };
  });

tool('layout.snap_to_wall', 'Move placed components flush against a wall — the interior designer\'s first move.',
  P({ ids: IDS, wall: STR('wall id'), gap: LEN('gap from the wall face'), which: STR('side: left|right|auto'), along: LEN('position along the wall, default: keep the current projection') }, ['ids', 'wall']),
  (a, session) => {
    const wall = session.model.get(a.wall);
    if (!wall || wall.kind !== 'wall') return fail('no_wall', `${a.wall} is not a wall`);
    const tn = wall.thickness / 2 + len(a.gap, 0);
    const segs = [];
    let cum = 0;
    for (let i = 1; i < wall.path.length; i++) {
      const [ax, ay] = wall.path[i - 1];
      const [bx, by] = wall.path[i];
      segs.push({ ax, ay, len: Math.hypot(bx - ax, by - ay), u: [(bx - ax) / Math.hypot(bx - ax, by - ay), (by - ay) / Math.hypot(bx - ax, by - ay)], cum });
      cum += segs[segs.length - 1].len;
    }
    const ops = [];
    for (const id of a.ids) {
      const e = session.model.get(id);
      if (!e || e.kind !== 'instance') return fail('not_instance', `${id} is not a placed component`);
      const p = [e.pos[0], e.pos[1]];
      let best = null;
      for (const s of segs) {
        const t = (p[0] - s.ax) * s.u[0] + (p[1] - s.ay) * s.u[1];
        const d = Math.abs((p[0] - s.ax) * -s.u[1] + (p[1] - s.ay) * s.u[0]);
        if (!best || d < best.d) best = { s, t, d };
      }
      const along = len(a.along, best.t);
      const n = [-best.s.u[1], best.s.u[0]];
      const side = a.which === 'left' ? 1 : a.which === 'right' ? -1 : Math.sign((p[0] - best.s.ax) * n[0] + (p[1] - best.s.ay) * n[1]) || 1;
      const x = best.s.ax + best.s.u[0] * along + n[0] * tn * side;
      const y = best.s.ay + best.s.u[1] * along + n[1] * tn * side;
      ops.push({ op: 'update', id, fields: { pos: [x, y, e.pos[2] ?? 0] } });
    }
    const r = session.model.patch(ops, { label: 'layout.snap_to_wall' });
    if (r.ok) session.dirty = true;
    return r.ok ? ok({ moved: ops.length }) : { ok: false, error: r.error };
  });

// ---- tags and materials
tool('tag.add', 'Create a tag (layer) — visibility is per tag and filters both 3D and drawings.',
  P({ id: STR('tag id, e.g. A-WALL-EXTR'), name: STR('display name'), color: STR('#rrggbb') }, ['id']),
  ({ id, name, color }, session) => {
    const r = session.model.patch([{ op: 'push', path: 'tags', value: { id, name: name ?? id, color: color ?? '#808080', visible: true } }], { label: 'tag.add' });
    if (r.ok) session.dirty = true;
    return r.ok ? ok({ id }) : { ok: false, error: r.error };
  });

tool('tag.set', 'Rename, recolour or show/hide a tag.', P({ id: STR('tag id'), name: STR('new name'), color: STR('#rrggbb'), visible: BOOL('show in 3D and drawings') }, ['id']),
  ({ id, name, color, visible }, session) => {
    const tag = session.model.doc.tags.find((t) => t.id === id);
    if (!tag) return fail('not_found', `no tag ${id}`, 'call model.describe');
    if (name !== undefined) tag.name = name;
    if (color !== undefined) tag.color = color;
    if (visible !== undefined) tag.visible = visible;
    session.dirty = true;
    return ok({ tag });
  });

tool('tag.assign', 'Move entities onto a tag.', P({ ids: IDS, tag: STR('tag id') }, ['ids', 'tag']),
  ({ ids, tag }, session) => {
    const r = session.model.patch(ids.map((id) => ({ op: 'update', id, fields: { tag } })), { label: 'tag.assign' });
    if (r.ok) session.dirty = true;
    return r.ok ? ok({ assigned: ids.length, tag }) : { ok: false, error: r.error };
  });

tool('material.add', 'Create or update a material. `cost_per_m2` feeds the cost estimate.',
  P({ id: STR('material id'), name: STR('display name'), color: STR('#rrggbb'), roughness: NUM('0..1'), metallic: NUM('0..1'), alpha: NUM('0..1, <1 is transparent'), cost_per_m2: NUM('unit cost'), category: STR('category') }, ['id']),
  (a, session) => {
    const existing = session.model.doc.materials[a.id];
    const value = { id: a.id, name: a.name ?? existing?.name ?? a.id, color: a.color ?? existing?.color ?? '#cccccc', roughness: a.roughness ?? existing?.roughness ?? 0.8, metallic: a.metallic ?? existing?.metallic ?? 0, alpha: a.alpha ?? existing?.alpha ?? 1, cost_per_m2: a.cost_per_m2 ?? existing?.cost_per_m2 ?? 0, category: a.category ?? existing?.category ?? 'generic' };
    const r = session.model.patch([{ op: 'set', path: `materials.${a.id}`, value }], { label: 'material.add' });
    if (r.ok) session.dirty = true;
    return r.ok ? ok({ material: value }) : { ok: false, error: r.error };
  });

tool('material.assign', 'Assign a material to entities.', P({ ids: IDS, material: STR('material id') }, ['ids', 'material']),
  ({ ids, material }, session) => {
    if (!session.model.doc.materials[material]) return fail('no_material', `no material ${material}`, 'call model.describe');
    const r = session.model.patch(ids.map((id) => ({ op: 'update', id, fields: { material } })), { label: 'material.assign' });
    if (r.ok) session.dirty = true;
    return r.ok ? ok({ assigned: ids.length, material }) : { ok: false, error: r.error };
  });

tool('outliner', 'The derived model tree: storey -> tag -> entities. This is the Outliner panel as data.',
  P({ level: STR('restrict to one storey') }, []),
  ({ level }, session) => {
    const m = session.model;
    const tree = m.doc.levels.filter((l) => !level || l.id === level).map((l) => ({
      level: { id: l.id, name: l.name, elevation: l.elevation },
      tags: m.doc.tags.filter((t) => m.query({ tag: t.id, level: l.id }).length).map((t) => ({
        tag: { id: t.id, name: t.name, visible: t.visible },
        entities: m.summarize({ tag: t.id, level: l.id }),
      })),
    }));
    return ok({ tree });
  });

// ---- scenes, views and the GPU budget
tool('scene.add', 'Save a scene: camera, style, sun time, sections and hidden tags.',
  P({ name: STR('scene name'), camera: { type: 'object', description: '{mode: iso|top|front|right, target:[x,y,z], distance, azimuth, elevation}' }, style: { type: 'object', description: '{mode: shaded|monochrome|wireframe|hidden, edges:bool}' }, time: STR('ISO date-time for the sun, e.g. 2026-06-21T15:00'), sections: ARR({ type: 'object' }, '{axis, offset, flip}'), hiddenTags: ARR(STR('tag'), 'tags hidden in this scene') }, ['name']),
  (a, session) => {
    const id = `SC-${session.model.doc.scenes.length + 1}`;
    const scene = { id, name: a.name, camera: a.camera ?? { mode: 'iso', target: [0, 0, 0], distance: 12000, azimuth: 315, elevation: 30 }, style: a.style ?? { mode: 'shaded', edges: true }, sections: a.sections ?? [], hiddenTags: a.hiddenTags ?? [], time: a.time ?? null };
    const r = session.model.patch([{ op: 'push', path: 'scenes', value: scene }], { label: 'scene.add' });
    if (r.ok) session.dirty = true;
    return r.ok ? ok({ scene }) : { ok: false, error: r.error };
  });

tool('scene.list', 'Saved scenes.', P({}, []), (_, session) => ok({ scenes: session.model.doc.scenes }));

tool('view.plan', 'Floor plan as data: poche, linework, opening graphics, labels and machine-readable dimensions. No GPU involved.',
  P({ level: STR('storey'), cutHeight: LEN('section height, default 1200'), tags: ARR(STR('tag'), 'restrict to tags'), dims: BOOL('emit dimension chains'), rooms: BOOL('draw rooms'), furniture: BOOL('draw furniture footprints') }),
  (a, session) => {
    const d = plan(session.model, { level: a.level, cutHeight: a.cutHeight === undefined ? 1200 : len(a.cutHeight), tags: a.tags, dims: a.dims, rooms: a.rooms, furniture: a.furniture });
    return ok({
      level: d.level, cutHeight: d.cutHeight, extents: d.extents, layers: d.layers,
      counts: { polys: d.polys.length, lines: d.lines.length, curves: d.curves.length, texts: d.texts.length },
      dims: d.dims,
      drawing: a.drawing ? d : undefined,
    });
  });

tool('view.elevation', 'Elevation as data (painter-sorted faces = hidden lines removed, no GPU).',
  P({ dir: STR('north|south|east|west'), level: STR('storey'), drawing: BOOL('include full drawing IR') }),
  (a, session) => {
    const d = elevation(session.model, { dir: a.dir ?? 'south', level: a.level });
    return ok({ dir: d.dir, extents: d.extents, counts: { polys: d.polys.length, lines: d.lines.length }, drawing: a.drawing ? d : undefined });
  });

tool('view.section', 'Vertical section as data.', P({ axis: STR('x|y'), offset: LEN('plane position'), level: STR('storey'), flip: BOOL('look the other way'), drawing: BOOL('include full drawing IR') }),
  (a, session) => {
    const d = section(session.model, { axis: a.axis ?? 'x', offset: len(a.offset, 0), level: a.level, flip: a.flip });
    return ok({ axis: d.axis, offset: d.offset, extents: d.extents, counts: { polys: d.polys.length, lines: d.lines.length }, drawing: a.drawing ? d : undefined });
  });

const SVG_OPTS = {
  kind: STR('plan|elevation|section'), dir: STR('elevation direction'), axis: STR('section axis'), offset: LEN('section offset'),
  level: STR('storey'), cutHeight: LEN('plan cut height'), scale: NUM('1:N, e.g. 0.02 for 1:50'), paper: STR('A4|A3|A2|A1|A0'),
  project: STR('project name for the title block'), title: STR('drawing title'), path: STR('also write the SVG here'),
};
tool('view.svg', 'Render a plan, elevation or section to SVG. Vector CAD linework — works with no GPU at all.', P(SVG_OPTS),
  async (a, session) => {
    const kind = a.kind ?? 'plan';
    const opts = {
      paper: a.paper ?? 'A3',
      scale: a.scale ?? 1 / 50,
      project: a.project ?? session.model.doc.project.name,
      title: a.title,
      // deterministic sheet date, same rule as every other writer
      date: a.date ?? session.model.doc.project?.created?.slice(0, 10),
    };
    const builders = {
      plan: () => plan(session.model, { ...opts, level: a.level, cutHeight: a.cutHeight === undefined ? 1200 : len(a.cutHeight) }),
      elevation: () => elevation(session.model, { ...opts, dir: a.dir ?? 'south', level: a.level }),
      section: () => section(session.model, { ...opts, axis: a.axis ?? 'x', offset: len(a.offset, 0), level: a.level }),
    };
    if (!builders[kind]) return fail('bad_kind', `unknown drawing kind ${JSON.stringify(kind)}`, 'use plan, elevation or section');
    const dr = builders[kind]();
    const svg = drawingToSVG(dr, opts);
    if (a.path) return writeOut(session, a.path, svg, { kind, counts: { polys: dr.polys.length, lines: dr.lines.length } });
    // never inline a large drawing into an agent's context: it is a context bomb,
    // not a bandwidth problem
    const tooBig = svg.length >= 400000;
    return ok({
      kind, bytes: Buffer.byteLength(svg),
      svg: tooBig ? undefined : svg,
      note: tooBig ? 'drawing is too large to inline: pass `path` to write it to disk' : undefined,
    });
  });

tool('view.budget', 'Small-GPU guardrail: triangle count, draw calls and VRAM for the current model, with suggestions.',
  P({ detail: STR('summary|batches') }, []),
  ({ detail }, session) => {
    const { faces } = buildModel(session.model);
    const pkt = tessellate(faces, session.model.doc);
    const b = checkBudget(pkt.stats);
    const suggestions = [];
    if (!b.ok) {
      for (const o of b.over) {
        if (o.metric === 'triangles') suggestions.push('hide tags, restrict to one storey, or simplify imported meshes');
        if (o.metric === 'drawCalls') suggestions.push('consolidate tags: each (tag, transparency) pair is one draw call');
        if (o.metric === 'vramBytes') suggestions.push('drop imported meshes or reduce their detail; the 24-byte stride is already minimal');
      }
    }
    return ok({
      ok: b.ok, over: b.over, limits: GPU_BUDGET, stats: pkt.stats,
      stride: STRIDE, batches: detail === 'batches' ? pkt.batches : undefined,
      suggestions,
      note: 'one interleaved buffer, batched by (tag, transparency); no textures, no shadow maps, no post-processing',
    });
  });

tool('view.pick', 'Ray-cast the model on the CPU (no GPU readback): what is under this ray?',
  P({ origin: PT, dir: { type: 'array', items: NUM('component'), minItems: 3, maxItems: 3, description: 'direction [x,y,z]' }, maxDistance: LEN('search distance') }, ['origin']),
  ({ origin, dir, maxDistance }, session) => {
    const { faces } = buildModel(session.model);
    const d = dir ?? [0, 0, -1];
    const n = Math.hypot(...d) || 1;
    const hit = raycast(faces, [pt(origin)[0], pt(origin)[1], len(origin[2] ?? 0)], d.map((v) => v / n), { maxDistance: len(maxDistance, Infinity) });
    return hit ? ok({ hit: { ent: hit.ent, tag: hit.tag, material: hit.material, role: hit.role, point: hit.point.map((v) => +v.toFixed(1)), distance: +hit.distance.toFixed(1) } }) : ok({ hit: null });
  });

// ---- analysis
tool('audit.standards', 'Check the model against reference design rules (IBC/ADA defaults, metric equivalents). Advisory, never a certificate.',
  P({ only: ARR(STR('rule id'), 'run only these rules'), severity: STR('error|warning|info') }),
  (a, session) => {
    const r = audit(session.model, { only: a.only, severity: a.severity });
    return ok({ ...r, availableRules: RULES.map((x) => ({ id: x.id, title: x.title, code: x.code })) });
  });

tool('schedule.rooms', 'Room schedule with areas, dimensions, glazing ratio and program.', P({}, []),
  (_, session) => ok({ rooms: roomSchedule(session.model), total_area_m2: +roomSchedule(session.model).reduce((a, r) => a + r.area_m2, 0).toFixed(2) }));

tool('schedule.doors', 'Door schedule.', P({}, []), (_, session) => ok({ doors: doorSchedule(session.model) }));
tool('schedule.windows', 'Window schedule.', P({}, []), (_, session) => ok({ windows: windowSchedule(session.model) }));
tool('schedule.walls', 'Wall schedule by tag and thickness.', P({}, []), (_, session) => ok({ walls: wallSchedule(session.model) }));
tool('schedule.components', 'Component count schedule by catalog item.', P({}, []), (_, session) => ok({ components: componentSchedule(session.model) }));

tool('takeoff.materials', 'Material quantities from the built geometry (real face areas), with unit costs if set.', P({}, []),
  (_, session) => ok({ takeoff: materialTakeoff(session.model), estimate: estimate(session.model) }));

tool('report.quantity', 'One call for the numbers a quantity surveyor or an agent asks for first.', P({}, []),
  (_, session) => ok(quantitySummary(session.model)));

// ---- formats
const EXPORT_OPTS = {
  path: STR('output path (created, with parent directories)'), level: STR('storey'), cutHeight: LEN('plan cut height'),
  scale: NUM('drawing scale'), paper: STR('sheet size'), project: STR('title-block project'), title: STR('drawing title'),
  date: STR('issue date for the title block (YYYY-MM-DD); defaults to the document creation date'),
  binary: BOOL('STL binary (default true)'), visibleOnly: BOOL('skip hidden tags (default true)'),
  // drawing selection — without these declared, an MCP client cannot ask for a 3D
  // DXF or an elevation, and the writer's support for them is unreachable
  mode: STR('DXF: plan (default) or 3d'),
  kind: STR('DXF/SVG: plan | elevation | section'),
  dir: STR('elevation direction: north | south | east | west'),
  axis: STR('section axis: x | y'),
  offset: LEN('section plane position'),
};

const EXPORTERS = {
  'export.ifc': ['ifc', 'writeIFC', 'IFC4 (ISO 10303-21) — walls, slabs, openings, spaces and materials for BIM coordination'],
  'export.dxf': ['dxf', 'writeDXF', 'AutoCAD R12 DXF, one layer per tag: plan linework or the full 3D model'],
  'export.gltf': ['gltf', 'writeGLTF', 'glTF 2.0 with embedded buffers — the web/AR interchange format'],
  'export.obj': ['obj', 'writeOBJ', 'Wavefront OBJ with materials per tag'],
  'export.stl': ['stl', 'writeSTL', 'STL for 3D printing and fabrication (binary by default)'],
  'export.json': [null, null, 'Native atelier/1 document — the lossless round trip'],
};

for (const [name, [mod, fn, description]] of Object.entries(EXPORTERS)) {
  tool(name, description, P(EXPORT_OPTS, ['path']), async (a, session) => {
    if (!mod) return writeOut(session, a.path, session.model.serialize(true), { format: 'atelier/1' });
    const m = await loadFormats(mod);
    if (typeof m[fn] !== 'function') return fail('format_unavailable', `formats/${mod}.js exports no ${fn}()`);
    const out = await m[fn](session.model, {
      level: a.level, cutHeight: a.cutHeight === undefined ? undefined : len(a.cutHeight),
      scale: a.scale, paper: a.paper, project: a.project ?? session.model.doc.project.name, title: a.title,
      binary: a.binary, visibleOnly: a.visibleOnly,
      mode: a.mode, kind: a.kind, dir: a.dir, axis: a.axis,
      offset: a.offset === undefined ? undefined : len(a.offset),
      // deterministic sheet date: the document's own, never the wall clock
      date: a.date ?? session.model.doc.project?.created?.slice(0, 10),
    });
    // Some writers return a document plus a sidecar (OBJ + MTL). Writing the
    // returned object straight to disk is what made export.obj and export.all
    // fail with "data must be a string or Buffer, received Object".
    if (out && typeof out === 'object' && !(out instanceof Uint8Array) && typeof out.obj === 'string') {
      const main = await writeOut(session, a.path, out.obj, { format: mod });
      if (main.ok && out.mtl) {
        const mtlPath = String(a.path).replace(/\.obj$/i, '') + '.mtl';
        const side = await writeOut(session, mtlPath, out.mtl, { format: 'mtl' });
        main.data.sidecar = side.ok ? side.data.path : undefined;
        if (!side.ok) main.data.sidecarError = side.error.message;
      }
      return main;
    }
    return writeOut(session, a.path, out, { format: mod });
  });
}

tool('export.svg', 'Write a plan, elevation or section SVG straight to disk. Alias of view.svg with a path.',
  P({ ...SVG_OPTS, path: STR('output path') }, ['path']),
  async (a, session) => TOOL_INDEX.get('view.svg').handler(a, session));

tool('export.all', 'Write the complete documentation set for a storey: JSON, IFC, DXF (plan + 3D), glTF, STL, plan/elevation/section SVG, schedules and audit.',
  P({ dir: STR('output directory'), level: STR('storey'), scale: NUM('drawing scale'), paper: STR('sheet size') }, ['dir']),
  async (a, session) => {
    const dir = a.dir;
    const m = session.model;
    const written = [];
    const results = [];
    // Sidecars count as written artefacts: an agent reading `written` must learn
    // about model.mtl, or it will hand a consumer an OBJ with no materials.
    const push = (r, what) => {
      if (!r.ok) { results.push({ what, error: r.error }); return; }
      written.push(r.data.path);
      if (r.data.sidecar) written.push(r.data.sidecar);
    };

    push(await TOOL_INDEX.get('export.json').handler({ path: `${dir}/model.json` }, session), 'json');
    for (const [t, file] of [['export.ifc', 'model.ifc'], ['export.dxf', 'plan.dxf'], ['export.gltf', 'model.gltf'], ['export.obj', 'model.obj'], ['export.stl', 'model.stl']]) {
      push(await TOOL_INDEX.get(t).handler({ path: `${dir}/${file}`, level: a.level }, session), file);
    }
    for (const [kind, file, extra] of [['plan', 'plan.svg', {}], ['elevation', 'elevation-south.svg', { dir: 'south' }], ['elevation', 'elevation-east.svg', { dir: 'east' }], ['section', 'section.svg', { axis: 'x', offset: 0 }]]) {
      push(await TOOL_INDEX.get('view.svg').handler({ kind, path: `${dir}/${file}`, level: a.level, scale: a.scale ?? 1 / 50, paper: a.paper ?? 'A3', ...extra }, session), file);
    }
    const schedules = {
      rooms: roomSchedule(m), doors: doorSchedule(m), windows: windowSchedule(m),
      walls: wallSchedule(m), components: componentSchedule(m), takeoff: materialTakeoff(m),
      estimate: estimate(m), quantity: quantitySummary(m), audit: audit(m),
    };
    push(await TOOL_INDEX.get('model.validate').handler({}, session).then((r) => writeOut(session, `${dir}/schedules.json`, JSON.stringify({ ...schedules, validation: r.data }, null, 2), { format: 'json' })), 'schedules.json');

    return ok({ dir, written, failures: results, scheduleSummary: { rooms: schedules.rooms.length, doors: schedules.doors.length, windows: schedules.windows.length, auditErrors: schedules.audit.counts.error } });
  });

tool('import.file', 'Import geometry: atelier JSON, DXF (linework), OBJ, STL or glTF.',
  P({ path: STR('file to import'), format: STR('json|dxf|obj|stl|gltf (inferred from the extension)'), level: STR('storey for imported entities'), tag: STR('tag for imported geometry') }, ['path']),
  async ({ path, format, level, tag }, session) => {
    const fmt = (format ?? path.split('.').pop()).toLowerCase();
    if (fmt === 'json' || fmt === 'atelier') {
      const text = await readFile(session.resolve(path), 'utf8');
      const incoming = Model.fromJSON(text);
      return ok({ mode: 'document', stats: incoming.stats(), note: 'use model.load to replace the session document' });
    }
    const m = await loadFormats(fmt === 'obj' ? 'obj' : fmt === 'stl' ? 'stl' : fmt === 'gltf' ? 'gltf' : 'dxf');
    const raw = await readFile(session.resolve(path));
    const fnName = `read${fmt.toUpperCase()}`;
    const reader = m[fnName] ?? m.read;
    if (typeof reader !== 'function') return fail('format_unavailable', `formats/${fmt}.js exports no ${fnName}()`);
    const mesh = await reader(fmt === 'stl' ? raw : raw.toString('utf8'));
    if (!mesh || !mesh.vertices) return fail('import_failed', `could not read ${path}`);
    const e = session.model.add('mesh', { vertices: mesh.vertices, faces: mesh.faces, source: `${fmt}:${path}`, tag: tag ?? 'A-MESH', level }, { label: 'import.file' });
    session.dirty = true;
    return ok({ id: e.id, vertices: mesh.vertices.length, faces: mesh.faces.length, tag: e.tag, needsReview: true });
  });

// ------------------------------------------------------------ public API
const TOOL_INDEX = new Map(TOOLS.map((t) => [t.name, t]));

export function describe() {
  return TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
}

export function toolNames() { return TOOLS.map((t) => t.name); }

/** MCP-style tool descriptors, for the MCP server. */
export function mcpTools(prefix = 'atelier.') {
  return describe().map((t) => ({ ...t, name: t.name.startsWith(prefix) ? t.name : prefix + t.name }));
}

export async function call(name, args = {}, session) {
  const key = String(name).replace(/^atelier\./, '').replace(/^atelier_/, '');
  const t = TOOL_INDEX.get(key);
  if (!t) {
    return fail('unknown_tool', `no tool named ${JSON.stringify(name)}`, `try one of: ${TOOL_INDEX.size} tools — call help`);
  }
  return t.handler(args, session);
}

export function signature(name) { return TOOL_INDEX.get(String(name).replace(/^atelier\./, ''))?.inputSchema; }

function groupTools() {
  const groups = {
    orientation: ['help', 'skill.list', 'skill.read'],
    document: ['model.new', 'model.load', 'model.save', 'model.describe', 'model.stats', 'model.validate', 'model.query', 'model.inspect', 'model.patch', 'model.undo', 'model.redo', 'model.history', 'model.diff'],
    modelling: ['wall.add', 'wall.add_rect', 'opening.add', 'slab.add', 'space.add', 'column.add', 'beam.add', 'stair.add', 'component.list', 'component.place', 'entity.update', 'entity.remove', 'entity.copy', 'entity.transform', 'layout.snap_to_wall'],
    tags_materials: ['tag.add', 'tag.set', 'tag.assign', 'material.add', 'material.assign', 'outliner'],
    display: ['scene.add', 'scene.list', 'view.plan', 'view.elevation', 'view.section', 'view.svg', 'view.budget', 'view.pick'],
    analysis: ['audit.standards', 'schedule.rooms', 'schedule.doors', 'schedule.windows', 'schedule.walls', 'schedule.components', 'takeoff.materials', 'report.quantity'],
    formats: ['export.ifc', 'export.dxf', 'export.gltf', 'export.obj', 'export.stl', 'export.json', 'export.svg', 'export.all', 'import.file'],
  };
  const out = {};
  for (const [g, names] of Object.entries(groups)) out[g] = names.filter((n) => TOOL_INDEX.has(n));
  return out;
}

function ringArea(ring) {
  let a = 0;
  for (let i = 0; i < ring.length; i++) {
    const p = ring[i];
    const q = ring[(i + 1) % ring.length];
    a += p[0] * q[1] - q[0] * p[1];
  }
  return a / 2;
}

export { TOOLS, GPU_BUDGET, buildDemo, validateDocument, S };
