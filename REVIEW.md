# REVIEW.md — code review notes, known issues, decisions

Living document. Newest entries at the top of each section.

## Decisions (and what they cost)

**D1 — No CSG kernel.** Architectural geometry is "profile swept along an axis,
minus rectangular holes". Walls resolve openings by 1D interval subtraction
(`intervalSubtract`), so reveals/jambs/sills fall out for free and every face
stays exactly planar. *Cost:* no arbitrary solid-vs-solid boolean. *Trigger to
upgrade:* when a user needs a diagonal void through a slab, or a non-rectangular
wall opening. Then add a BSP or an exact polygon clipper — not before.
`ponytail:` markers sit in `build.js`.

**D2 — Z-up, millimetres, degrees everywhere.** Matches IFC and every CAD
exchange format. No unit state inside entities; conversion only at the edges
(`units.js`). *Cost:* every input string must be parsed, no bare "3" means 3 of
what — `parseLength` throws instead of guessing.

**D3 — Semantic entities, derived geometry.** The document stores intent (a wall
with a thickness). Faces are built on demand. An agent editing `thickness` fixes
faces, plans, schedules, IFC and takeoff in one write. *Cost:* every read pays
the build cost; mitigated by caching at the API layer if profiling demands it.

**D4 — Agents mutate through `patch()`.** Atomic, validated, journaled. A failed
op restores the document byte-for-byte and reports `opIndex`. Multi-agent work
therefore composes: each agent's patch is a transaction.

**D5 — Flat shading, vertex colours, no textures.** Small-GPU budget is spent on
bytes-moved, not on shader features. 24-byte interleaved stride, int8 normals,
uint8 colours, one buffer.

**D6 — Independent implementation, original assets.** Nothing is copied from
SketchUp: no assets, strings, icons or menu text. Tag names use the public
AIA/ISO-13567-style convention (`A-WALL`, `I-FURN`), which is an industry
standard, not a product's property.

## Open issues (fix list)

| # | Severity | Where | Issue |
|---|---|---|---|
| 1 | ✅ fixed | `build.js` | `kind` on an opening collided with the entity `kind` and silently dropped geometry → renamed the sub-type to `type`; `Model.add` now throws on the collision. Also fixed: `toDom()` applied to an interval instead of a scalar (NaN), door-swing arc quadrant, and off-host openings now resolved by one shared `openingPlacement()`. |
| 2 | high | `model.js` `_snapshot` | Snapshots **all** entities per patch (`structuredClone(this.doc.entities)`). O(n) per op ⇒ an agent doing 1000 small ops on a 10k-entity model is O(10M). Fix: delta snapshot — record only touched ids + doc-level sections, replay for redo. |
| 3 | ✅ fixed | `build.js` `orientOutward` | Centroid-based orientation flipped wall reveals and corrupted volumes. Builders now pass their own outward normal explicitly; `orientOutward` is used only for imported meshes. Pinned by the divergence-volume oracle. |
| 4 | med | `tessellate.js` | Indices are always Uint32. When a batch has <65536 verts, Uint16 halves index bytes. Add an `indexType` per batch. |
| 5 | med | `tessellate.js` dedupe | Dedupe key quantises with `(x*1e3)\|0`, which truncates toward zero — asymmetric for negative values, so some equal vertices are not merged. Use `Math.round`. |
| 6 | low | `build.js` `buildStair` | Steps are built as six faces each; interior faces between consecutive steps are invisible dead geometry (~5 wasted faces/step). Could emit only exposed faces. |
| 7 | low | `schema.js` | `wall.openings: []` default invites double bookkeeping — the truth is `model.openingsOf(wall.id)` (derived from `opening.host`). Either remove the field or make the wall builder warn when it is non-empty. |
| 8 | ✅ fixed | `geom.js` triangulation | Hole bridging was a heuristic that emitted overlapping triangles with 2+ holes (a two-hole slab doubled its area). Replaced with exact vertical-slab trapezoid decomposition: no bridging, no hole-orientation rule, exact for any simple ring. |
| 9 | low | `build.js` wall joints | Butt join with t/2 extension, not a mitre. Visible on angled walls in elevation. |
| 10 | low | `build.js` columns | Fixed 16-gon circles; no adaptive curve quality by zoom. |

## Review checklist for incoming lanes

- No new dependencies. `package.json` `dependencies` must stay `{}`.
- No `Date.now()`/randomness in geometry paths (determinism is a test).
- Every writer must be byte-stable for the same input (snapshot tests).
- Nothing may require a GPU to run: formats, schedules and audits are CPU-only.
- Public API additions must be registered in `src/api/index.js` *and* declared
  with an `inputSchema`, otherwise agents cannot discover them.

