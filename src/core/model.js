// The document store: mutations, atomic patches, an undo journal and diffing.
//
// Design note for agents: every mutation goes through `patch()` (or the thin
// add/update/remove wrappers). A patch is atomic — if any op fails validation
// the document is restored byte-for-byte and the failing op is reported with
// its index. That is what makes multi-step agent edits safe to retry.

import {
  FORMAT, KINDS, KIND_PREFIX, SchemaError, newDocument, normaliseEntity,
  validateDocument, wallLength,
} from './schema.js';

const HISTORY_LIMIT = 500;

export class Model {
  constructor(doc) {
    if (!doc || typeof doc !== 'object') throw new SchemaError('Model needs a document object');
    this.doc = doc;
    this._history = [];
    this._future = [];
    this._counters = {};
    this._reindex();
  }

  static create(opts = {}) {
    return new Model(newDocument(opts));
  }

  /** Parse a document from an object or a JSON string. Throws SchemaError on bad input. */
  static fromJSON(input) {
    let doc;
    if (typeof input === 'string') {
      try {
        doc = JSON.parse(input);
      } catch (e) {
        throw new SchemaError(`not valid JSON: ${e.message}`);
      }
    } else {
      doc = structuredClone(input);
    }
    if (!doc || !Array.isArray(doc.entities)) throw new SchemaError('not an atelier document (no entities array)', { field: 'entities' });
    return new Model(doc);
  }

  toJSON() { return this.doc; }
  serialize(pretty = false) { return JSON.stringify(this.doc, null, pretty ? 2 : 0); }

  // ------------------------------------------------------------- indexing
  _reindex() {
    this._byId = new Map();
    this._childOf = new Map(); // host id -> [ids]
    this._parentOf = new Map(); // id -> host/group id
    for (const e of this.doc.entities) {
      this._byId.set(e.id, e);
      const suffix = Number(String(e.id).split('-')[1]);
      const p = KIND_PREFIX[e.kind];
      if (p && Number.isFinite(suffix)) this._counters[p] = Math.max(this._counters[p] || 0, suffix);
    }
    for (const e of this.doc.entities) {
      if (e.kind === 'opening' && e.host) this._link(e.id, e.host);
      if (e.kind === 'group') for (const c of e.children || []) this._link(c, e.id);
    }
  }
  _link(childId, parentId) {
    this._parentOf.set(childId, parentId);
    if (!this._childOf.has(parentId)) this._childOf.set(parentId, []);
    const arr = this._childOf.get(parentId);
    if (!arr.includes(childId)) arr.push(childId);
  }
  _unlink(childId) {
    const parent = this._parentOf.get(childId);
    if (parent) {
      const arr = this._childOf.get(parent) || [];
      const i = arr.indexOf(childId);
      if (i >= 0) arr.splice(i, 1);
      this._parentOf.delete(childId);
    }
  }

  nextId(kind) {
    const p = KIND_PREFIX[kind];
    if (!p) throw new SchemaError(`unknown kind ${kind}`);
    this._counters[p] = (this._counters[p] || 0) + 1;
    return `${p}-${String(this._counters[p]).padStart(4, '0')}`;
  }

  // ------------------------------------------------------------- accessors
  get entities() { return this.doc.entities; }
  get(id) { return this._byId.get(id); }
  has(id) { return this._byId.has(id); }
  all(predicate) { return predicate ? this.doc.entities.filter(predicate) : [...this.doc.entities]; }
  ofKind(kind) { return this.doc.entities.filter((e) => e.kind === kind); }
  get level() { return this.doc.levels[0]; }

  levelById(id) { return this.doc.levels.find((l) => l.id === id); }
  /** Absolute Z of a point local to its level. */
  elevationOf(entity) { return (this.levelById(entity.level)?.elevation ?? 0) + (entity.base ?? 0); }
  worldZ(entity, localZ = 0) { return (this.levelById(entity.level)?.elevation ?? 0) + localZ; }
  childrenOf(id) { return (this._childOf.get(id) || []).map((c) => this.get(c)).filter(Boolean); }
  parentOf(id) { const p = this._parentOf.get(id); return p ? this.get(p) : undefined; }
  /** Walls that host this opening. */
  openingsOf(wallId) { return this.childrenOf(wallId).filter((e) => e.kind === 'opening'); }

