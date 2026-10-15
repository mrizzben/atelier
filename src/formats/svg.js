// SVG sheet writer: plan + two elevations + a section on one titled sheet, with
// a title block. This is the GPU-free deliverable — the drawing an agent gets
// back when it asks "what does this look like", with no GL context anywhere in
// the path.
//
// WHY THIS DOES NOT CALL drawingToSVG(): that helper renders a single view onto
// a full sheet and stamps `new Date()` into its title block, which makes its
// output change every run. Every writer in this repo is required to be
// byte-stable for the same model, so the sheet is composed here from the same IR
// that drawingToSVG consumes (polys / lines / curves / texts / extents). The
// styles are copied from draw.js deliberately rather than "improved": a plan
// exported here and a plan exported by view.svg must look like the same drawing.
//
// One composition difference worth knowing: faces are painted in depth order
// across the whole view, not layer by layer as drawingToSVG does. Elevations are
// painter-sorted (that is how they hide back faces with no depth buffer), and
// sorting inside each layer lets a nearer face on one layer be painted before a
// further face on another. Linework and text are emitted after all fills for the
// same reason.

import { PS, plan, elevation, section } from '../core/draw.js';
import { f6 } from './common.js';

/** Mirrors draw.js STROKE / FILL_LIGHT, which are not exported. */
const STROKE = { cut: 0.6, solid: 0.35, thin: 0.18, dashed: 0.18 };
const FILL_LIGHT = { 'wall-poche': 0.55, room: 0.05, column: 0.7, furniture: 0.06, 'slab-outline': 0.03 };
const MIN_TEXT_MM = 1.4;

