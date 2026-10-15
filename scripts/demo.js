#!/usr/bin/env node
// End-to-end walkthrough: build the demo flat through the public API, report the
// numbers that matter, and write the documentation set.
//
// This is the script to read when you want to know what atelier does. It fails
// loudly (non-zero exit) if validation fails or the GPU budget is exceeded, so it
// doubles as a smoke test for the whole stack.
//
//   node scripts/demo.js                  report only
//   node scripts/demo.js --out out        also write the document set
//   node scripts/demo.js --json           machine-readable report

import { Session, call } from '../src/api/index.js';
import { mkdir, writeFile } from 'node:fs/promises';

const argv = process.argv.slice(2);
const flag = (name, dflt) => {
  const i = argv.indexOf(`--${name}`);
  if (i < 0) return dflt;
  const v = argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
};
const asJson = argv.includes('--json');
const outDir = typeof flag('out', null) === 'string' ? flag('out') : null;

const hr = (t) => process.stdout.write(`\n\x1b[1m${t}\x1b[0m\n${'-'.repeat(t.length)}\n`);
const say = (...a) => process.stdout.write(a.join('') + '\n');
const failures = [];
const check = (label, ok, detail = '') => {
  say(`${ok ? '  ok  ' : ' FAIL '} ${label}${detail ? '  ' + detail : ''}`);
  if (!ok) failures.push(label);
};

const session = Session.demo({ cwd: process.cwd() });
const report = {};

// ---------------------------------------------------------------- the model
hr('1. The model');
const stats = await call('model.stats', {}, session);
report.model = stats.data;
say(`  ${stats.data.entities} entities: ${Object.entries(stats.data.byKind).map(([k, v]) => `${v} ${k}`).join(', ')}`);
say(`  built geometry: ${stats.data.geometry.faces} faces -> ${stats.data.geometry.triangles} triangles`);

const valid = await call('model.validate', {}, session);
report.validation = { errors: valid.data.errors, warnings: valid.data.warnings };
check('model validates with no errors', valid.data.errors.length === 0);
check('model validates with no warnings', valid.data.warnings.length === 0, valid.data.warnings.map((w) => w.message).join('; '));

// ------------------------------------------------------------------ budget
hr('2. Small-GPU budget');
const budget = await call('view.budget', {}, session);
report.budget = budget.data;
say(`  ${budget.data.stats.triangles} triangles, ${budget.data.stats.drawCalls} draw calls, ${(budget.data.stats.bytes / 1024).toFixed(0)} KB of vertex+index data`);
say(`  limits: ${budget.data.limits.triangles} tris, ${budget.data.limits.drawCalls} draws, ${(budget.data.limits.vramBytes / 1048576).toFixed(0)} MB`);
check('within the triangle budget', !budget.data.over.some((o) => o.metric === 'triangles'));
check('within the draw-call budget', !budget.data.over.some((o) => o.metric === 'drawCalls'));
for (const s of budget.data.suggestions) say(`  suggestion: ${s}`);

// ---------------------------------------------------------------- drawings
hr('3. Drawings (no GPU involved)');
const plan = await call('view.plan', { level: 'L1' }, session);
report.plan = plan.data;
say(`  plan: ${plan.data.counts.polys} polygons, ${plan.data.counts.lines} lines, ${plan.data.counts.curves} arcs, ${plan.data.dims.length} dimensions`);
for (const d of plan.data.dims.filter((x) => x.axis === 'area')) say(`    ${d.name}: ${d.text}`);
check('plan produced room areas', plan.data.dims.filter((d) => d.axis === 'area').length === 5);

for (const dir of ['south', 'east']) {
  const el = await call('view.elevation', { dir }, session);
  say(`  elevation ${dir}: ${el.data.counts.polys} faces painter-sorted`);
}
const sec = await call('view.section', { axis: 'x', offset: 5400 }, session);
say(`  section x=5400: ${sec.data.counts.lines} lines`);

// ---------------------------------------------------------------- analysis
hr('4. Quantities and schedules');
const q = await call('report.quantity', {}, session);
report.quantity = q.data;
say(`  floor area ${q.data.floor_area_m2} m2 across ${q.data.rooms} rooms`);
say(`  ${q.data.doors} doors, ${q.data.windows} windows, ${q.data.glazed_area_m2} m2 glazed (ratio ${(q.data.glazing_to_floor_ratio * 100).toFixed(1)}%)`);
say(`  wall volume ${q.data.volumes_m3.walls} m3, slab volume ${q.data.volumes_m3.slabs} m3`);

const rooms = await call('schedule.rooms', {}, session);
report.rooms = rooms.data.rooms;
for (const r of rooms.data.rooms) {
  say(`    ${String(r.number ?? '').padEnd(3)} ${String(r.name).padEnd(18)} ${String(r.area_m2).padStart(6)} m2  glazing ${(r.glazing_ratio * 100).toFixed(1)}%  h=${r.height_mm}`);
}

const takeoff = await call('takeoff.materials', {}, session);
report.takeoff = takeoff.data.takeoff;
say(`  ${takeoff.data.takeoff.length} materials, ${takeoff.data.takeoff[0].area_m2} m2 of ${takeoff.data.takeoff[0].name} at the top`);

// ------------------------------------------------------------------ audit
hr('5. Standards audit (advisory)');
const audit = await call('audit.standards', {}, session);
report.audit = audit.data;
say(`  ${audit.data.counts.error} errors, ${audit.data.counts.warning} warnings`);
for (const i of audit.data.issues) say(`    [${i.severity}] ${i.rule} (${i.code}): ${i.message}`);
say(`  ${audit.data.disclaimer}`);

// ------------------------------------------------------------------ writes
if (outDir) {
  hr('6. Document set');
  const all = await call('export.all', { dir: outDir, level: 'L1', scale: 1 / 75, paper: 'A3' }, session);
  report.export = all.data;
  if (!all.ok) {
    say(`  export failed: ${all.error.message}`);
    failures.push('export.all');
  } else {
    for (const f of all.data.written) say(`  wrote ${f}`);
    for (const f of all.data.failures) say(`  MISSING ${f.what}: ${f.error.message}`);
    check('every artefact written', all.data.failures.length === 0, all.data.failures.map((f) => f.what).join(', '));
  }
  await mkdir(outDir, { recursive: true });
  await writeFile(`${outDir}/report.json`, JSON.stringify(report, null, 2));
  say(`  wrote ${outDir}/report.json`);
}

// ------------------------------------------------------------------ verdict
hr(failures.length ? `FAILED: ${failures.join(', ')}` : 'All checks passed');
if (asJson) process.stdout.write(JSON.stringify(report, null, 1) + '\n');
process.exit(failures.length ? 1 : 0);
