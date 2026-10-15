# atelier

An agent-native architectural modeller for architects, interior designers and
building designers. Agents drive it through MCP, a CLI or HTTP; humans watch the
same model in a viewport that runs on integrated graphics.

The bet is simple: **a model should store intent, not vertices.** A wall knows its
thickness. A window knows its sill height. Everything else — geometry, floor
plans, elevations, sections, IFC, schedules, quantity takeoff, cost, the GPU
budget — is derived. Change one number and every one of those changes with it,
with nothing to keep in sync.

## Two constraints, enforced

**1. Small GPU.** The reference machine is an Intel HD 530 (integrated) with a
Radeon Pro 450 and 2 GB — an ordinary laptop. So: one interleaved 24-byte vertex
buffer, one draw call per `(tag, transparent)` batch, no textures, no shadow maps,
no post-processing, no idle render loop, and a pixel-ratio slider for trading
sharpness against fill rate. Anything that cannot be drawn on that hardware still
has to be *producible*, so every drawing path works with no GPU at all.

**2. Agentic first.** 62 tools, one registry, three front doors. Every write is an
atomic, validated, undoable patch. Every read is a compact summary rather than a
whole model. Domain guidance ships as skill packs that agents can read through the
same channel they use to edit.

## Measured

On the demo flat (a two-bedroom, 83 m² flat: 8 walls, 10 openings, 5 rooms, 16
placed components), on the reference machine:

| | |
|---|---|
| entities | 40 |
| triangles | **1 704** |
| draw calls | **10** |
| vertex + index data | **94 KB** |
| budget | 250 000 tris / 64 draws / 12 MB → ~3 orders of magnitude of headroom |
| plan drawing | 39 polygons, 32 lines, 4 door swings, 16 dimensions, no GPU |
| full document set | 13 artefacts in one call: JSON, IFC, DXF, glTF, OBJ+MTL, STL, 4 SVG sheets, schedules |
| test suite | **102 tests**, zero dependencies, `--test-force-exit` |

That headroom is the point: the demo is a flat, but the *architecture* is what is
being validated.

## Install and run

No dependencies. Node 20+.

```bash
git clone <this repo> atelier && cd atelier
node scripts/demo.js              # build the demo flat and report everything
node --test test/*.test.js        # 43 tests
```

## The three agent surfaces

### MCP (Claude Code, Codex, pi, Hermes)

```bash
claude mcp add atelier -- node "$PWD/bin/atelier.js" mcp
```

A generic `mcp.json` entry:

```json
{ "mcpServers": { "atelier": { "command": "node", "args": ["/abs/path/bin/atelier.js", "mcp"] } } }
```

The server exposes all 62 tools as `atelier.<name>`, plus resources:
`atelier://model`, `atelier://schema`, `atelier://budget` and one resource per
skill pack. Stdout is the protocol channel; logs go to stderr.

### CLI

```bash
atelier demo                                                  # report on the demo flat
atelier run view.budget --json '{}'                            # call any tool
atelier run wall.add --json '{"path":[[0,0],[6000,0]],"thickness":200}'
atelier run view.svg --json '{"kind":"plan","path":"out/plan.svg","scale":0.02}'
atelier build --demo --out out --scale 75                      # full document set
atelier tools                                                  # list every tool
```

### HTTP + viewer

```bash
atelier serve --demo --port 7373
```

| Endpoint | Purpose |
|---|---|
| `GET /` | the WebGL2 viewer |
| `GET /api/model` | the document JSON |
| `GET /api/packet` | the GPU packet (one buffer + batches) and the budget |
| `GET /api/stats` | counts, extents, geometry stats |
| `GET /api/plan.svg?scale=&paper=` | the plan as SVG, no GPU needed |
| `GET /api/events` | Server-Sent Events (`event: model`): the view updates when an agent edits |
| `POST /api/tools/<name>` | call any tool |
| `POST /api/mcp` | one MCP frame over HTTP |

## A 60-second tour

```bash
node scripts/demo.js
```

It builds the demo flat through the public API and prints: 40 entities and 1 704
triangles; a plan with 16 dimensions and five room areas; 83.16 m² of floor at
10.2 % glazing; 23.6 m³ of wall and 17.7 m³ of slab; a material takeoff led by
351 m² of paint; and the standards audit, which finds one real error — the
bathroom door at 700 mm clear width — plus two daylight warnings. Every number is
derived from the same 40 entities.

Then ask an agent to fix it:

```text
atelier.model.inspect   { "id": "O-0010" }             -> 800 mm structural, 700 mm clear
atelier.entity.update   { "id": "O-0010", "fields": { "width": 900 } }
atelier.audit.standards {}                             -> clean
atelier.view.svg        { "kind": "plan", "path": "out/plan.svg", "scale": 0.02 }
```

## Architecture in ten lines

A `Model` holds an `atelier/1` JSON document of intent. `Model.patch()` applies
batches of ops atomically, validating and rolling back on failure, and journals an
undo entry. `buildModel()` derives planar faces, and `tessellate()` packs them into
one interleaved buffer with one draw range per `(tag, transparent)` pair.
`draw.js` derives plan, elevation and section drawings from the same faces into a
small vector IR that both the SVG and the DXF writers consume. `standards.js`
derives schedules, takeoff, cost and the advisory rules audit. All 62 tools in
`src/api/index.js` call into those, and MCP, the CLI and HTTP are thin front doors
over that one registry. There is no CSG kernel — openings are 1D interval
subtraction on the wall axis, which keeps every face planar and the output
deterministic. Full detail in [docs/architecture.md](docs/architecture.md).

## Skills

Agents get domain guidance, not just tool schemas:

| Pack | Covers |
|---|---|
| `atelier-modelling` | walls, openings, slabs, rooms; the opening convention; the traps |
| `atelier-space-planning` | area targets, circulation, daylight, furniture runs |
| `atelier-documentation` | plan/elevation/section sets, scales, the pre-issue checklist |
| `atelier-formats` | IFC/DXF/glTF/OBJ/STL — what survives and what is lost |
| `atelier-small-gpu` | staying inside the budget, and when to stop using a viewport |
| `atelier-review` | validating, auditing and reporting on a model |

```text
atelier.skill.list  {}
atelier.skill.read  { "name": "atelier-modelling" }
```

## Honest limitations

- **No CSG.** Openings are the way to cut a wall; `slab.holes` cuts a slab.
  Arbitrary solid subtraction is not supported. The trigger to add it is documented
  in [docs/roadmap.md](docs/roadmap.md).
- **Straight and prismatic only.** Vertical walls, straight stairs, 16-gon circular
  columns. No curved walls, no raking geometry.
- **Sections have no poche fill** for cut solids, and elevations remove hidden
  lines by painter-sorting rather than depth sorting, which is approximate where
  glass is involved.
- **The standards audit is advisory.** It encodes IBC/ADA reference defaults with
  citations. It cannot see local amendments or existing-building allowances. Never
  present it as a compliance certificate.
- **Import is one-way.** DXF arrives as linework, OBJ/STL/glTF as a triangle soup
  on the `A-MESH` tag. Nothing is converted back into walls or rooms.
- **IFC writes the coordination subset, and no property or quantity sets.** Walls,
  slabs, openings, doors, windows, spaces and materials all travel with correct
  22-character `GlobalId`s. But there are no `IfcPropertySet`s or
  `IfcElementQuantity`s, so **room numbers and room areas do not appear inside the
  IFC file** — they are re-derivable from the geometry and are in
  `schedules.json` beside it. A wrong quantity set in a coordinated model is worse
  than none, so they are omitted rather than guessed. Surface styles and colours
  are not exported either; materials travel as `IfcMaterial`.
- **DXF is R12 and carries dimensions as linework, not as `DIMENSION` entities.**
  R12 `DIMENSION` needs a `DIMSTYLE` table and a block definition, which would
  double the writer for a renderer that already draws them; the machine-readable
  dimension list stays available through `view.plan`'s `dims` array.
- **Sheets are dated from the document, never from the wall clock.** A derived
  drawing must be reproducible: the same document produces the same sheet bytes
  today and next year. Pass `date` when you want an issue date.
- **`readIFC` does not exist.** A half-parser that silently drops a storey is worse
  than a clear error.
- **One session, one document.** Concurrency is a single-writer atomic patch, not
  collaborative editing; the undo journal is in memory, not on disk.
- **Multi-segment wall volumes are estimates**, because the joint extensions
  overlap and the emitted surface is therefore not the union's boundary. Single
  solids — walls without joints, slabs, columns, beams — are exact.
- **The audit's clear width** is the structural opening minus a nominal 100 mm
  frame. A real leaf with a thick frame will be narrower.

## Provenance

Original work. Nothing is copied from any commercial CAD product: no assets, no
strings, no icons, no menu text. The layer-name convention (`A-WALL`, `I-FURN`) is
the public AIA/ISO-13567 style used across the industry, not a product's property.
The design rule thresholds are public code provisions and are cited individually in
`src/core/standards.js`.

Zero runtime dependencies.
