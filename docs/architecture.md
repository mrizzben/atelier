# Architecture

Ten lines, then the details.

1. A model is a JSON document (`atelier/1`) of **intent**: walls with thickness,
   rooms with a program, windows with a sill height.
2. Geometry is **derived** on demand: `buildModel()` turns entities into planar
   faces, `tessellate()` packs them into one interleaved GPU buffer.
3. Drawings are derived from the same source: a plan is a 2D drawing IR, which an
   SVG writer or a DXF writer consumes.
4. Schedules, quantities, takeoff and the standards audit are also derived.
5. Writes go through one atomic transaction, `Model.patch()`, which validates and
   rolls back on failure, and journals an undo entry.
6. Agents reach all of it through one registry of 62 tools (`src/api/index.js`),
   exposed over MCP, a CLI and HTTP — three front doors, one implementation.
7. There is **no CSG kernel**. Openings are 1D interval subtraction on the wall
   axis, which is exact and keeps every face planar.
8. The renderer is a single WebGL2 buffer with one draw call per
   `(tag, transparent)` batch. No textures, no shadow maps, no post-processing.
9. Every drawing path works with no GPU at all, which is a feature, not a
   fallback.
10. Zero runtime dependencies. Node builtins and the browser.

## Data flow

```text
                       ┌──────────────────────────────────────────┐
   agent (MCP/CLI/HTTP)│  src/api/index.js   62 tools, one registry│
                       └───────────────┬──────────────────────────┘
                                       │ atomic patch / query
                       ┌───────────────▼──────────────────────────┐
                       │  src/core/model.js   document + journal   │
                       │  src/core/schema.js  atelier/1 format     │
                       └───────────────┬──────────────────────────┘
                                       │ derived, never stored
        ┌──────────────────┬───────────┴───────────┬───────────────────┐
        ▼                  ▼                       ▼                   ▼
  build.js            draw.js               standards.js       formats/*
  faces               plan/elevation/       schedules          IFC DXF
        │             section IR            takeoff            glTF OBJ STL
        ▼                  │                audit              SVG JSON
  tessellate.js            ▼
  one 24-byte buffer   SVG writer
  + draw batches       (+ DXF writer)
        │
        ▼
  viewer (WebGL2, one draw call per batch)
```

Nothing below the model layer is stored. That single decision is what makes an
agent edit cheap: changing `wall.thickness` fixes geometry, plan poche, the wall
schedule, the IFC export, the material takeoff and the GPU budget in one write,
and it cannot go out of sync because there is nothing to sync.

## Invariants the test suite enforces

These are the properties that make the derived pipeline trustworthy. Each one
found a real defect when it was introduced, which is why they are tests and not
conventions.

| Invariant | Test | What it caught |
|---|---|---|
| A closed solid's faces satisfy `sum(area × normal) = 0` | `test/build.test.js` `closureCheck` | wall shells left open where an opening reached the floor or the head |
| Volume via the divergence theorem equals hand arithmetic | volume oracle tests | inverted jamb normals — invisible in the viewport, wrong in every export |
| Triangulation area equals ring area | `test/core.test.js` ring cases | hole bridging that emitted overlapping triangles and doubled slab areas |
| Component triangles are finite | demo fixture assertions | a box face list being read as a flat vertex list (118 of 259 faces NaN) |
| Output is byte-identical between runs | determinism tests | timestamps leaking into fixtures and exports |
| A bad patch leaves the document byte-identical | `patch is atomic` | partial application on failure |

Prefer invariants over screenshots when reviewing geometry code. Every one of the
defects above rendered beautifully.

## Why there is no CSG kernel

Architectural geometry is overwhelmingly "a profile swept along an axis, minus
rectangular holes". A wall is a 2D strip extruded vertically; a door is an
*interval on the wall's 1D axis*. So `build.js` resolves openings with
`intervalSubtract()` and the reveals, jambs, sills and heads fall out for free.

What that buys: every face is exactly planar, no numerical robustness problems, no
BSP tree, deterministic output, and an implementation measured in hundreds of lines
rather than tens of thousands.

What it costs: no arbitrary solid-versus-solid boolean. A diagonal void through a
slab is not expressible. `slab.holes` covers holes through slabs, and wall
openings are rectangles, arcs or holes in a wall.

**Trigger to add a clipper:** a user needs a non-rectangular void through a solid
that is not a wall or a slab hole. Not before. When it happens, the right move is
an exact polygon clipper feeding the existing face pipeline, not a BSP inside the
builders.

## Why one draw call per (tag, transparent)

Batch identity is baked into the vertex colour, so a batch needs no per-object
uniform. Twenty walls on one tag cost one draw call. Tag visibility is therefore
free at render time and also the primary performance control — which is a happy
coincidence: the thing architects already organise their model by is the thing
that determines frame cost.

The 24-byte stride is the other half: position `float32x3`, normal `int8x4`,
colour `uint8x4`, roughness/metallic `uint8x2`. Integrated GPUs of this class are
bandwidth limited, so bytes moved per frame matters more than anything the shader
does.

## Module map

| Path | Responsibility |
|---|---|
| `src/core/units.js` | millimetre canon, parsing `"3.2m"` / `"10'6\""`, formatting |
| `src/core/geom.js` | vectors, polygons, exact trapezoid triangulation, ear clipping, interval subtraction |
| `src/core/schema.js` | the `atelier/1` format, validation, default tags/materials/catalog |
| `src/core/model.js` | atomic `patch()`, undo/redo journal, queries, diff |
| `src/core/build.js` | entity to planar faces, immediately `openingPlacement()` |
| `src/core/components.js` | 14 parametric box generators (door, window, casework, fixtures) |
| `src/core/tessellate.js` | the GPU packet, draw batches, budget, CPU raycast |
| `src/core/draw.js` | plan/elevation/section drawing IR + the SVG sheet writer |
| `src/core/standards.js` | 10 design rules with citations, schedules, takeoff, cost |
| `src/api/index.js` | the 62-tool registry and the `Session` |
| `src/server/mcp.js` | MCP over stdio |
| `src/server/http.js` | viewer + HTTP API + SSE |
| `src/formats/*` | IFC, DXF, glTF, OBJ, STL, SVG writers; OBJ/STL/glTF/DXF readers |
| `viewer/*` | the small-GPU WebGL2 viewport |
| `bin/atelier.js` | CLI |
| `skills/*` | domain guidance packs served to agents |
