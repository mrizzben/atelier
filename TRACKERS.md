# TRACKERS.md — atelier build tracker

**What we are building.** `atelier` — an agent-native architectural modeller for
architects, interior designers and building designers. Feature scope = groups 1–4
of the SketchUp 2021 evidence report:

| Group | Feature | atelier's version |
|---|---|---|
| 1 | Modelling toolset | Semantic parametric solids (wall/slab/column/beam/stair/space) — *intent*, not vertex soup. No CSG kernel. |
| 2 | Display, styles, scenes, animation | Scenes + sections + sun time, rendered by a single-buffer WebGL2 renderer; every drawing path is GPU-free. |
| 3 | Materials, components, tags, outliner | Material table, 14-generator component catalog, AIA-style tags, derived outliner and schedules. |
| 4 | File formats | IFC4, DXF, glTF, OBJ, STL, SVG, JSON. |

**Two hard constraints that drive every decision**

1. *Agentic-first.* Agents drive the model through 62 MCP tools / CLI / HTTP.
   Every mutation is an atomic, undoable patch; every read is a compact summary;
   domain guidance ships as skill packs readable over the same channel.
2. *Small GPU.* Target hardware is literally this machine: Intel HD 530 +
   Radeon Pro 450 (2 GB). Budget: <250k tris, <64 draw calls, <12 MB, no shadow
   maps, no textures, no post-processing, and a **GPU-free mode** that agents use
   by default for anything they need to look at.

## Progress

| # | Task | Status | Evidence |
|---|---|---|---|
| 1 | Scaffold repo | ✅ | `ad4de26` |
| 2 | Core geometry (`geom.js`, `units.js`) | ✅ | exact trapezoid triangulation, interval subtraction |
| 3 | Schema + document store + journal | ✅ | atomic `patch()` with rollback, undo/redo, diff |
| 4 | Solid builders + tessellation | ✅ | volume-oracle tests pass exactly |
| 5 | Derivations: plan/elevation/section | ✅ | verified by rasterising the SVG and reading it |
| 6 | Schedules, takeoff, audit, cost | ✅ | `standards.js`, 10 cited rules |
| 7 | Agent API surface (62 tools) | ✅ | `src/api/index.js`, frozen |
| 8 | MCP server (stdio) | ✅ | handshake verified: initialize/tools/list/tools/call/resources/ping |
| 9 | CLI (`bin/atelier.js`) | ✅ | mcp, serve, run, demo, build, tools |
| 10 | glTF, OBJ, STL writers + registry | ✅ | round-trip counts match; glTF accessors now per primitive (was 18x overdraw) |
| 11 | Lane A: IFC, DXF, SVG sheet, reader tests | 🔄 running | subagent `7aeeb54d` |
| 12 | Lane B: HTTP server + WebGL2 viewer | 🔄 running | subagent `469781a5` |
| 13 | Skills (6 packs), docs, README | ✅ | `10a93f7` |
| 14 | glTF structural regression suite (17 tests) | ✅ | `e10a1c4`, 60 tests green |
| 15 | Lane A: IFC, DXF, SVG sheet, format tests | ✅ | 16 tests; independently re-verified: 508 IFC entities, 0 dangling refs, 101 distinct 22-char GlobalIds |
| 16 | Lane B: HTTP + SSE + WebGL2 viewer | ✅ | 89-test suite green; timed out at its report but the work landed and is verified below |
| 17 | Integration test + three integration fixes | ✅ | `test/api.test.js`, 102 tests green |
| 18 | Final end-to-end verification | ✅ | `node scripts/demo.js --out out` → 13 artefacts, exit 0 |
| 19 | Viewer verified in a real browser | ✅ | CDP-attached Chrome; HUD matches the packet; two cosmetic fixes |

## Progression checks (must all pass before "done")

- [x] `node --test test/*.test.js` green — 43 tests, zero dependencies
- [x] MCP handshake: `initialize`, `tools/list` (62 tools), `tools/call` returns ok
- [x] `echo '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | atelier mcp` responds
- [x] `node scripts/demo.js` exits 0 with a full report
- [x] Budget: demo flat 1 704 tris / 10 draw calls / 94 KB (limits 250k / 64 / 12 MB)
- [x] No GPU needed for: plan, elevation, section, schedule, takeoff, audit
- [x] IFC + DXF + SVG sheet exist and pass structural checks
- [x] `export.all` writes all 13 artefacts with `failures: []`
- [x] Round-trip: glTF/OBJ/STL → import → same triangle count
- [x] Viewer consumes the packet and checks the stride against its own contract
- [x] SSE pushes `event: model` so an agent edit updates a human's screen
- [x] Viewer renders correctly in a real browser (CDP-attached Chrome): geometry
      correct, HUD matching the packet (1108 tris / 7 draws / stride 24), tag
      visibility live-wired, SSE advancing. HUD wrap defect found by screenshot
      and fixed.
- [ ] Real-GPU frame rate on Intel HD 530 / Radeon Pro 450 — still not measured;
      the headless capture is SwiftShader. Manual check: `atelier serve --demo`
      then open the printed URL on the target machine.

## Interfaces frozen (do not drift)

```text
buildModel(model, opts) -> {faces, skipped}
tessellate(faces, doc, opts) -> {buffer, indices, count, batches, stats}
packetToBase64(packet) -> {stride, offsets, count, batches, stats, vertices, indices}
openingPlacement(wall, opening) -> {i,a,b,sill,head,through,clipped} | null
Model: create/fromJSON/toJSON, patch(ops)->{ok,ids,error}, undo/redo, query, summarize, diff, stats
api.call(name, args, session) -> {ok, data?} | {ok:false, error}
api.describe() -> {name, description, inputSchema}[]        (MCP-ready)
formats: writeIFC/writeDXF/writeGLTF/writeOBJ/writeSTL/writeSVG/readOBJ/readSTL/readGLTF/readDXF
```

## Log

- `ad4de26` scaffold.
- `8063562` core: geometry, document store, builders, tessellator.
- `3c458fa` exact triangulation + 42-case suite; seven geometry defects found by
  invariants rather than by looking at the model.
- `0867332` 62-tool agent surface.
- `42b3c9d` MCP server, CLI, demo walkthrough, glTF/OBJ/STL.
- `10a93f7` six skill packs, architecture/modelling/roadmap docs, README.
- running: lane A (IFC/DXF/SVG), lane B (HTTP + viewer).
- `e10a1c4` per-primitive glTF accessors + `test/gltf.test.js` (60 tests green).
- `fd87eaa` review notes for the stableGuid collision; `6fec9e7` inspect context guard.
- both lanes still running; steer count on the viewer lane is 2 (both delivered).
- both lanes finished. Lane A reported; lane B timed out at 30 min but its files are
  on disk and its tests pass. Two of its hangs were mine to clear (a leaked HTTP
  listener with `--test-timeout=0`, and a headless-Chrome run).
- integration found and fixed three real defects, all now in `test/api.test.js`:
  the OBJ sidecar crash, the wall-clock sheet date, and `EXPORT_OPTS` hiding the
  DXF/SVG drawing options. 102 tests green, 13 artefacts written, exit 0.
- `timeout` does not exist on macOS (exit 127); `--test-force-exit` is the hang guard.