const esc = (t) => String(t ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

/** Paper-space millimetres, rounded so the file is small and byte-stable. */
const mm = (v) => {
  const x = Math.round(Number(v) * 1e3) / 1e3;
  return Object.is(x, -0) ? 0 : x;
};

/**
 * One titled panel: a frame, a title strip, and the drawing fitted inside.
 * The requested scale is used when it fits and reduced when it does not — a
 * drawing that runs off the sheet is worse than one at an odd scale, and the
 * panel title always states the scale actually used.
 */
function renderPanel(panel) {
  const { drawing, x, y, w, h, scale } = panel;
  const titleH = 9;
  const pad = 3;
  const box = { x: x + pad, y: y + pad + titleH, w: w - pad * 2, h: h - titleH - pad * 2 };
  const bb = drawing.extents;
  const wWorld = Math.max(1, bb[1][0] - bb[0][0]);
  const hWorld = Math.max(1, bb[1][1] - bb[0][1]);
  const fit = Math.min(box.w / wWorld, box.h / hWorld);
  const s = Math.min(scale, fit);
  const ox = box.x + (box.w - wWorld * s) / 2;
  const oy = box.y + (box.h - hWorld * s) / 2;
  const T = (p) => [mm(ox + (p[0] - bb[0][0]) * s), mm(oy + (hWorld - (p[1] - bb[0][1])) * s)];
  const denom = s > 0 ? Math.round(1 / s) : 0;
  const clip = `clip-${panel.id}`;
  const color = (layer) => drawing.layers[layer] || '#808080';
  const out = [];

  out.push(`<g id="${panel.id}" data-kind="${esc(drawing.kind)}" data-scale="1:${denom}">`);
  out.push(`<rect x="${mm(x)}" y="${mm(y)}" width="${mm(w)}" height="${mm(h)}" fill="#ffffff" stroke="#202020" stroke-width="0.4"/>`);
  out.push(`<rect x="${mm(x)}" y="${mm(y)}" width="${mm(w)}" height="${mm(titleH)}" fill="#f4f4f2" stroke="#202020" stroke-width="0.2"/>`);
  out.push(`<text x="${mm(x + 2)}" y="${mm(y + 6)}" font-size="4" fill="#111">${esc(panel.title)}</text>`);
  out.push(`<text x="${mm(x + w - 2)}" y="${mm(y + 6)}" font-size="4" fill="#111" text-anchor="end">1:${denom}</text>`);
  out.push(`<g clip-path="url(#${clip})">`);

  // ---- fills, painted far to near so an elevation hides its own back faces
  const polys = drawing.polys.slice().sort((a, b2) => (b2.depth ?? 0) - (a.depth ?? 0));
  out.push('<g data-role="fills">');
  for (const p of polys) {
    const c = color(p.layer);
    const fill = p.role === 'elevation-face' ? p.fill : (p.fill ? c : 'none');
    if (fill === 'none') continue;
    const points = p.ring.map((q) => T(q).join(',')).join(' ');
    const opacity = p.role === 'elevation-face' ? '' : ` fill-opacity="${FILL_LIGHT[p.role] ?? 0.1}"`;
    out.push(`<polygon data-layer="${esc(p.layer)}" data-role="${esc(p.role)}" points="${points}" fill="${esc(fill)}"${opacity} stroke="none"/>`);
  }
  // Holes are punched after their own ring is filled: even-odd fill would work
  // too, but a white polygon keeps the result identical in every renderer.
  for (const p of polys) {
    for (const hole of p.holes || []) {
      out.push(`<polygon points="${hole.map((q) => T(q).join(',')).join(' ')}" fill="#ffffff" stroke="none"/>`);
    }
  }
  out.push('</g>');

  // ---- linework
  out.push('<g data-role="linework">');
  for (const p of polys) {
    out.push(`<polygon data-layer="${esc(p.layer)}" points="${p.ring.map((q) => T(q).join(',')).join(' ')}" fill="none" stroke="${esc(color(p.layer))}" stroke-width="${STROKE.thin}"/>`);
  }
  for (const l of drawing.lines) {
    const a = T(l.a);
    const b2 = T(l.b);
    const dash = l.style === 'dashed' ? ' stroke-dasharray="3 1.5"' : '';
    out.push(`<line data-layer="${esc(l.layer)}" x1="${a[0]}" y1="${a[1]}" x2="${b2[0]}" y2="${b2[1]}" stroke="${esc(color(l.layer))}" stroke-width="${STROKE[l.style] ?? STROKE.solid}"${dash}/>`);
  }
  for (const c of drawing.curves) {
    out.push(`<polyline data-layer="${esc(c.layer)}" points="${c.pts.map((q) => T(q).join(',')).join(' ')}" fill="none" stroke="${esc(color(c.layer))}" stroke-width="${STROKE[c.style] ?? STROKE.thin}"/>`);
  }
  for (const t of drawing.texts) {
    const at = T(t.at);
    const size = Math.max(MIN_TEXT_MM, t.height * s);
    const anchor = t.align === 'left' ? 'start' : t.align === 'right' ? 'end' : 'middle';
    const rot = t.rot ? ` transform="rotate(${mm(-t.rot)} ${at[0]} ${at[1]})"` : '';
    out.push(`<text data-layer="${esc(t.layer)}" x="${at[0]}" y="${at[1]}" font-size="${mm(size)}" fill="${esc(color(t.layer))}" text-anchor="${anchor}"${t.bold ? ' font-weight="bold"' : ''}${rot}>${esc(t.text)}</text>`);
  }
  out.push('</g>');
  out.push('</g>');
  out.push('</g>');
  return { markup: out.join('\n'), clip, box };
}

function titleBlock({ pw, ph, margin, height, fields, project }) {
  const x0 = margin;
  const y0 = ph - margin - height;
  const w = pw - margin * 2;
  const cols = 3;
  const rows = 2;
  const cw = w / cols;
  const rh = height / rows;
  const out = [`<g id="titleblock">`];
  out.push(`<rect x="${mm(x0)}" y="${mm(y0)}" width="${mm(w)}" height="${mm(height)}" fill="#ffffff" stroke="#202020" stroke-width="0.4"/>`);
  fields.forEach((cell, i) => {
    const col = i % cols;
    const row = Math.floor(i / cols);
    const cx = x0 + col * cw;
    const cy = y0 + row * rh;
    if (col > 0) out.push(`<line x1="${mm(cx)}" y1="${mm(cy)}" x2="${mm(cx)}" y2="${mm(cy + rh)}" stroke="#202020" stroke-width="0.2"/>`);
    if (row > 0) out.push(`<line x1="${mm(cx)}" y1="${mm(cy)}" x2="${mm(cx + cw)}" y2="${mm(cy)}" stroke="#202020" stroke-width="0.2"/>`);
    out.push(`<text x="${mm(cx + 2)}" y="${mm(cy + 5)}" font-size="2.6" fill="#666">${esc(cell[0])}</text>`);
    out.push(`<text x="${mm(cx + 2)}" y="${mm(cy + 13)}" font-size="4.6" fill="#111">${esc(cell[1])}</text>`);
  });
  out.push(`<text x="${mm(x0)}" y="${mm(y0 - 2.5)}" font-size="3.4" fill="#444">${esc(project)}</text>`);
  out.push('</g>');
  return out.join('\n');
}

/**
 * Write a documentation sheet: plan, two elevations and a section, each on its
 * own titled panel, plus a title block.
 *
 * @param {import('../core/model.js').Model} model
 * @param {object} [opts] `paper` (A4..A0, default A3), `scale` (default 1/50),
 *   `project`, `title`, `level`, `cutHeight`, `dir`/`dirs` for the elevations,
 *   `axis`/`offset` for the section
 * @returns {string} one SVG document, millimetres, no prolog and no date, so the
 *   bytes depend only on the model
 */
export function writeSVG(model, opts = {}) {
  const paperName = String(opts.paper || 'A3').toUpperCase();
  const paper = PS[paperName] || PS.A3;
  const [pw, ph] = paper;
  const scale = opts.scale ?? 1 / 50;
  const margin = 12;
  const tbH = 34;
  const gutter = 6;

  const planDrawing = plan(model, { level: opts.level, cutHeight: opts.cutHeight ?? 1200 });
  const dirs = opts.dirs ?? [opts.dir || 'south', (opts.dir || 'south') === 'south' ? 'east' : 'north'];
  // The default section plane is the middle of the footprint: offset 0 would cut
  // through nothing at all on a model that does not straddle the origin.
  const midX = (planDrawing.extents[0][0] + planDrawing.extents[1][0]) / 2;
  const axis = opts.axis || 'x';
  const offset = opts.offset ?? (axis === 'x' ? midX : (planDrawing.extents[0][1] + planDrawing.extents[1][1]) / 2);
  const level = model.doc.levels.find((l) => l.id === opts.level) || model.doc.levels[0];

  const views = [
    { id: 'view-plan', title: `Plan — ${level?.name || 'Level 1'} @ ${mm(opts.cutHeight ?? 1200)} mm`, drawing: planDrawing },
    ...dirs.map((dir) => ({
      id: `view-elevation-${dir}`,
      title: `Elevation — ${dir}`,
      drawing: elevation(model, { dir, level: opts.level }),
    })),
    {
      id: 'view-section',
      title: `Section — ${axis} = ${Math.round(offset)} mm`,
      drawing: section(model, { axis, offset, level: opts.level, flip: opts.flip }),
    },
  ];

  const panelW = (pw - margin * 2 - gutter) / 2;
  const panelH = (ph - margin * 2 - tbH - gutter) / 2;
  const panels = views.map((view, i) => ({
    ...view,
    x: margin + (i % 2) * (panelW + gutter),
    y: margin + Math.floor(i / 2) * (panelH + gutter),
    w: panelW,
    h: panelH,
    scale,
  }));

  // Two elevations plus plan and section fill a 2x2 grid; a different view count
  // still gets one panel per view rather than being silently dropped.
  const rendered = panels.map((p) => renderPanel(p));
  const projectName = opts.project || model.doc.project?.name || 'Untitled';
  const title = opts.title || 'General arrangement';
  const denom = scale > 0 ? Math.round(1 / scale) : 0;
  // Panel and sheet identity for the title block. The scale is the requested
  // one; each panel states the scale actually used after fitting.
  const viewNames = ['Plan', ...dirs, 'Section'].join(', ');
  const modelWidth = f6(planDrawing.extents[1][0] - planDrawing.extents[0][0]);

  const out = [];
  out.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${pw}mm" height="${ph}mm" viewBox="0 0 ${pw} ${ph}" data-paper="${esc(paperName)}" data-unit="mm" data-generator="atelier">`);
  out.push(`<title>${esc(`${projectName} — ${title}`)}</title>`);
  out.push('<style>text{font-family:Helvetica,Arial,sans-serif}line,polyline,polygon,path{vector-effect:non-scaling-stroke}</style>');
  out.push('<defs>');
  for (const r of rendered) {
    out.push(`<clipPath id="${r.clip}"><rect x="${mm(r.box.x)}" y="${mm(r.box.y)}" width="${mm(r.box.w)}" height="${mm(r.box.h)}"/></clipPath>`);
  }
  out.push('</defs>');
  out.push(`<rect x="0" y="0" width="${pw}" height="${ph}" fill="#ffffff"/>`);
  out.push(`<rect x="${mm(margin / 2)}" y="${mm(margin / 2)}" width="${mm(pw - margin)}" height="${mm(ph - margin)}" fill="none" stroke="#202020" stroke-width="0.5"/>`);
  for (const r of rendered) out.push(r.markup);
  out.push(titleBlock({
    pw, ph, margin, height: tbH, project: projectName,
    fields: [
      ['Project', projectName],
      ['Sheet', title],
      ['Views', viewNames],
      ['Drawing scale', `1:${denom}`],
      ['Units', 'millimetres'],
      ['Model width', `${modelWidth} mm`],
    ],
  }));
  out.push('</svg>');
  return `${out.join('\n')}\n`;
}