  // -------------------------------------------------------------- mutation
  /**
   * Apply a batch of ops atomically.
   * Ops: {op:'add', kind, ...props} | {op:'add', entity}
   *      {op:'update', id, ...fields} | {op:'update', id, fields}
   *      {op:'remove', id}
   *      {op:'set', path, value}         dotted path into the document
   *      {op:'push', path, value}        append to a document array
   * @returns {{ok:boolean, ids:string[], error?:object, seq?:number}}
   */
  patch(ops, { label = 'patch', validate = true } = {}) {
    if (!Array.isArray(ops) || ops.length === 0) {
      return { ok: false, error: { code: 'patch.empty', message: 'patch needs at least one op' }, ids: [] };
    }
    const backup = this._snapshot(ops);
    const created = [];
    const opIds = [];
    try {
      for (let i = 0; i < ops.length; i++) {
        try {
          const id = this._applyOp(ops[i]);
          opIds.push(id);
          if (id) created.push(id);
        } catch (e) {
          e.opIndex = i;
          throw e;
        }
      }
      if (validate) {
        const report = this._validateTouched(ops, created);
        if (!report.ok) {
          const first = report.errors[0];
          const e = new SchemaError(`patch rejected: ${first.message}`, { field: first.code });
          e.id = first.id;
          throw e;
        }
      }
    } catch (e) {
      this._restore(backup);
      this._reindex();
      // Point at the op that caused it, even when validation found the problem
      // after the fact — an agent needs to know which op to fix.
      const derived = e.id !== undefined ? opIds.indexOf(e.id) : -1;
      const opIndex = e.opIndex ?? (derived >= 0 ? derived : 0);
      return {
        ok: false,
        ids: [],
        error: { code: e.code || e.name || 'patch.failed', message: e.message, opIndex, field: e.field, entity: e.id },
      };
    }
    const summary = ops.map((o, i) => (['set', 'push', 'pull'].includes(o.op)
      ? o.op + ' ' + o.path
      : (o.op + ' ' + (opIds[i] ?? o.id ?? '')).trim()));
    this._history.push({ seq: this._history.length + this._future.length + 1, t: Date.now(), label, ops: structuredClone(ops), summary, backup });
    if (this._history.length > HISTORY_LIMIT) this._history.shift();
    this._future.length = 0;
    this._reindex();
    return { ok: true, ids: created, seq: this._history.length, undoLabel: label };
  }

  _applyOp(op) {
    switch (op?.op) {
      case 'add': {
        const kind = op.kind || op.entity?.kind;
        if (!kind) throw new SchemaError('add op needs a kind', { field: 'kind' });
        const props = op.entity ? { ...op.entity } : { ...op };
        delete props.op; delete props.kind; delete props.id;
        const entity = normaliseEntity(kind, props);
        entity.id = op.id || this.nextId(kind);
        // Entities default onto the first storey, the way a drawing tool works.
        if (!entity.level) entity.level = this.doc.levels[0]?.id;
        if (this._byId.has(entity.id)) throw new SchemaError(`id ${entity.id} already exists`, { field: 'id' });
        this.doc.entities.push(entity);
        this._byId.set(entity.id, entity);
        if (entity.kind === 'opening' && entity.host) this._link(entity.id, entity.host);
        else if (entity.kind === 'group') for (const c of entity.children) this._link(c, entity.id);
        return entity.id;
      }
      case 'update': {
        const fields = op.fields || Object.fromEntries(Object.entries(op).filter(([k]) => !['op', 'id', 'fields'].includes(k)));
        const e = this._require(op.id);
        const structural = 'host' in fields || 'kind' in fields;
        Object.assign(e, fields);
        if (structural) {
          this._unlink(e.id);
          if (e.kind === 'opening' && e.host) this._link(e.id, e.host);
        }
        return e.id;
      }
      case 'remove': {
        return this._remove(op.id);
      }
      case 'set': {
        if (!op.path) throw new SchemaError('set op needs a path', { field: 'path' });
        setPath(this.doc, op.path, op.value);
        return null;
      }
      case 'push': {
        if (!op.path) throw new SchemaError('push op needs a path', { field: 'path' });
        const arr = getPath(this.doc, op.path);
        if (!Array.isArray(arr)) throw new SchemaError(`${op.path} is not an array`, { field: 'path' });
        arr.push(op.value);
        return op.value?.id ?? null;
      }
      case 'pull': {
        if (!op.path) throw new SchemaError('pull op needs a path', { field: 'path' });
        const arr = getPath(this.doc, op.path);
        if (!Array.isArray(arr)) throw new SchemaError(`${op.path} is not an array`, { field: 'path' });
        const i = arr.findIndex((x) => x.id === op.id || x.id === op.value?.id || x === op.value);
        if (i >= 0) arr.splice(i, 1);
        return null;
      }
      default:
        throw new SchemaError(`unknown op ${JSON.stringify(op?.op)}`, { field: 'op' });
    }
  }