| 11 | low | `draw.js` `drawingToSVG` | The sheet fit uses extents inflated by annotation (dimension lines sit ~900 mm outside the building), so the plan sits off-centre on the sheet. Fix: fit to geometry extents, then verify annotations still fit. |
| 12 | info | tooling | The typo linter flags `A-FLOR` and wants `A-FLOOR`. `A-FLOR` is the correct AIA CAD-layer abbreviation — do not "fix" it. |

## Verification notes

- **Demo flat, 2026-10:** 40 entities → 252 faces → 278 triangles, 472 verts,
  **3 draw calls**, 15 KB vertex+index data. Budget (250k tris / 64 draws /
  12 MB) has ~3 orders of magnitude of headroom, which is the point: the demo
  is a flat, but the *architecture* is what is being validated.
- Plan SVG at 1:75 on A3 renders 39 polys / 32 lines / 4 arcs / 16 dimensions,
  verified by rasterising and reading it back (door swings, poche, glazing
  lines, room names + areas, dimension chains all correct).
- **Not yet measured:** viewer FPS on Intel HD 530, export round-trip counts,
  IFC validity. Integration pass owns these.

## Review round 2 — agent surface, docs and the delegation

**Delegation note.** The first lane fan-out produced nothing: the workflow call was
lost before dispatch, and the empty `src/formats`, `bin`, `viewer`, `skills`, `docs`
directories were the only trace. Lesson: verify a delegation actually started
(`subagent {action:"status"}` / check for an async run dir) before assuming the
files will appear, and always land the critical path yourself first. The second
fan-out (two lanes) is confirmed running.

**What the agent surface added, and what it cost.** `src/api/index.js` is 62 tools
in one registry with MCP-ready schemas. Three front doors (MCP, CLI, HTTP) over one
implementation is what keeps them from drifting. Two things had to be enforced:

- Tool failures return `{ok:false, error:{code,message,hint}}` rather than throwing,
  because MCP needs a readable `content` payload rather than a protocol error.
- `view.svg` inlines its output only under 400 KB and otherwise demands a `path`.
  Returning a megabyte of SVG into an agent's context would be a context bomb, which
  is a real failure mode in this design, not a cosmetic one.

**Long SVG is a context hazard.** Worth stating generally: every read tool that can
return a large artefact needs a size guard and a "pass a path instead" hint.
`model.query` has `limit`, `view.svg` has the 400 KB guard. `model.inspect` on a
mesh entity could still return a large `vertices` array — noted as an open issue.

**Measured numbers** (demo flat, reference machine):

| Metric | Value | Limit |
|---|---|---|
| triangles | 1 704 | 250 000 |
| draw calls | 10 | 64 |
| vertex + index bytes | 94 KB | 12 MB |
| plan drawing | 39 polys / 32 lines / 4 swings / 16 dims | GPU-free |
| tests | 43 | must stay green |

**Verbal honesty.** Two places where the tooling could mislead a user, both of which
are now explicitly labelled rather than quietly smoothed over:

1. `audit.standards` returns `advisory: true` and a disclaimer string, and every
   issue carries a clause citation plus `measured`/`required`. It is a design aid;
   it must never be read as approval.
2. `volumeOfEntity` is exact for a single extruded solid and approximate for a
   multi-segment wall, because the joint extensions overlap and the surface is then
   not the union's boundary. The JSDoc says so. The quantity summary reports wall
   volume with hosted joinery excluded, which is the honest reading of "wall
   volume" — the earlier value included every door and window frame and was
   silently 0.7 m³ too high.

## Review round 3 — a shared primitive broken by a signed bitwise op

Found by the IFC lane, not by me, and it is the kind of bug that is invisible until
something downstream validates the output.

```js
out += chars[(a ^ b) % chars.length];   // BROKEN
```

JavaScript's `^` coerces to **int32**, so `a ^ b` is negative about half the time,
`% 64` stays negative, `chars[negative]` is `undefined`, and the literal string
"undefined" is concatenated. Measured, not theorised: `stableGuid('wall:W-0001')`
returned **142 characters** containing the text "undefined", and `0xFFFFFFFF ^ 0`
evaluated to `-1`. Every IFC `GlobalId` was therefore invalid — IFC4 requires
exactly 22 characters from the alphabet `0-9A-Za-z_$` — so a receiver would have
rejected the whole export at the front door.

```js
out += chars[((a ^ b) >>> 0) % chars.length];   // fixed
```

Three things worth generalising from this:

