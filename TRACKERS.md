# TRACKERS.md — atelier build tracker

**What we are building.** `atelier` — an agent-native architectural modeler for
architects, interior designers and building designers. Feature scope = groups
1–4 of the SketchUp 2021 evidence report:

| Group | Feature | atelier's version |
|---|---|---|
| 1 | Modeling toolset | Semantic parametric solids (wall/slab/column/beam/stair/space) — *intent*, not vertex soup. No CSG kernel. |
| 2 | Display, styles, scenes, animation | Styles + scenes + sections + time-of-day, rendered by a 24-byte-stride single-buffer WebGL2 renderer. |
| 3 | Materials, components, tags, outliner | Material table, parametric component catalog, AIA-style tags, derived outliner/schedules. |
| 4 | File formats | IFC4, DXF, glTF, OBJ, STL, SVG (plan/elevation/section), JSON. |

**Two hard constraints that drive every decision**

1. *Agentic-first.* Agents (Claude, Codex, pi, Hermes) drive the model through
   MCP tools / CLI / HTTP. Every mutation is an atomic, undoable patch. Every
   read is a token-budgeted summary. Domain skills ship in the repo.
2. *Small GPU.* Target hardware is literally the machine this was built on:
   Intel HD 530 + Radeon Pro 450 (2 GB). Budget: <250k tris, <64 draw calls,
   <12 MB VRAM, no shadow maps, no textures, no post-processing, and a
   **GPU-free mode** (SVG plan/elevation) that agents use by default.

## Progress

| # | Task | Status | Notes |
|---|---|---|---|
| 1 | Scaffold repo | ✅ done | `ad4de26` |
| 2 | Core geometry (`geom.js`, `units.js`) | ✅ done | earCut w/ holes, interval subtraction, transforms |
| 3 | Schema + document store + journal | ✅ done | `schema.js`, `model.js` — atomic `patch()`, undo/redo, diff |
| 4 | Solid builders + tessellation | ✅ done | `build.js`, `tessellate.js`, `components.js` |
| 5 | Derivations: plan/elevation/section | ✅ done | `draw.js` → 2D IR → SVG (DXF in lane A). Verified visually. |
| 6 | Schedules, takeoff, standards audit | ⬜ next | `schedule.js`, `standards.js` |
| 7 | Agent API surface (tool registry) | ⬜ | `src/api/index.js` — the contract for lane B |
| 8 | Lane A: formats + importers | ⬜ delegated | `src/formats/*` |
| 9 | Lane B: MCP server, CLI, HTTP, viewer | ⬜ delegated | `src/server/*`, `bin/`, `viewer/*` |
| 10 | Lane C: skills + docs | ⬜ delegated | `skills/*`, `docs/*` |
| 11 | Integrate, test, perf budget assert | ⬜ | `node --test`, budget assert on demo building |
| 12 | Final verification + README + demo | ⬜ | small apartment example, end-to-end run |

## Progression checks (must pass before "done")

- [ ] `node --test` green, no network, no dependencies (`package.json` deps = {})
- [ ] `echo '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | atelier mcp` lists all tools
- [ ] An agent can build a 2-bedroom flat from scratch using only MCP tools
- [ ] `atelier build --out out/` produces .ifc + .dxf + plan.svg + .gltf
- [ ] Budget assert: demo flat < 250k tris, < 64 draws, < 12 MB
- [ ] Viewer renders on Intel HD 530 at ≥30fps @ 1600×1000 (documented measurement)
- [ ] Round-trip: export glTF → import glTF → same triangle count
- [ ] No GPU needed for: plan, elevation, section, schedule, takeoff, audit

## Interfaces frozen before delegation (do not drift)

```
buildModel(model, opts) -> {faces, skipped}          # core/build.js
tessellate(faces, doc, opts) -> {buffer, indices, count, batches, stats}
packetToBase64(packet) -> {stride, offsets, count, batches, stats, vertices, indices}
Model: create/fromJSON/toJSON, patch(ops)->{ok,ids,error}, undo/redo, query, summarize, diff, stats
api.call(name, args, ctx) -> {ok, data?, error?}      # every tool, uniformly
api.describe() -> {name, description, inputSchema}[]  # MCP-compatible
```