  _remove(id) {
    const e = this._require(id);
    // Walls own their openings: deleting a wall deletes the openings in it.
    if (e.kind === 'wall') {
      for (const child of [...(this._childOf.get(id) || [])]) this._remove(child);
    }
    if (e.kind === 'group') for (const c of e.children || []) this._unlink(c);
    this._unlink(e.id);
    const i = this.doc.entities.indexOf(e);
    if (i >= 0) this.doc.entities.splice(i, 1);
    this._byId.delete(id);
    return id;
  }

  _require(id) {
    const e = this._byId.get(id);
    if (!e) throw new SchemaError(`no entity with id ${JSON.stringify(id)}`, { field: 'id' });
    return e;
  }

  // convenience wrappers -------------------------------------------------
  add(kind, props, opts) {
    // Catch the kind/`kind` collision explicitly rather than losing geometry.
    if (props && props.kind !== undefined && props.kind !== kind) {
      throw new SchemaError(
        `props.kind (${JSON.stringify(props.kind)}) conflicts with the entity kind (${JSON.stringify(kind)}); ` +
        'use `type` for sub-types such as an opening\'s door/window/pass',
        { kind, field: 'kind' },
      );
    }
    const r = this.patch([{ ...props, op: 'add', kind }], opts);
    if (!r.ok) throw Object.assign(new SchemaError(r.error.message, r.error), { patchResult: r });
    return this.get(r.ids[0]);
  }
  update(id, fields, opts) {
    const r = this.patch([{ op: 'update', id, fields }], opts);
    if (!r.ok) throw Object.assign(new SchemaError(r.error.message, r.error), { patchResult: r });
    return this.get(id);
  }
  remove(id, opts) {
    const r = this.patch([{ op: 'remove', id }], opts);
    if (!r.ok) throw Object.assign(new SchemaError(r.error.message, r.error), { patchResult: r });
    return r;
  }

  // ------------------------------------------------------------- snapshots
  _snapshot(ops) {
    const ids = new Set();
    for (const op of ops) {
      if (op?.id) ids.add(op.id);
      if (op?.op === 'remove') for (const c of this._childOf.get(op.id) || []) ids.add(c);

    }
    return {
      removed: [...ids].map((id) => this.get(id)).filter(Boolean).map((e) => structuredClone(e)),
      doc: structuredClone({
        levels: this.doc.levels, tags: this.doc.tags, materials: this.doc.materials,
        components: this.doc.components, project: this.doc.project, scenes: this.doc.scenes,
      }),
      entities: structuredClone(this.doc.entities),
      counters: { ...this._counters },
    };
  }
  _restore(snap) {
    this.doc.entities = snap.entities;
    this.doc.levels = snap.doc.levels;
    this.doc.tags = snap.doc.tags;
    this.doc.materials = snap.doc.materials;
    this.doc.components = snap.doc.components;
    this.doc.project = snap.doc.project;
    this.doc.scenes = snap.doc.scenes;
    this._counters = snap.counters;
  }

