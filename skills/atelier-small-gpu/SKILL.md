---
name: atelier-small-gpu
description: Keep an atelier model renderable on integrated graphics. Use when a model gets slow, when adding imported geometry, when the viewer reports a budget breach, or when deciding between the viewport and a vector drawing.
---

# Working within a small GPU

## When to use

The viewer stutters, the budget warning appears, you are about to import a heavy
mesh, or you are deciding whether a viewport is even the right output.

## Concepts

The reference machine is an Intel HD 530 with a Radeon Pro 450 and 2 GB — an
ordinary architect's laptop. Integrated GPUs of that class are **fill-rate and
bandwidth limited**, not shader limited. So the optimisations that matter are:

1. **Bytes moved per frame.** One interleaved buffer, 24 bytes per vertex:
   position `float32x3` (12), normal `int8x4` (4), colour `uint8x4` (4),
   roughness/metallic `uint8x2` (2). No separate attribute arrays, no float
   normals, no float colours.
2. **Draw calls.** Geometry is batched by `(tag, transparent)`, so an entire
   building is typically under 40 draws and a flat is around 10. Twenty walls on
   one tag are still one draw call — because the batch identity is baked into the
   vertex colour, not passed as a per-object uniform.
3. **Fill rate.** No shadow maps, no post-processing, no screen-space effects, no
   textures, no MSAA beyond 4 samples. The pixel ratio is a slider because
   dropping to 0.5 costs nothing but sharpness and buys back half the fill budget.
4. **Idle cost.** The viewer renders only when the camera or the model changed.
   A static viewport must cost zero, otherwise a laptop fan spins all day.

## The budget

| Metric | Limit | Why |
|---|---|---|
| triangles | 250 000 | beyond this the vertex stage starts to matter on an HD 530 |
| vertices | 150 000 | bounded by the 24-byte stride and cache behaviour |
| draw calls | 64 | one per `(tag, transparent)` pair; CPU overhead per draw is the real cost |
| vertex + index bytes | 12 MB | bus bandwidth and VRAM on a shared-memory GPU |

## Recipes

Ask before you guess:

```text
atelier.view.budget   {}
atelier.view.budget   { "detail": "batches" }   -> which tag is responsible
atelier.model.stats   {}
```

The reply carries `ok`, an `over` list naming each breached metric, and
`suggestions`. Read `over`, do not just read `ok`.

Hiding a tag is the cheapest fix, and it is free at render time because the batch
simply is not drawn:

```text
atelier.tag.set       { "id": "I-FURN", "visible": false }
atelier.view.budget   {}
```

Draw-call pressure comes from having too many *tags*, not too many objects. If
you are near 64 draws, consolidate: two tags that always appear together can
become one, with the distinction carried by the material.

```text
atelier.tag.assign    { "ids": ["C-0001","C-0002"], "tag": "S-COLS" }
atelier.view.budget   { "detail": "batches" }
```

Imported meshes are the usual cause of a triangle blow-up, and they are also the
geometry you can most easily live without in 3D:

```text
atelier.model.query   { "kind": "mesh" }        -> how bad is it?
atelier.tag.set       { "id": "A-MESH", "visible": false }
atelier.view.budget   {}
```

Restrict to one storey when a whole building is loaded:

```text
atelier.view.budget   {}                         -> then use the level filter
atelier.model.query   { "level": "L1", "kind": "wall" }
```

If the GPU is the problem, stop using the GPU. Every drawing works without one:

```text
atelier.view.svg      { "kind": "plan", "scale": 0.02, "path": "out/plan.svg" }
atelier.view.plan     {}                          -> the same drawing as data
atelier.schedule.rooms {}
```

## Worked example: a heavy import

```text
1  import.file     { "path": "survey/site.obj", "tag": "A-MESH" }
2  view.budget     {}                       -> triangles over budget, A-MESH responsible
3  tag.set         { "id": "A-MESH", "visible": false }
4  view.budget     {}                       -> ok, and the draw-call count dropped by one
5  view.plan       {}                       -> the plan is unaffected: it never needed the mesh
6  entity.update   { "id": "<mesh id>", "fields": { "tag": "A-SITE" } }
                                            -> give imports their own tag so hiding is one call
```

## Checks

- `view.budget` reports `over: []` with the tags you intend to be visible.
- Draw calls are in the low tens, not the hundreds. If they are high, look at the
  tag list, not the object list.
- Triangles jump by an order of magnitude only when you imported something.
- A static viewport does not redraw — the FPS readout should be idle, and the
  machine should be quiet.
- Any deliverable that is a drawing is produced by `view.svg` or `view.plan`, not
  by a screenshot.

## Limitations

- There is no level-of-detail system and no mesh decimation. Hiding and isolating
  are the tools.
- No frustum culling beyond what the driver does, and no instancing: repeated
  components are expanded into the batch rather than instanced. That is fine up to
  the triangle budget and would be the next optimisation past it.
- Uint32 indices are always used. A batch under 65 536 vertices could use Uint16
  and halve its index bytes; that is a known, deliberate simplification.
- One draw call per `(tag, transparent)` pair is a floor, not an optimum: a
  viewer could merge tags that are always visible together.
