# Formats — what each writer guarantees

The writers all start from the same place (`src/formats/common.js`:
`collectFacets`, or the drawing IR from `src/core/draw.js`) and none of them
touches a GPU. `src/formats/index.js` is the registry; `src/api/index.js` exposes
them as `export.*` tools.

| File | Entry point | Output |
|---|---|---|
| `ifc.js` | `writeIFC(model, opts)` | IFC4 SPF (ISO 10303-21) |
| `ifc.js` | — | `readIFC` is not implemented (see below) |
| `dxf.js` | `writeDXF(model, opts)` | AutoCAD R12 ASCII DXF, 2D linework or 3D faces |
| `dxf.js` | `readDXF(text)` | `{ layers, entities, units, unsupported }`, best effort |
| `svg.js` | `writeSVG(model, opts)` | one sheet: plan + 2 elevations + section + title block |
| `gltf.js`, `obj.js`, `stl.js` | existing writers | mesh interchange and fabrication |

`opts` is the same shape for all of them:
`{ level, cutHeight, scale, paper, project, title, visibleOnly }`, plus
`mode: 'plan'|'3d'` and `kind: 'plan'|'elevation'|'section'` for DXF.

## Determinism is a contract, not a nicety

Every writer must return **byte-identical** output for the same model. That means:

- no `Date.now()`, no `Math.random()` — identifiers come from
  `stableGuid(seed)` and dates come from the document
  (`project.created`), never from the clock;
- anything iterated out of a `Map`/`Set` is sorted first (DXF layers are emitted
  in name order, not in tag-creation order);
- STEP reals are rounded to six decimals, SVG coordinates to three.

`test/formats.test.js` writes every format twice for two fixtures and compares
the bytes. If you add a writer, add it to that list.

## IFC: GlobalId stability and its limit

GlobalIds are deterministic, derived from
`stableGuid("<project>|<kind>:<entity id>")`, where `<project>` is
`project.uuid ?? project.name ?? 'atelier'`.

Known limitations, stated rather than papered over:

- **Renaming the project changes every GlobalId in the export.** Two exports of
  the same building under different project names are not the "same" file to a
  receiver. Set `project.uuid` once and keep it if you need stable identity
  across a rename.
- **A document with no project name shares the `'atelier'` namespace** with every
  other unnamed document, so two unnamed projects collide.
- The id is a 64-bit hash, not a UUID: it carries ~64 bits of entropy, not the
  132 bits that 22 characters of a 64-symbol alphabet suggest. That is fine for
  project-scale models (collisions are not plausible below millions of ids per
  project) and it is not a global identity scheme. `stableGuid` must be indexed
  with the **top** bits of its state, never the low bits — the low bits of a
  linear congruential generator have short periods, which collapses the output
  space to ~2000 ids. The collision test in `test/formats.test.js` pins this.

## What the IFC writer deliberately does not do

`writeIFC` is coordination-grade, not rendering-grade. It omits: surface styles
and colours, property sets and quantity sets, door leaf / window frame detail
(an opening's bounding prism stands in), non-rectangular wall openings and any
solid-vs-solid boolean (decision D1: no CSG kernel), mitred wall joints (the
exporter matches the builder's butt joints), and grids/annotation. The reasoning
for each is at the bottom of `src/formats/ifc.js`.

Reading IFC back is **not** implemented: parsing arbitrary IFC4 (with its
inverse relationships, units and boolean result chains) is a project of its own,
and a half-parser that silently drops a storey is worse than a clear error.

## DXF: what R12 costs

R12 (AC1009) is the last version every CAD tool reads, and the last one with no
object ids, layouts or subclass markers. The price:

- no `LWPOLYLINE` — polylines are `POLYLINE` + `VERTEX` + `SEQEND`;
- no true colour — layer colours are nearest-match AutoCAD Colour Indices;
- layer 0 is not emitted: the model already has a real layer namespace
  (`A-WALL`, `A-GLAZ`, ...) and one layer is emitted per **visible tag**;
- `$INSUNITS` is an R13+ variable. R12 readers ignore it, modern ones honour it,
  and without it a 10 800-unit building is guessed to be 10 800 inches;
- dimension *entities* are not emitted. `draw.js` already draws dimensions as
  linework and text, and R12 DIMENSION needs a DIMSTYLE table plus a block
  definition. The machine-readable `dims` array stays available through
  `view.plan`.

## SVG: why `writeSVG` does not call `drawingToSVG`

`drawingToSVG` renders one view onto a whole sheet and stamps `new Date()` into
its title block, so its bytes change every run. `writeSVG` composes the sheet
itself from the same drawing IR (polys / lines / curves / texts / extents) with
the same styles copied from `draw.js`, so a plan drawn here and one drawn by
`view.svg` look like the same drawing. Faces are painted in depth order across
the whole view rather than layer by layer, because elevations rely on painter
sorting to hide their own back faces.