  /**
   * Validate what a patch touched, plus global reference checks.
   * `created` must be passed in: an 'add' op has no id until it runs, and
   * without it a patch could insert an entity referencing a missing host wall
   * and still report success.
   */
  _validateTouched(ops, created = []) {
    const touched = [...ops.map((o) => o?.id).filter(Boolean), ...created];
    if (touched.length === 0) return validateDocument(this.doc);
    const whole = validateDocument(this.doc);
    const relevant = whole.errors.filter((e) => !e.id || touched.includes(e.id));
    return { ok: relevant.length === 0, errors: relevant, warnings: whole.warnings.filter((w) => !w.id || touched.includes(w.id)) };
  }

  validate() { return validateDocument(this.doc); }

  // --------------------------------------------------------------- history
  get canUndo() { return this._history.length > 0; }
  get canRedo() { return this._future.length > 0; }

  undo() {
    const entry = this._history.pop();
    if (!entry) return { ok: false, error: { code: 'history.empty', message: 'nothing to undo' } };
    this._restore(entry.backup);
    this._reindex();
    this._future.push(entry);
    return { ok: true, undone: entry.label, seq: entry.seq };
  }
  redo() {
    const entry = this._future.pop();
    if (!entry) return { ok: false, error: { code: 'history.empty', message: 'nothing to redo' } };
    this._applyOpBatchSilently(entry.ops);
    this._history.push(entry);
    this._reindex();
    return { ok: true, redone: entry.label, seq: entry.seq };
  }
  _applyOpBatchSilently(ops) {
    for (const op of ops) {
      try { this._applyOp(structuredClone(op)); } catch { /* redo is best effort after undo */ }
    }
  }

  /** Compact, agent-readable history. */
  history(limit = 20) {
    return this._history.slice(-limit).map((h) => ({
      seq: h.seq, label: h.label, t: new Date(h.t).toISOString(),
      ops: h.summary ?? h.ops.map((o) => `${o.op} ${o.id ?? o.kind ?? ''}`.trim()),
    }));
  }

  // --------------------------------------------------------------- queries
  /**
   * Filter entities. All filters are optional and AND-ed.
   * bbox is [minx,miny,maxx,maxy] in world XY.
   */
  query({ kind, kinds, tag, level, ids, name, material, bbox, limit, has } = {}) {
    let list = this.doc.entities;
    if (kind) list = list.filter((e) => e.kind === kind);
    if (kinds) list = list.filter((e) => kinds.includes(e.kind));
    if (tag) list = list.filter((e) => e.tag === tag);
    if (level) list = list.filter((e) => e.level === level);
    if (material) list = list.filter((e) => e.material === material);
    if (ids) { const s = new Set(ids); list = list.filter((e) => s.has(e.id)); }
    if (name) {
      const n = String(name).toLowerCase();
      list = list.filter((e) => String(e.name || '').toLowerCase().includes(n));
    }
    if (has) list = list.filter((e) => e[has] !== undefined && e[has] !== null && !(Array.isArray(e[has]) && e[has].length === 0));
    if (bbox) {
      list = list.filter((e) => {
        const bb = entityBBox2D(this, e);
        if (!bb) return false;
        return !(bb[1][0] < bbox[0] || bb[0][0] > bbox[2] || bb[1][1] < bbox[1] || bb[0][1] > bbox[3]);
      });
    }
    return limit ? list.slice(0, limit) : list;
  }

  /** Project entities to compact rows — the shape agents actually read. */
  summarize(filter = {}, fields) {
    const rows = this.query(filter);
    return rows.map((e) => {
      const base = { id: e.id, kind: e.kind, tag: e.tag };
      if (e.name) base.name = e.name;
      if (e.level) base.level = e.level;
      if (fields) for (const f of fields) base[f] = e[f];
      else Object.assign(base, compactFields(e));
      return base;
    });
  }