1. **`a ^ b` is a trap in a language with signed bitwise ops and unsigned intent.**
   Any `^`, `<<` or `|` result feeding a modulo or an array index needs `>>> 0`.
   I checked the rest of `src/core`, `src/api` and `src/formats/common.js` for the
   same shape and found no other instance — the grep is in the commit message.
2. **A hash-derived identifier must be property-tested, not spot-checked.** The
   function "looked" fine in review because the bug needs a specific sign pattern.
   The lane added a property test: 22 characters, valid alphabet, deterministic,
   and no duplicates across 2 000 seeds. That test is the real fix; the one-character
   change is incidental.
3. **Effective entropy is now documented.** 22 base64-ish characters look like 132
   bits and are actually two hashed 32-bit words, so ~64 bits. That is fine (1.8e19
   states) but a future reader must not mistake this for a real 128-bit GUID.

Also note the near-miss: the lane's proposed local workaround was to slice the
result to 22 characters. That would NOT have worked — the "undefined" text is
interleaved, so the slice still contains `u`, `n`, `d`, `e`, `f`, `i`, none of which
are in the IFC alphabet. A local patch would have converted a loud failure into a
subtler one.

## Review round 4 — a writer that looked healthy and drew the model 18 times

Found while chasing an unrelated "unused export" advisory: I ran the actual
consumers instead of trusting static analysis, and the glTF round trip returned
**30 672 triangles for a 1 704-triangle building**.

```js
// broken: three accessors for the whole document, shared by all 18 primitives
primitives.push({ attributes: { POSITION: 0, NORMAL: 1 }, indices: 2, ... })
```

`doc.accessors.length === 3` with `doc.meshes.flatMap(m => m.primitives).length === 18`.
Every primitive referenced the whole model, so a glTF viewer would have drawn 18
overlapping copies with tag visibility doing nothing — and the read-back count was
exactly `18 × (5112 / 3) = 30672`, which is how it was confirmed rather than guessed.

Accessors and bufferViews are now per primitive (54 of each), and the round trip is
exact. The generalisable lesson is the sharpest one in this file so far:

**Size-based checks cannot see structural errors.** The file was 195 KB, it had 10
correctly-named materials, 8 correctly-named tag meshes, sane accessor counts and a
valid header. Every cheap signal said "fine". What caught it was asserting an
*invariant between two numbers*: for each primitive, `max(index) < its own vertex
count`. The two tests that now pin it are "no two primitives share an accessor" and
"no primitive indexes past its own vertex count". Neither needs a viewer or a
screenshot.

Corollary, and the reason this kept happening in this project: rendering the model
was never the check that found anything. Seven geometry defects, this one, and the
`stableGuid` collision were all found by invariants — closure, exact volume, exact
triangulation area, accessor ownership, id distinctness. Prefer a cheap invariant
over a look, every time.

One more note on the delegated lanes: the "unused export" advisory that started
this was a **false positive** — `facetsByTag` and `srgbToLinear` are imported by
`gltf.js` and `obj.js` and both work. Static analysis on a file another agent is
mid-edit will produce exactly that kind of noise. Running the consumer is the
authority, not the report.

## Review round 5 — integration, and the unreliability of my own checks

Three real defects were found only when the lanes' work met the API. All three are
now pinned by `test/api.test.js`, which is the integration test the project was
missing.

| Defect | Symptom | Fix |
|---|---|---|
| `writeOBJ` returns `{obj, mtl}`, the API wrote that object to disk | `export.obj` and `export.all` failed with "data must be a string or Buffer, received Object" | the export loop writes the sidecar and reports it; `export.all`'s `written` list now includes it, or an agent hands a consumer an OBJ with no materials |
| `drawingToSVG` stamped `new Date()` into the title block | the same document produced different bytes tomorrow, breaking revision diffing | the sheet date comes from the document (or an explicit `date`); no default |
| `EXPORT_OPTS` did not declare `mode`/`kind`/`dir`/`axis`/`offset` | the DXF writer supported 3D mode and elevation/section export that no MCP client could reach | the fields are declared and forwarded |

### The uncomfortable lesson

**My ad-hoc verification produced three false positives in this session**, and each
time the lane's properly-parsed structural test was right and my one-liner was
wrong:

1. "IFC terminator ok: false" — my regex appended a literal `$` and tested
   `trim() + '$'`. The terminator was fine.
2. "DXF has a duplicate handle `2`" — my line-pair scanner read a handle *value*
   (`5`) as a group code and the next group code (`2`) as its value, inventing a
   duplicate. The lane's test parses code/value pairs and asserts handles run 1..N
   with no gaps; it was right.
3. "wall-clock date present" — a regex that matched something else entirely; the
   date row was already `-`.