## Log

- `ad4de26` scaffold.
- `8063562` core: geometry, document store, builders, tessellator (D1–D5 decisions).
- `HEAD` drawings + SVG + demo fixture. Demo flat: 40 entities, 278 tris, 3 draw calls,
  15 KB GPU data, 0 validation errors/warnings.
- next: schedules/standards → freeze `api` → fan out 3 lanes (formats / server+viewer / skills).
- pitfalls hit so far (all now tested against the demo fixture): `kind` field collision,
  interval-vs-scalar transform bug, off-wall openings, door swing quadrant.
  §Interfaces are proving stable; no drift yet.

### Progress log (continued)

- Core now green: 41 node:test cases, zero dependencies, `node --test test/*.test.js`.
- Bugs found and fixed by the test suite itself, in order of severity:
  1. component parts were a list of 6 quads but were placed as a flat vertex list
     (118 of 259 faces had NaN coordinates).
  2. wall shells were left open where an opening reached the floor or the head.
  3. jamb outward normals inverted (proved with a divergence-volume oracle).
  4. earCut bridged holes with a heuristic that broke at 2+ holes and emitted
     overlapping triangles, silently doubling slab areas. Replaced with exact
     trapezoid decomposition.
  5. `patch()` skipped validation for `add` ops (no id yet), so an entity could
     reference a missing host wall and still report success.
  6. opening sub-type field collided with the entity kind field.
  7. `toDom()` applied to an interval instead of a scalar.
- All seven are now regression tests. The volume oracle (divergence theorem) is
  the cheapest proof that a builder emits a closed, outward-oriented solid.
EOF && cat >> REVIEW.md <<'EOF'

## Review round 1 — what the test suite caught

Lesson worth keeping: every one of these was invisible in the viewport. The plan
looked right, the model looked right, and the geometry was wrong. What found them
was cheap invariants — closure (sum of area x normal = 0), exact volume via the
divergence theorem, and triangulation area equal to ring area. Prefer invariants
over screenshots when reviewing geometry code.

| # | Fix | Guard now in place |
|---|---|---|
| 1 | component parts unwrapped correctly | zero NaN faces asserted on the demo |
| 2 | wall sole/top split by openings that reach them | `closureCheck()` per wall case |
| 3 | jamb normals point into the void | volume oracle for 4 opening types |
| 4 | earCut -> exact trapezoid decomposition for holed rings | 9 ring shapes, area-exact |
| 5 | `patch()` validates entities it just created | invalid `add` op rejected + opIndex |
| 6 | opening sub-type renamed `type` | `Model.add` throws on the collision |
| 7 | interval transform bug | pass opening volume exact |

Still open from round 0: delta snapshots (#2), Uint16 indices (#4), dedupe rounding
toward zero (#5), stair interior faces (#6), wall joint mitring (#9), sheet centring
(#11). None block the agent surface or the viewer.
EOF && node --test test/*.test.js 2>&1 | grep -E "^# (tests|pass|fail)|^ℹ (tests|pass|fail)" ; git add -A && git -c user.name=atelier -c user.email=atelier@local commit -qm "fix(core): exact triangulation for holed rings + 41-case regression suite

Geometry invariants found seven defects that no screenshot would have shown
(each now a test):
- component parts are box face lists, not flat vertex lists (NaN coords)
- wall sole/top must split where an opening reaches them, or the shell is open
- jamb outward normals were inverted; proved with a divergence-volume oracle
- earCut: hole bridging is a heuristic that breaks at 2+ holes and emits
  overlapping triangles, silently doubling slab areas. Replaced with exact
  vertical-slab trapezoid decomposition: no bridging, no hole orientation
  requirement, exact for any simple ring
- patch() skipped validation for add ops (no id yet) so entities could
  reference a missing host wall and still report success
- opening sub-type field renamed kind -> type (collided with entity kind)
- toDom() applied to an interval instead of a scalar

Also: schedules, standards audit, takeoff, cost estimate, demo flat fixture." && git log --oneline | head -4