  // ----------------------------------------------------------------- diff
  /** Structural diff between two documents, field-level for changes. */
  diff(otherDoc) {
    const a = new Map(this.doc.entities.map((e) => [e.id, e]));
    const other = otherDoc instanceof Model ? otherDoc.doc : otherDoc;
    const b = new Map((other.entities || []).map((e) => [e.id, e]));
    const added = [], removed = [], changed = [];
    for (const [id, e] of b) if (!a.has(id)) added.push(summaryOf(e));
    for (const [id, e] of a) if (!b.has(id)) removed.push(summaryOf(e));
    for (const [id, ea] of a) {
      const eb = b.get(id);
      if (!eb) continue;
      const fields = {};
      for (const k of new Set([...Object.keys(ea), ...Object.keys(eb)])) {
        if (k === 'id') continue;
        const va = JSON.stringify(ea[k]), vb = JSON.stringify(eb[k]);
        if (va !== vb) fields[k] = { from: ea[k], to: eb[k] };
      }
      if (Object.keys(fields).length) changed.push({ id, kind: ea.kind, fields });
    }
    return { added, removed, changed, counts: { added: added.length, removed: removed.length, changed: changed.length } };
  }

  stats() {
    const byKind = {};
    for (const e of this.doc.entities) byKind[e.kind] = (byKind[e.kind] || 0) + 1;
    return {
      entities: this.doc.entities.length,
      byKind,
      levels: this.doc.levels.length,
      tags: this.doc.tags.length,
      materials: Object.keys(this.doc.materials).length,
      components: Object.keys(this.doc.components).length,
      scenes: this.doc.scenes.length,
      historyEntries: this._history.length,
      bytes: this.serialize().length,
    };
  }
}

// ------------------------------------------------------------------ helpers
export function entityBBox2D(model, e) {
  const pts = [];
  const push = (p) => { if (p) pts.push(p); };
  switch (e.kind) {
    case 'wall': (e.path || []).forEach(push); break;
    case 'slab': case 'space': (e.outline || []).forEach(push); (e.holes || []).forEach((h) => h.forEach(push)); break;
    case 'column': push(e.at); break;
    case 'beam': push(e.from); push(e.to); break;
    case 'stair': push(e.at); break;
    case 'instance': push(e.pos); break;
    case 'mesh': (e.vertices || []).forEach((v) => push(v)); break;
    case 'opening': {
      const host = model.get(e.host);
      if (host) return entityBBox2D(model, host);
      break;
    }
    default: break;
  }
  if (!pts.length) return null;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of pts) {
    x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]);
    x1 = Math.max(x1, p[0]); y1 = Math.max(y1, p[1]);
  }
  return [[x0, y0], [x1, y1]];
}

function compactFields(e) {
  switch (e.kind) {
    case 'wall': return { length: Math.round(wallLength(e)), thickness: e.thickness, height: e.height, openings: (e.openings || []).length };
    case 'opening': return { host: e.host, width: e.width, height: e.height, sill: e.sill, along: Math.round(e.along) };
    case 'slab': return { thickness: e.thickness, top: e.top, area_m2: +(Math.abs(polyArea(e.outline)) / 1e6).toFixed(2), holes: (e.holes || []).length };
    case 'space': return { area_m2: +(Math.abs(polyArea(e.outline)) / 1e6).toFixed(2), program: e.program, number: e.number };
    case 'column': return { at: e.at, section: [e.w, e.d], height: e.height };
    case 'instance': return { component: e.component, pos: e.pos, rot: e.rot };
    case 'stair': return { width: e.width, rise: e.rise, tread: e.tread, count: e.count };
    case 'mesh': return { verts: (e.vertices || []).length, faces: (e.faces || []).length, source: e.source };
    default: return {};
  }
}

function polyArea(ring) {
  let a = 0;
  for (let i = 0, n = (ring || []).length; i < n; i++) {
    const p = ring[i], q = ring[(i + 1) % n];
    a += p[0] * q[1] - q[0] * p[1];
  }
  return a / 2;
}

function summaryOf(e) {
  const row = { id: e.id, kind: e.kind };
  if (e.name) row.name = e.name;
  return row;
}

export function getPath(obj, path) {
  return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}
export function setPath(obj, path, value) {
  const parts = path.split('.');
  const last = parts.pop();
  const target = parts.reduce((o, k) => {
    if (o[k] === undefined) o[k] = {};
    return o[k];
  }, obj);
  target[last] = value;
  return value;
}

export { KINDS, FORMAT };