I also twice read `$?` from `head`/`tail` in a pipeline instead of from the command
under test, which made a failing `export.all` look like a clean `EXIT=0`. And
`timeout` **does not exist on macOS** — it exited 127 — so the "prove the suite
exits" instruction I gave a lane was impossible to satisfy with the command I
supplied.

The rule that would have prevented all of this: **a check that matters is a test
with an exact assertion, not a shell one-liner someone eyeballs.** Prefer
`assert.equal` over a regex you read. When a check fails, first suspect the check.
Use `--test-force-exit` rather than `timeout` to prove a suite terminates.

### Measured after integration

| | |
|---|---|
| tests | 102, exit 0, no leaked listeners |
| document set | 13 artefacts in one `export.all` call |
| determinism | JSON, IFC, DXF, glTF, OBJ, STL and SVG all byte-identical on re-run; sheets carry the document date, not today |
| demo flat | 1 704 triangles, 10 draw calls, 96 384 bytes |
| IFC | 508 entities, 0 dangling references, 101 distinct 22-character GlobalIds, 8 `IfcWallStandardCase` for 8 walls, balanced parens |
| DXF | `$HANDSEED` 368 above a max in-use handle of 367; handles 1..N gapless |

## Review round 6 — the viewer, verified in a real browser

This closes the one item I had listed as unverifiable. It was verifiable; I just
needed a CDP-attached browser rather than a screenshot-free assertion.

Attached REA to a dedicated headless Chrome (separate profile and port, so the
user's own browser was untouched) and inspected the live page at
`http://127.0.0.1:7373/`.

**Rendered correctly.** The 3D view shows the flat: floor slab, white partitions,
timber casework and furniture, bed with a mattress, wardrobe. No shearing, no
garbled vertices, correct material colours.

**The HUD agreed with the packet, independently:**

| On screen | From `/api/packet` |
|---|---|
| `1108 tris` | 1108 |
| `7 draws` | 7 batches |
| `63/12 MB` | 51 552 + 13 296 = 64 848 B |
| `stride 24` | stride 24 |
| `no render loop: a frame is drawn only after a change` | the on-demand frame discipline, stated in the UI |

**Numerically decoded the packet** using exactly the layout the viewer claims
(stride 24: position float32x3 @0, normal int8x4 @12, colour uint8x4 @16,
surface uint8x2 @20) and checked the invariants that would otherwise only show up
as visual corruption:

| Check | Result |
|---|---|
| buffer bytes == stride × count | yes |
| positions finite and inside the envelope | x 0–10 820, y −10–8 285, z −200–2 700 |
| int8 normals are unit length | min/mean/max = 1.000 |
| indices inside the buffer | 0 out of range |
| **indices inside their own batch** | **0 violations** — the batching is sound |
| every vertex colour matches a material colour | 9 distinct, all matched |
| `(tag, transparent)` keying | `P-FIXT` appears twice: opaque fixtures + transparent glass |

**The live loop works.** The tag panel showed `A-WALL-EXTR` unchecked, matching the
API state, and the exterior walls were correspondingly absent from the render.
Between two captures the SSE status advanced from `updated 23:21:02` to
`23:23:17`. An agent editing the model moves a human's screen.

### Corrections to my own claims

1. **"Screenshots never find anything" was too strong.** It is true of *geometry*
   bugs — seven of them were found by invariants, not by looking. But the
   screenshot immediately found a **presentation** bug: the HUD line wrapped and
   stranded the units character of `stride 24 B` on a row of its own. I first
   misread it as a stray "B" badge. Fixed by widening the HUD and making the
   readout `nowrap`, then re-captured to confirm:
   `budget: 1108/250000 tris · 7/64 draws · 63/12 MB · stride 24 B`.
   Refined rule: invariants find wrong *data*, pictures find wrong *presentation*.
2. **The colour check I wrote was wrong, not the code.** I compared vertex colours
   to *tag* colours and got 2 148/2 148 mismatches — the packet bakes *material*
   colour and the tag is only the batching key. Re-checked against the material
   table: all matched. That is the fifth false positive from an ad-hoc check of
   mine this session, against zero from a properly-parsed test.

### The one number that is NOT evidence

`33 fps` is **SwiftShader software rasterisation** in headless Chrome. It says
nothing about the Intel HD 530 / Radeon Pro 450. The hardware-independent part is
what matters and it is on screen: 1108 triangles, 7 draw calls, 63 KB, against
250 000 / 64 / 12 MB. A real-GPU FPS number requires a person to open the page on
the target machine.

Cosmetic nit left alone: when the section plane is `off`, both the axis dropdown
and the offset label read "off". Intentional in `viewer.js`, mildly redundant.
